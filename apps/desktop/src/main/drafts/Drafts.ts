import {
  InvalidWorkspaceRequest,
  type MessageDraft,
  MessageDraftLimitReached,
  NotSignedIn,
  WorkspaceNotFound,
} from "@zeke/shared";
import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import { messageTextProblem } from "@zeke/shared/messageText";
import {
  Clock,
  Context,
  DateTime,
  type Duration,
  Effect,
  FiberMap,
  Layer,
  Predicate,
  Result,
  Semaphore,
} from "effect";
import {
  type DraftsChange,
  type KeepDraftAnswer,
  type KeepDraftRequest,
  type KeptDraft,
  hasWords,
  longestKeptDraft,
  type SeenDraft,
} from "../../draftsIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { UnsentMessage } from "../cache/unsentMessages.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { Live } from "../live/Live.ts";
import { Messages } from "../messages/Messages.ts";
import { makePagingTask, openMessageOnScreen } from "../messages/openMessageOnScreen.ts";
import { RouteMissing, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type HeldDraft,
  holdsSame,
  isDraft,
  type ServerDraft,
  withDeleted,
  withEmptied,
  withEndHeard,
  withNewId,
  withOver,
  withOverHeard,
  withSaveTaken,
  withSaveTried,
  withServerList,
  withTyped,
} from "./draftBook.ts";

/**
 * Drafts: what a person typed in a message box and has not sent. The window
 * tells of a box a moment after the typing pauses; it is on the disk before
 * the call answers (`Cache.drafts`), and goes to the server after a longer
 * pause, or at once when the person leaves the box, so it is on their other
 * devices too.
 *
 * With the server it goes by the rules in `MessageDrafts.ts` of
 * `@zeke/shared`. One worker per workspace asks one thing at a time, which
 * keeps the order of each box: first the list, whenever the connection came
 * back or something may have changed; then the drafts that are over; then
 * the words the server does not have, once their pause in the typing is
 * over. A new draft waits while a message written in its box before is still
 * to be sent, so nothing goes before the queue of those was read. What a
 * round changes is on the disk in one write at its end.
 *
 * `Messages` sends a message, which ends the draft it was, without a turn of
 * the worker's: it may overtake a delete, or an older save of its box. That
 * does no harm. The save's id is over by then or soon will be, and what it
 * left in the box goes with the delete that follows it, before the box's
 * next save.
 *
 * Nothing here is ever told to the person: offline, or with a server that
 * keeps no drafts, they stay on this computer, and go once it can. Logs are
 * fixed sentences with at most a failure's name, never an id or a word.
 */

/** Hears every change of a draft, to pass it on to the windows. */
export class DraftsListener extends Context.Service<
  DraftsListener,
  { changed(change: DraftsChange): Effect.Effect<void> }
>()("@zeke/desktop/DraftsListener") {}

/** How long the typing in a workspace pauses before its drafts go to the server. */
export const draftSavePause: Duration.Input = "2 seconds";

/** How long a notice waits, so a burst reads the list once, and a save's own notice finds its answer. */
export const draftNoticePause: Duration.Input = "400 millis";

/** The first and the longest pause before a call that failed is tried again. */
const firstRetryMillis = 5_000;
const longestRetryMillis = 5 * 60_000;

/** How many ids of drafts that ended here are remembered against a list read before the server knew. */
const rememberedOver = 1_000;

/** How the drafts of one workspace stand with the server. */
interface WorkspaceSync {
  /** One permit: held by whoever talks to the server about its drafts. */
  readonly turn: Semaphore.Semaphore;
  /** The server's list may have changed since it was read. */
  isListOld: boolean;
  /** The server keeps no drafts, as far as this connection knows. */
  isMissing: boolean;
  /** Calls in a row that failed for a passing reason. */
  failures: number;
  /**
   * Drafts the server refused as they were, by box: not asked again until
   * they change, or, for one past the most it keeps, until another went.
   */
  readonly refused: Map<string, { readonly draft: HeldDraft; readonly isForRoom: boolean }>;
  /** Saves the room spoke of, by draft: when the latest was. */
  readonly heard: Map<string, string>;
}

const workspaceKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const isoOf = (time: DateTime.Utc) => DateTime.formatIso(time);

const serverDraftOf = ({ id, updatedAt, ...draft }: MessageDraft): ServerDraft => ({
  id: id.toLowerCase(),
  channelId: draft.channelId,
  parentMessageId: draft.parentMessageId,
  text: draft.text,
  picked: draft.picked,
  updatedAt: isoOf(updatedAt),
});

const keptDraftOf = ({ draftId, text, picked, changedAt, ...held }: HeldDraft): KeptDraft => ({
  draftId,
  box: {
    accountId: held.accountId,
    workspaceId: held.workspaceId,
    channelId: held.channelId,
    parentMessageId: held.parentMessageId,
  },
  text,
  picked,
  changedAt,
});

/** Whether the server would take the text of a draft: a longer one than a message stays here. */
const canGoToServer = (text: string) => messageTextProblem(text) === undefined;

const isOfBox = (message: UnsentMessage, box: DraftPlaceFields) =>
  message.workspaceId === box.workspaceId &&
  message.channelId === box.channelId &&
  (message.reply?.parentMessageId ?? null) === box.parentMessageId;

/** Whether a message written in the box as a draft is still to be sent. */
const isBoxSending = (queue: ReadonlyArray<UnsentMessage>, box: DraftPlaceFields) =>
  queue.some(
    (message) =>
      message.status === "waiting" && message.draftId !== undefined && isOfBox(message, box),
  );

