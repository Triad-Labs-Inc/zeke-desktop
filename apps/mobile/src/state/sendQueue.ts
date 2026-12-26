import {
  messagesCount,
  maxUnsentPerAccount,
  maxUnsentPerChannel,
} from "@zeke/shared/unsentMessages";
import { messageTextProblem } from "@zeke/shared/messageText";
import type { ApiClient } from "../lib/apiClient.ts";
import type { CacheDb, QueuedMessage } from "../lib/cacheDb.ts";
import { messageFailureSentence } from "../lib/failureCopy.ts";
import type { LiveStatus, SetTimer } from "../lib/liveRoom.ts";
import type { Message, MessageFile } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import { readStored } from "./readStored.ts";
import {
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * The messages written on this phone and not yet saved by the server, for
 * the workspace bound: one queue for every conversation and thread, so a
 * message keeps going out after its screen closed, and two screens never
 * send one message twice.
 *
 * - A message gets its `clientMessageId` once, when it is written, and is
 *   kept in the cache's `offline_queue` before it is sent: it survives the
 *   app closing, and sending it again (a retry, or after an answer that
 *   was lost) saves nothing twice, since the server answers the message it
 *   saved for that id.
 * - One message is sent at a time, oldest first. No answer, or a server
 *   that cannot answer now, puts it back in line ("Waiting to send") and
 *   stops until the room connects again, Retry, or a new message; a
 *   refusal marks it "Not sent", with Retry and Discard, and the next one
 *   goes.
 * - Every answer is checked against the binding it started in, as the
 *   workspace controller does; a message left `sending` by a switch or a
 *   closed app is put back in line when its account is bound again.
 */

export interface SendQueueServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly now: () => number;
  readonly newId: () => string;
  readonly setTimer: SetTimer;
  readonly onSessionEnded: (accountId: string) => void;
}

/** A message the server saved, for the screens that show its channel or thread. */
export interface SentMessage {
  readonly clientMessageId: string;
  readonly message: Message;
}

export interface SendQueueSnapshot {
  readonly workspaceId: string | null;
  /** The bound workspace's unsent messages, oldest first. */
  readonly entries: ReadonlyArray<QueuedMessage>;
}

export interface NewMessage {
  readonly channelId: string;
  /** The text as sent: Markdown, mention tokens included. */
  readonly text: string;
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
  /** Completed uploads it carries, in order (`uploadController.ts`); with one, `text` may be empty. */
  readonly files?: ReadonlyArray<MessageFile>;
  /** The draft it was written as: it leaves the phone's store as the message is kept, and the send ends it. */
  readonly draftId?: string | null;
}

/** The send's body of a queued message: its files go as `fileIds`. */
const sendBodyOf = (entry: QueuedMessage) => ({
  clientMessageId: entry.clientMessageId,
  text: entry.body,
  parentMessageId: entry.parentMessageId,
  alsoInChannel: entry.broadcastToChannel,
  fileIds: entry.files.map(({ id }) => id),
  draftId: entry.draftId,
});

/** What came of putting a message in line. */
export type EnqueueResult =
  | { readonly ok: true; readonly value: QueuedMessage }
  | {
      readonly ok: false;
      readonly problem: string;
      /** It was sent straight away, and may have arrived all the same: its draft's id is used up. */
      readonly mayBeSent?: boolean;
    };

type Account = Pick<WorkspaceBinding, "accountId" | "workspaceId">;

/** Runs a message's request in its box's turn, after the requests made in the box before it. */
type Turn = <A>(account: Account, entry: QueuedMessage, post: () => Promise<A>) => Promise<A>;

const atOnce: Turn = (_account, _entry, post) => post();

const emptySnapshot: SendQueueSnapshot = { workspaceId: null, entries: [] };

/** A failure that says nothing about the message: try it again later as it is. */
const isPassing = (kind: string) =>
  kind === "offline" || kind === "server" || kind === "unauthorized";

/** On its way, or being given up: neither Retry nor Discard may touch it. */
const isBusy = ({ status }: QueuedMessage) => status === "sending" || status === "discarding";