const makeDrafts = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const cache = yield* Cache;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const live = yield* Live;
  const workspaces = yield* Workspaces;
  const server = yield* ServerApi;
  const listener = yield* DraftsListener;
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);
  const paging = yield* makePagingTask;
  const timers = yield* FiberMap.make<string>();
  const syncs = new Map<string, WorkspaceSync>();
  /** The accounts whose drafts the windows were told of. */
  const shown = new Set<string>();
  /** Boxes typed in a moment ago, whose words the server gets once that pauses, or being sent. */
  const beingTyped = new Set<string>();
  /**
   * Drafts sent, deleted or said to be over, each with its account: a list or
   * the answer to a save may have left the server before it knew.
   */
  const over = new Set<string>();
  const isOver = (accountId: string) => (draftId: string) => over.has(`${accountId} ${draftId}`);
  let lastOpen = 0;

  const syncOf = (accountId: string, workspaceId: string): WorkspaceSync => {
    const key = workspaceKey(accountId, workspaceId);
    const known = syncs.get(key);
    if (known !== undefined) {
      return known;
    }
    const made: WorkspaceSync = {
      turn: Semaphore.makeUnsafe(1),
      isListOld: true,
      isMissing: false,
      failures: 0,
      refused: new Map(),
      heard: new Map(),
    };
    syncs.set(key, made);
    return made;
  };

  const noteOver = (accountId: string, draftId: string) => {
    over.add(`${accountId} ${draftId}`);
    const [oldest] = over;
    if (over.size > rememberedOver && oldest !== undefined) {
      over.delete(oldest);
    }
  };

  /** A draft went: one refused for want of room may fit now. */
  const roomMade = (sync: WorkspaceSync) => {
    for (const [key, { isForRoom }] of sync.refused) {
      if (isForRoom) {
        sync.refused.delete(key);
      }
    }
  };

  /** Runs `work` once `pause` has passed with nobody asking again under `name`. */
  const later = (name: string, pause: Duration.Input, work: Effect.Effect<void>) =>
    Effect.asVoid(FiberMap.run(timers, name, Effect.andThen(Effect.sleep(pause), work)));

  /** A call failed: whether the worker goes on, and what is done about it. */
  const failed = (
    sentence: string,
    accountId: string,
    workspaceId: string,
    failure: Parameters<typeof describeFailure>[0],
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${sentence}: ${describeFailure(failure)}`);
      if (failure instanceof NotSignedIn) {
        // The account has no session meanwhile, and its workers are asked again once it does.
        yield* Effect.forkIn(accounts.checkAccounts, scope);
        return;
      }
      if (failure instanceof WorkspaceNotFound) {
        // The lists of workspaces say what becomes of it, and of its drafts.
        return;
      }
      yield* tryLater(accountId, workspaceId);
    });

  /** Has the worker run again after a pause that grows with every failure in a row. */
  const tryLater = (accountId: string, workspaceId: string) =>
    Effect.suspend(() => {
      const sync = syncOf(accountId, workspaceId);
      // Whatever was missed meanwhile is in the list once the server answers again.
      sync.isListOld = true;
      sync.failures += 1;
      const pause = Math.min(firstRetryMillis * 2 ** (sync.failures - 1), longestRetryMillis);
      return later(
        `retry ${workspaceKey(accountId, workspaceId)}`,
        pause,
        ask(accountId, workspaceId),
      );
    });

  /** Reads the workspace's drafts if they may have changed: whether what follows may go on. */
  const readList = (accountId: string, workspaceId: string, token: string) =>
    Effect.gen(function* () {
      const sync = syncOf(accountId, workspaceId);
      const before = yield* cache.drafts.of(accountId);
      const savedAts = new Map(
        [...before.drafts.values()].map(({ draftId, savedAt }) => [draftId, savedAt]),
      );
      if ([...sync.heard].some(([draftId, at]) => at > (savedAts.get(draftId) ?? ""))) {
        sync.isListOld = true;
      }
      sync.heard.clear();
      if (!sync.isListOld) {
        return true;
      }
      // Before it is asked for: what changes from now on asks for it again.
      sync.isListOld = false;
      const answer = yield* server.listDrafts(token, workspaceId).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        if (answer.failure instanceof RouteMissing) {
          sync.isMissing = true;
          return false;
        }
        sync.isListOld = true;
        yield* failed("Reading the drafts failed", accountId, workspaceId, answer.failure);
        return false;
      }
      const listed = answer.success.drafts.map(serverDraftOf);
      yield* cache.drafts.note(accountId, (book) =>
        withServerList(book, { accountId, workspaceId }, listed, isOver(accountId)),
      );
      return true;
    });

  /** Tells the server of one draft that is over. */
  const tellEnded = (accountId: string, workspaceId: string, token: string, draftId: string) =>
    Effect.gen(function* () {
      const answer = yield* server.deleteDraft(token, workspaceId, draftId).pipe(Effect.result);
      // An id the server does not take is no draft of its either.
      if (Result.isFailure(answer) && !(answer.failure instanceof InvalidWorkspaceRequest)) {
        yield* failed("Deleting a draft failed", accountId, workspaceId, answer.failure);
        return false;
      }
      yield* cache.drafts.note(accountId, (book) => withEndHeard(book, draftId));
      // There may be room for one it refused at the limit.
      roomMade(syncOf(accountId, workspaceId));
      return true;
    });

  /** Saves one draft on the server. */
  const save = (accountId: string, workspaceId: string, token: string, sent: HeldDraft) =>
    Effect.gen(function* () {
      const key = draftKeyOf(sent);
      yield* cache.drafts.note(accountId, (book) => withSaveTried(book, sent));
      const answer = yield* server
        .saveDraft(token, workspaceId, sent.channelId, sent.draftId, {
          text: sent.text,
          picked: sent.picked,
          ...(sent.parentMessageId === null ? {} : { parentMessageId: sent.parentMessageId }),
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const result = answer.success;
        const now = yield* Clock.currentTimeMillis;
        if (Predicate.isTagged(result, "MessageDraftEnded")) {
          noteOver(accountId, sent.draftId);
          // On the disk now, not at the end of the round: words that go on under a new id are lost
          // under the old one.
          yield* cache.drafts.change(accountId, (book) =>
            withOver(book, sent, crypto.randomUUID(), now),
          );
          return true;
        }
        yield* cache.drafts.note(accountId, (book) => {
          const taken = withSaveTaken(book, sent, isoOf(result.updatedAt));
          // Another device may have ended it since the server took it, and that news come first.
          return isOver(accountId)(sent.draftId) ? withOverHeard(taken, sent.draftId) : taken;
        });
        return true;
      }
      const { failure } = answer;
      if (
        failure instanceof NotSignedIn ||
        failure instanceof WorkspaceNotFound ||
        failure instanceof ServerUnreachable
      ) {
        yield* failed("Saving a draft failed", accountId, workspaceId, failure);
        return false;
      }
      // Refused for good as it is: it stays on this computer. An id the server
      // takes for another box's is given up once, for a new one.
      yield* Effect.logInfo(`A draft was not taken by the server: ${describeFailure(failure)}`);
      const { refused } = syncOf(accountId, workspaceId);
      const isIdTaken = failure instanceof InvalidWorkspaceRequest && !refused.has(key);
      if (isIdTaken) {
        yield* cache.drafts.change(accountId, (book) => withNewId(book, sent, crypto.randomUUID()));
      }
      refused.set(key, {
        draft: sent,
        isForRoom: failure instanceof MessageDraftLimitReached,
      });
      return true;
    });

  /** Brings the workspace's drafts and the server's in line, one call after another. */
  const syncOnce = (accountId: string, workspaceId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const sync = syncOf(accountId, workspaceId);
      for (;;) {
        const session = (yield* accounts.signedInSessions).find(
          (candidate) => candidate.accountId === accountId,
        );
        if (session === undefined || sync.isMissing) {
          return;
        }
        const { token } = session;
        yield* cache.unsentMessages(accountId);
        if (yield* cache.queueUnread(accountId)) {
          // It may hold a message whose draft is still listed, or one the next save must wait for.
          yield* tryLater(accountId, workspaceId);
          return;
        }
        if (!(yield* readList(accountId, workspaceId, token))) {
          return;
        }
        const book = yield* cache.drafts.of(accountId);
        const queue = yield* cache.unsentMessages(accountId);
        const ended = book.ended.find((each) => each.workspaceId === workspaceId);
        const chosen = [...book.drafts].find(([key, draft]) => {
          const refused = sync.refused.get(key)?.draft;
          return (
            draft.workspaceId === workspaceId &&
            draft.isAhead &&
            canGoToServer(draft.text) &&
            !beingTyped.has(key) &&
            (refused === undefined || !holdsSame(refused, draft)) &&
            !isBoxSending(queue, draft)
          );
        })?.[1];
        if (ended === undefined && chosen === undefined) {
          sync.failures = 0;
          return;
        }
        // What is over goes first: the next draft of its box would take its place there.
        const goesOn =
          ended !== undefined
            ? yield* tellEnded(accountId, workspaceId, token, ended.draftId)
            : chosen !== undefined && (yield* save(accountId, workspaceId, token, chosen));
        if (!goesOn) {
          return;
        }
        sync.failures = 0;
      }
    });

  /** {@link syncOnce}, in turn: a box's calls never overtake each other. */
  const inTurn = (accountId: string, workspaceId: string) =>
    syncOnce(accountId, workspaceId).pipe(
      Effect.ensuring(cache.drafts.write(accountId)),
      Semaphore.withPermit(syncOf(accountId, workspaceId).turn),
    );

  /** Has the workspace's worker run, in the background, once more if it does already. */
  function ask(accountId: string, workspaceId: string): Effect.Effect<void> {
    return coalesced(workspaceKey(accountId, workspaceId), inTurn(accountId, workspaceId));
  }

  /** The account's workspaces with something the server has not heard. */
  const workspacesAhead = (accountId: string) =>
    Effect.map(cache.drafts.of(accountId), ({ drafts, ended }) => [
      ...new Set([
        ...[...drafts.values()]
          .filter(({ isAhead, text }) => isAhead && canGoToServer(text))
          .map(({ workspaceId }) => workspaceId),
        ...ended.map(({ workspaceId }) => workspaceId),
      ]),
    ]);

  const askAhead = (accountId: string) =>
    Effect.flatMap(workspacesAhead(accountId), (ids) =>
      Effect.forEach(ids, (workspaceId) => ask(accountId, workspaceId), { discard: true }),
    );

  /** The accounts shown in the app, whose drafts a window may have. */
  const shownAccounts = Effect.map(accounts.view, (view) =>
    view.accounts.filter(({ status }) => status !== "signed-out").map(({ id }) => id),
  );

  /**
   * An account's drafts as the windows are first told of them, without one
   * that goes out as a message and only waits for the queue to reach the disk.
   */
  const show = (accountId: string) =>
    Effect.gen(function* () {
      shown.add(accountId);
      const queue = yield* cache.unsentMessages(accountId);
      const { drafts, ended } = yield* cache.drafts.of(accountId);
      for (const { draftId } of ended) {
        noteOver(accountId, draftId);
      }
      return [...drafts.values()]
        .filter((held) => !queue.some(({ draftId }) => draftId === held.draftId))
        .map(keptDraftOf);
    });

  const all = Effect.gen(function* () {
    const kept: Array<KeptDraft> = [];
    for (const accountId of yield* shownAccounts) {
      kept.push(...(yield* show(accountId)));
    }
    return kept;
  });

  yield* cache.drafts.follow((accountId, before, after) =>
    Effect.gen(function* () {
      const queue = yield* cache.allUnsent;
      const boxes = [...new Set([...before.drafts.keys(), ...after.drafts.keys()])].flatMap(
        (key) => {
          const was = before.drafts.get(key);
          const is = after.drafts.get(key);
          const draft = is ?? was;
          return draft === undefined ||
            // It is a message now, and here only until the queue is on the disk.
            (is !== undefined &&
              queue.some(
                (message) => message.accountId === accountId && message.draftId === is.draftId,
              )) ||
            (was?.text === is?.text &&
              was?.picked === is?.picked &&
              was?.changedAt === is?.changedAt)
            ? []
            : [{ box: keptDraftOf(draft).box, draft: is === undefined ? null : keptDraftOf(is) }];
        },
      );
      if (boxes.length > 0) {
        yield* listener.changed({ boxes });
      }
      for (const ended of after.ended) {
        if (!before.ended.includes(ended)) {
          noteOver(accountId, ended.draftId);
          yield* ask(accountId, ended.workspaceId);
        }
      }
    }),
  );

  yield* accounts.follow(
    Effect.gen(function* () {
      const sessions = yield* accounts.signedInSessions;
      const ids = new Set(yield* shownAccounts);
      for (const accountId of shown) {
        if (!ids.has(accountId)) {
          shown.delete(accountId);
        }
      }
      for (const accountId of ids) {
        if (!shown.has(accountId)) {
          const drafts = yield* show(accountId);
          if (drafts.length > 0) {
            yield* listener.changed({
              boxes: drafts.map((draft) => ({ box: draft.box, draft })),
            });
          }
        }
      }
      yield* Effect.forEach(sessions, ({ accountId }) => askAhead(accountId), { discard: true });
    }),
  );

  /** The drafts that are messages now: the queue names them until the server has them. */
  const noteQueued = Effect.map(cache.allUnsent, (queue) => {
    for (const { accountId, draftId } of queue) {
      if (draftId !== undefined) {
        noteOver(accountId, draftId);
      }
    }
  });
  yield* noteQueued;

  // A message that left the queue lets the next draft of its box go.
  yield* cache.followUnsent(
    Effect.gen(function* () {
      yield* noteQueued;
      // One that arrived ended its draft there.
      for (const sync of syncs.values()) {
        roomMade(sync);
      }
      yield* Effect.forEach(
        yield* accounts.signedInSessions,
        ({ accountId }) => askAhead(accountId),
        { discard: true },
      );
    }),
  );

  yield* messages.followReachable((accountId) =>
    Effect.forEach(
      [...syncs].filter(
        ([key, { failures }]) => failures > 0 && key.startsWith(workspaceKey(accountId, "")),
      ),
      ([key]) => ask(accountId, key.slice(accountId.length + 1)),
      { discard: true },
    ),
  );

  yield* live.followNotices(({ accountId, workspaceId, notice }) =>
    Effect.gen(function* () {
      const sync = syncOf(accountId, workspaceId);
      const soon = later(
        `notice ${workspaceKey(accountId, workspaceId)}`,
        draftNoticePause,
        ask(accountId, workspaceId),
      );
      if (notice === "caught-up") {
        // The connection is back, maybe to a newer server: all of it anew.
        sync.isListOld = true;
        sync.isMissing = false;
        sync.failures = 0;
        sync.refused.clear();
        yield* ask(accountId, workspaceId);
      } else if (Predicate.isTagged(notice, "ChannelsChanged")) {
        // Where the person may write may have changed, and with it what is listed.
        sync.isListOld = true;
        sync.refused.clear();
        yield* soon;
      } else if (Predicate.isTagged(notice, "MessageDraftChanged")) {
        const { updatedAt } = notice;
        const draftId = notice.draftId.toLowerCase();
        if (updatedAt === null) {
          sync.heard.delete(draftId);
          noteOver(accountId, draftId);
          roomMade(sync);
          yield* cache.drafts.change(accountId, (book) => withOverHeard(book, draftId));
          yield* soon;
        } else {
          // Notices may come out of order: an older one says nothing new.
          const at = isoOf(updatedAt);
          if (at > (sync.heard.get(draftId) ?? "")) {
            sync.heard.set(draftId, at);
          }
          yield* soon;
        }
      }
    }),
  );

  return Drafts.of({
    all,
    keep: ({ box, draftId, text, picked, isLeft, goesOut }) =>
      Effect.gen(function* () {
        const { accountId, workspaceId } = box;
        // One whose sign-in was just lost too: its last words stay with the rest.
        const isKnown = (yield* accounts.view).accounts.some(({ id }) => id === accountId);
        if (!isKnown || text.length > longestKeptDraft) {
          return { onDisk: false, draftId: null };
        }
        if (!hasWords(text)) {
          const onDisk = yield* cache.drafts.change(accountId, (book) =>
            withEmptied(book, box, draftId),
          );
          return { onDisk, draftId: null };
        }
        const key = draftKeyOf(box);
        const before = (yield* cache.drafts.of(accountId)).drafts.get(key);
        const queue = yield* cache.unsentMessages(accountId);
        const isQueued = (id: string) => queue.some((message) => message.draftId === id);
        if (goesOut !== undefined && isQueued(draftId)) {
          // The message came first after all: its words are not a draft any more.
          return { onDisk: false, draftId };
        }
        // A message of this box that is not in the queue's file yet has its words here alone.
        const unsafe =
          before !== undefined && !isDraft(before, draftId) && isQueued(before.draftId)
            ? before
            : undefined;
        if (unsafe !== undefined && goesOut === undefined) {
          return null;
        }
        // The next message joins it: the queue's file gets both in one write, and they go together.
        const words =
          unsafe === undefined
            ? { draftId, text, picked }
            : {
                draftId: unsafe.draftId,
                text: `${unsafe.text}\n${text}`,
                picked: [...unsafe.picked, ...picked],
              };
        const changedAt = isoOf(yield* DateTime.now);
        yield* cache.drafts.note(accountId, (book) =>
          withTyped(
            book,
            { box, ...words },
            { newId: crypto.randomUUID(), changedAt, isOver: isOver(accountId) },
          ),
        );
        // Also when nothing changed: words the disk did not take may be told again.
        const onDisk = goesOut !== "now" && (yield* cache.drafts.write(accountId));
        const held = (yield* cache.drafts.of(accountId)).drafts.get(key);
        if (held === undefined) {
          // Not in the workspace any more, or signed out; or signed in again, and the file
          // from before is still to be deleted.
          const isSignedIn = (yield* accounts.signedInSessions).some(
            (session) => session.accountId === accountId,
          );
          return isSignedIn && !onDisk ? null : { onDisk: false, draftId: null };
        }
        if (goesOut !== undefined) {
          // Left out of the saves until the box is told of again: the message ends the draft, or its
          // words come back into the box.
          yield* FiberMap.remove(timers, key);
          beingTyped.add(key);
          return { onDisk, draftId: unsafe === undefined ? held.draftId : draftId };
        }
        if (held.isAhead) {
          const pauseOver = Effect.suspend(() => {
            beingTyped.delete(key);
            return ask(accountId, workspaceId);
          });
          if (isLeft) {
            yield* FiberMap.remove(timers, key);
            yield* pauseOver;
          } else {
            beingTyped.add(key);
            yield* later(key, draftSavePause, pauseOver);
          }
        }
        return { onDisk, draftId: held.draftId };
      }),
    remove: (seen) =>
      Effect.gen(function* () {
        const { box } = seen;
        const isDeleted = yield* cache.drafts.note(box.accountId, (book) =>
          withDeleted(book, seen),
        );
        yield* cache.drafts.write(box.accountId);
        const held = (yield* cache.drafts.of(box.accountId)).drafts.get(draftKeyOf(box));
        if (held !== undefined) {
          // Not what the person saw: the window took it off its list, and hears of it again.
          yield* listener.changed({ boxes: [{ box, draft: keptDraftOf(held) }] });
        }
        return isDeleted;
      }),
    open: (box) =>
      Effect.gen(function* () {
        lastOpen += 1;
        const opened = lastOpen;
        const { accountId, workspaceId, channelId, parentMessageId } = box;
        yield* openMessageOnScreen(channels, messages, {
          key: { accountId, workspaceId, channelId },
          place: { parentMessageId, messageId: null },
          isLatest: Effect.map(
            workspaces.view,
            ({ selected }) =>
              lastOpen === opened &&
              selected?.accountId === accountId &&
              selected.workspaceId === workspaceId,
          ),
          paging,
          notice: "Zeke could not open this draft's chat. Try again in a moment.",
          what: "A draft",
        });
      }),
    needsSaveAtQuit: Effect.gen(function* () {
      for (const { accountId } of yield* accounts.signedInSessions) {
        for (const workspaceId of yield* workspacesAhead(accountId)) {
          const { failures, isMissing } = syncOf(accountId, workspaceId);
          if (failures === 0 && !isMissing) {
            return true;
          }
        }
      }
      return false;
    }),
    saveNow: Effect.gen(function* () {
      // Before anything is waited for: a request under way may never be answered, and what its
      // round heard before would be lost with it.
      yield* cache.drafts.writeAll;
      beingTyped.clear();
      const waiting: Array<Effect.Effect<void>> = [];
      for (const { accountId } of yield* accounts.signedInSessions) {
        for (const workspaceId of yield* workspacesAhead(accountId)) {
          waiting.push(inTurn(accountId, workspaceId));
        }
      }
      yield* Effect.all(waiting, { concurrency: "unbounded", discard: true });
    }).pipe(Effect.timeoutOption("1500 millis"), Effect.asVoid),
  });
});

export class Drafts extends Context.Service<
  Drafts,
  {
    /** Every draft of the accounts shown in the app. */
    readonly all: Effect.Effect<ReadonlyArray<KeptDraft>>;
    /**
     * Keeps what a window's box holds; answers whether it is on the disk, and
     * under which id. `null`: not now. Above all, the draft in the file may be
     * a message whose queue the disk has not taken, whose words would be lost.
     */
    keep(request: KeepDraftRequest): Effect.Effect<KeepDraftAnswer | null>;
    /** Deletes a draft, here and on the server, if it still reads as the person saw it: whether it did. */
    remove(draft: SeenDraft): Effect.Effect<boolean>;
    /** Shows a draft's channel and thread. */
    open(box: DraftPlaceFields): Effect.Effect<void>;
    /** Whether the server lacks words it would take now, for the quit to wait a moment. */
    readonly needsSaveAtQuit: Effect.Effect<boolean>;
    /** Saves them, within a short bound: what does not go stays on the disk for the next start. */
    readonly saveNow: Effect.Effect<void>;
  }
>()("@zeke/desktop/Drafts") {
  static readonly layer = Layer.effect(Drafts, makeDrafts);
}