export const createSendQueue = (services: SendQueueServices) => {
  let snapshot: SendQueueSnapshot = emptySnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  let loaded: Promise<void> = Promise.resolve();
  let status: LiveStatus = "offline";
  const listeners = new Set<() => void>();
  const sentListeners = new Set<(sent: SentMessage) => void>();
  const discardListeners = new Set<
    (account: Account, entry: QueuedMessage, draftId: string) => void
  >();
  let inTurn: Turn = atOnce;

  const publish = (entries: ReadonlyArray<QueuedMessage>) => {
    snapshot = { workspaceId: binding?.workspaceId ?? null, entries };
    for (const listener of listeners) {
      listener();
    }
  };

  const change = (clientMessageId: string, edit: Partial<QueuedMessage>) => {
    publish(
      snapshot.entries.map((entry) =>
        entry.clientMessageId === clientMessageId ? { ...entry, ...edit } : entry,
      ),
    );
  };

  const remove = (clientMessageId: string) => {
    publish(snapshot.entries.filter((entry) => entry.clientMessageId !== clientMessageId));
  };

  const current = (started: number) => (started === generation ? binding : null);

  /** Reads the account's waiting messages of the workspace; one left `sending` goes back in line. */
  const load = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      return;
    }
    const rows = await readStored(
      () => cache.listQueuedMessages(bound.accountId),
      services.setTimer,
      () => current(started) !== null,
    );
    if (rows === undefined || current(started) === null) {
      return;
    }
    const entries: Array<QueuedMessage> = [];
    for (const row of rows) {
      if (row.workspaceId !== bound.workspaceId) {
        continue;
      }
      if (row.status === "sending") {
        await cache.requeueMessage(bound.accountId, row.clientMessageId).catch(() => undefined);
        entries.push({ ...row, status: "queued", error: null });
      } else {
        entries.push(row);
      }
    }
    if (current(started) !== null) {
      // Messages written while the cache was being read stay, after these.
      const known = new Set(entries.map(({ clientMessageId }) => clientMessageId));
      publish([...entries, ...snapshot.entries.filter((e) => !known.has(e.clientMessageId))]);
    }
  };

  /** Sends what is in line, one at a time, until it is empty or the server cannot be reached. */
  const sendAll = async () => {
    const started = generation;
    await loaded;
    for (;;) {
      const bound = current(started);
      const next = snapshot.entries.find((entry) => entry.status === "queued");
      if (bound === null || next === undefined) {
        return;
      }
      const cache = services.cache();
      change(next.clientMessageId, { status: "sending", error: null, attempts: next.attempts + 1 });
      await cache?.markQueuedSending(bound.accountId, next.clientMessageId).catch(() => undefined);
      const result = await inTurn(bound, next, async () =>
        current(started) === null
          ? null
          : services.api.sendMessage(
              bound.token,
              bound.workspaceId,
              next.channelId,
              sendBodyOf(next),
            ),
      );
      if (result === null || current(started) === null) {
        return;
      }
      if (result.ok) {
        remove(next.clientMessageId);
        await cache
          ?.removeQueuedMessage(bound.accountId, next.clientMessageId)
          .catch(() => undefined);
        const sent: SentMessage = {
          clientMessageId: next.clientMessageId,
          message: result.value.message,
        };
        for (const listener of sentListeners) {
          listener(sent);
        }
        continue;
      }
      if (isPassing(result.error.kind)) {
        change(next.clientMessageId, { status: "queued", error: null });
        await cache?.requeueMessage(bound.accountId, next.clientMessageId).catch(() => undefined);
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        return;
      }
      const problem = messageFailureSentence(result.error);
      change(next.clientMessageId, { status: "failed", error: problem });
      await cache
        ?.markQueuedFailed(bound.accountId, next.clientMessageId, problem)
        .catch(() => undefined);
    }
  };

  let runFlush = coalesced(sendAll);

  const flush = (): Promise<void> => runFlush();

  const participant: WorkspaceParticipant = {
    bind: (next) => {
      if (sameBinding(binding, next)) {
        return;
      }
      generation += 1;
      const started = generation;
      runFlush = coalesced(sendAll);
      binding = next;
      // Its room says so itself, once it connects.
      status = "offline";
      publish([]);
      if (next === null) {
        loaded = Promise.resolve();
        return;
      }
      loaded = load(started, next);
      void loaded.then(() => {
        if (current(started) !== null) {
          void flush();
        }
      });
    },
    heard: () => undefined,
    liveStatus: (next) => {
      const reconnected = next === "connected" && status !== "connected";
      status = next;
      // One on its way may still fail with the connection it began in: then it goes again.
      if (reconnected && snapshot.entries.some((entry) => entry.status !== "failed")) {
        void flush();
      }
    },
  };

  return {
    ...participant,

    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Calls `listener` with each message the server saves from now on. */
    onSent: (listener: (sent: SentMessage) => void) => {
      sentListeners.add(listener);
      return () => {
        sentListeners.delete(listener);
      };
    },

    /**
     * Puts a new message in line with its own `clientMessageId`, keeps it in
     * the cache (its files' ids with it), and starts sending. Refused at
     * once for a text the server would refuse (an empty one only without
     * files), or past the caps of `unsentMessages.ts`.
     */
    enqueue: async (message: NewMessage): Promise<EnqueueResult> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: "Choose a workspace first." };
      }
      const started = generation;
      const files = message.files ?? [];
      const problem = messageTextProblem(message.text, { withFiles: files.length > 0 });
      if (problem !== undefined) {
        return {
          ok: false,
          problem:
            problem === "too-long"
              ? "This message is too long. Shorten it and try again."
              : problem === "empty"
                ? "Write something first."
                : "This message holds a character Zeke can't keep.",
        };
      }
      await loaded;
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      const cache = services.cache();
      const inChannel = snapshot.entries.filter(({ channelId }) => channelId === message.channelId);
      const inAccount =
        cache === null
          ? snapshot.entries.length
          : (await cache.listQueuedMessages(bound.accountId).catch(() => snapshot.entries)).length;
      if (inChannel.length >= maxUnsentPerChannel || inAccount >= maxUnsentPerAccount) {
        return {
          ok: false,
          problem: `${messagesCount(inChannel.length >= maxUnsentPerChannel ? maxUnsentPerChannel : maxUnsentPerAccount)} are already waiting to send. Send or discard some first.`,
        };
      }
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      const entry: QueuedMessage = {
        clientMessageId: services.newId(),
        workspaceId: bound.workspaceId,
        channelId: message.channelId,
        body: message.text,
        parentMessageId: message.parentMessageId,
        broadcastToChannel: message.parentMessageId !== null && message.alsoInChannel,
        status: "queued",
        error: null,
        createdAt: services.now(),
        attempts: 0,
        files,
        draftId: message.draftId ?? null,
      };
      if (cache === null) {
        // Without a local cache, keeping an unsent message only in memory would
        // lose it on app close or workspace switch once the composer clears its
        // draft. Send directly and report success only after delivery succeeds.
        const sent = await inTurn(bound, entry, () =>
          services.api.sendMessage(
            bound.token,
            bound.workspaceId,
            entry.channelId,
            sendBodyOf(entry),
          ),
        );
        if (!sent.ok) {
          if (sent.error.kind === "unauthorized" && current(started) !== null) {
            services.onSessionEnded(bound.accountId);
          }
          return { ok: false, problem: messageFailureSentence(sent.error), mayBeSent: true };
        }
        if (current(started) === null) {
          return { ok: true, value: entry };
        }
        const delivered: SentMessage = {
          clientMessageId: entry.clientMessageId,
          message: sent.value.message,
        };
        for (const listener of sentListeners) {
          listener(delivered);
        }
        return { ok: true, value: entry };
      }
      try {
        await cache.enqueueMessage(bound.accountId, entry);
      } catch {
        return { ok: false, problem: "Couldn't save your message on this device. Try again." };
      }
      if (current(started) !== null) {
        publish([...snapshot.entries, entry]);
        void flush();
      }
      // After a switch it goes out once its workspace is open again: its draft is gone with it.
      return { ok: true, value: entry };
    },

    /** Sends a message that was not sent again, with the same `clientMessageId`. */
    retry: async (clientMessageId: string) => {
      const bound = binding;
      const entry = snapshot.entries.find((each) => each.clientMessageId === clientMessageId);
      if (bound === null || entry === undefined || isBusy(entry)) {
        return;
      }
      change(clientMessageId, { status: "queued", error: null });
      await services
        .cache()
        ?.requeueMessage(bound.accountId, clientMessageId)
        .catch(() => undefined);
      await flush();
    },

    /**
     * Gives up a message that is not on its way now, and removes its
     * uploads on the server, with the session of the workspace it was
     * written in, so they give back their open-upload slots. A removal
     * that fails is left to the next sign-in's sweep, which no longer
     * keeps them. The draft it was written as goes with it. One the phone
     * could not forget stays, marked as not sent.
     */
    discard: async (clientMessageId: string) => {
      const bound = binding;
      const entry = snapshot.entries.find((each) => each.clientMessageId === clientMessageId);
      if (bound === null || entry === undefined || isBusy(entry)) {
        return;
      }
      // Not in line from now on: it must not leave while the phone forgets it.
      change(clientMessageId, { status: "discarding", error: null });
      try {
        await services.cache()?.discardQueuedMessage(bound.accountId, clientMessageId);
      } catch {
        change(clientMessageId, {
          status: "failed",
          error: "Couldn't discard this message. Try again.",
        });
        return;
      }
      if (entry.draftId !== null) {
        for (const listener of discardListeners) {
          listener(bound, entry, entry.draftId);
        }
      }
      remove(clientMessageId);
      if (entry.workspaceId !== bound.workspaceId) {
        return;
      }
      for (const file of entry.files) {
        void services.api
          .deleteUnsentUpload(bound.token, bound.workspaceId, entry.channelId, file.id)
          .catch(() => undefined);
      }
    },

    /** Calls `listener` with the draft of each message given up from now on. */
    onDiscarded: (listener: (account: Account, entry: QueuedMessage, draftId: string) => void) => {
      discardListeners.add(listener);
      return () => {
        discardListeners.delete(listener);
      };
    },

    /** Has each message go out in the turn of its box (`draftBook.ts`). */
    setTurn: (turn: Turn) => {
      inTurn = turn;
    },

    /** Tries what is in line now: after a reconnect, or when a screen opens. */
    flush,
  };
};

export type SendQueue = ReturnType<typeof createSendQueue>;
