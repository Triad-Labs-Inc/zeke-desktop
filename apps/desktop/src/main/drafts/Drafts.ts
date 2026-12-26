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
  type KeptDraftName,
  type KeptDraft,
  longestKeptDraft,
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
  type DraftBook,
  currentIdOf,
  hasWords,
  type HeldDraft,
  type ServerDraft,
  withDeleted,
  withEndHeard,
  withNewId,
  withoutQueued,
  withOver,
  withOverHeard,
  withSaveTaken,
  withSaveTried,
  withServerList,
  withTyped,
  withUnsentDeleted,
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
 * the words the server does not have. A new draft waits while a message
 * written in its box before is still to be sent (`Messages` sends it, and
 * names the draft it was).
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
  /** Counts what asks for the list again; the list is as new as `read`. */
  wanted: number;
  read: number;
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

/** The next draft of `book` in the workspace whose words the server should get. */
const nextToSave = (
  book: DraftBook,
  workspaceId: string,
  queue: ReadonlyArray<UnsentMessage>,
  refused: WorkspaceSync["refused"],
) =>
  [...book.drafts].find(
    ([key, draft]) =>
      draft.workspaceId === workspaceId &&
      draft.isAhead &&
      hasWords(draft.text) &&
      canGoToServer(draft.text) &&
      refused.get(key)?.draft !== draft &&
      !queue.some(
        (message) =>
          message.status === "waiting" && message.draftId !== undefined && isOfBox(message, draft),
      ),
  )?.[1];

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
  const turns = new Map<string, Semaphore.Semaphore>();
  /** Tokens the server refused: not used again before `Accounts` has checked them. */
  const refusedTokens = new Set<string>();
  /** The accounts whose drafts the windows were told of. */
  const shown = new Set<string>();
  /** Drafts sent or deleted here, for a list the server answered before it knew. */
  const over = new Set<string>();
  let lastOpen = 0;

  const syncOf = (accountId: string, workspaceId: string): WorkspaceSync => {
    const key = workspaceKey(accountId, workspaceId);
    const known = syncs.get(key);
    if (known !== undefined) {
      return known;
    }
    const made = {
      wanted: 1,
      read: 0,
      isMissing: false,
      failures: 0,
      refused: new Map(),
      heard: new Map(),
    };
    syncs.set(key, made);
    return made;
  };

  const noteOver = (draftId: string) => {
    over.delete(draftId);
    over.add(draftId);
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

  /** The drafts that are on their way as messages. */
  const queuedDraftIds = (accountId: string) =>
    Effect.map(
      cache.unsentMessages(accountId),
      (queue) => new Set(queue.flatMap(({ draftId }) => draftId ?? [])),
    );

  /** Runs `work` once `pause` has passed with nobody asking again under `name`. */
  const later = (name: string, pause: Duration.Input, work: Effect.Effect<void>) =>
    Effect.asVoid(FiberMap.run(timers, name, Effect.andThen(Effect.sleep(pause), work)));

  /** A call failed: whether the worker goes on, and what is done about it. */
  const failed = (
    sentence: string,
    accountId: string,
    workspaceId: string,
    token: string,
    failure: Parameters<typeof describeFailure>[0],
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${sentence}: ${describeFailure(failure)}`);
      if (failure instanceof NotSignedIn) {
        refusedTokens.add(token);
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
      sync.wanted += 1;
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
        sync.wanted += 1;
      }
      sync.heard.clear();
      if (sync.read === sync.wanted) {
        return true;
      }
      const { wanted } = sync;
      // Those queued now and those queued once it answers: a message that arrives in
      // between ends a draft the answer still lists.
      const queuedBefore = yield* queuedDraftIds(accountId);
      const answer = yield* server.listDrafts(token, workspaceId).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        if (answer.failure instanceof RouteMissing) {
          sync.isMissing = true;
          return false;
        }
        yield* failed("Reading the drafts failed", accountId, workspaceId, token, answer.failure);
        return false;
      }
      sync.read = wanted;
      const listed = answer.success.drafts.map(serverDraftOf);
      const queued = new Set([...queuedBefore, ...(yield* queuedDraftIds(accountId))]);
      yield* cache.drafts.change(accountId, (book) => {
        const ended = new Set(book.ended.map(({ draftId }) => draftId));
        const isOver = (id: string) => queued.has(id) || ended.has(id) || over.has(id);
        // One that is over here with nothing left to tell the server of it:
        // an older server took its message and knew nothing of drafts.
        const untold = listed.filter(({ id }) => over.has(id) && !queued.has(id) && !ended.has(id));
        return withUnsentDeleted(
          withServerList(book, accountId, workspaceId, listed, isOver),
          untold.map(({ id, channelId, parentMessageId }) => ({
            accountId,
            workspaceId,
            channelId,
            parentMessageId,
            draftId: id,
          })),
        );
      });
      return true;
    });

  /** Tells the server of one draft that is over. */
  const tellEnded = (accountId: string, workspaceId: string, token: string, draftId: string) =>
    Effect.gen(function* () {
      const answer = yield* server.deleteDraft(token, workspaceId, draftId).pipe(Effect.result);
      // An id the server does not take is no draft of its either.
      if (Result.isFailure(answer) && !(answer.failure instanceof InvalidWorkspaceRequest)) {
        yield* failed("Deleting a draft failed", accountId, workspaceId, token, answer.failure);
        return false;
      }
      yield* cache.drafts.change(accountId, (book) => withEndHeard(book, draftId));
      // There may be room for one it refused at the limit.
      roomMade(syncOf(accountId, workspaceId));
      return true;
    });

  /** Saves one draft on the server. */
  const save = (accountId: string, workspaceId: string, token: string, chosen: HeldDraft) =>
    Effect.gen(function* () {
      const key = draftKeyOf(chosen);
      // On the disk before the call goes out, or not at all: were Zeke to stop after it, a
      // draft emptied then would not be deleted there, and would come back.
      if (!(yield* cache.drafts.change(accountId, (book) => withSaveTried(book, chosen)))) {
        yield* tryLater(accountId, workspaceId);
        return false;
      }
      const sent = (yield* cache.drafts.of(accountId)).drafts.get(key);
      if (sent?.draftId !== chosen.draftId) {
        return true;
      }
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
          noteOver(sent.draftId);
        }
        yield* cache.drafts.change(accountId, (book) =>
          Predicate.isTagged(result, "MessageDraftSaved")
            ? withSaveTaken(book, sent, isoOf(result.updatedAt))
            : withOver(book, sent, crypto.randomUUID(), now),
        );
        return true;
      }
      const { failure } = answer;
      if (
        failure instanceof NotSignedIn ||
        failure instanceof WorkspaceNotFound ||
        failure instanceof ServerUnreachable
      ) {
        yield* failed("Saving a draft failed", accountId, workspaceId, token, failure);
        return false;
      }
      // Refused for good as it is: it stays on this computer. An id the server
      // takes for another box's is given up once, for a new one.
      yield* Effect.logInfo(`A draft was not taken by the server: ${describeFailure(failure)}`);
      const { refused } = syncOf(accountId, workspaceId);
      const isIdTaken = failure instanceof InvalidWorkspaceRequest && !refused.has(key);
      if (isIdTaken) {
        yield* cache.drafts.change(accountId, (book) => withNewId(book, sent, crypto.randomUUID()));
        refused.set(key, { draft: sent, isForRoom: false });
        return true;
      }
      const held = (yield* cache.drafts.of(accountId)).drafts.get(key);
      refused.set(key, {
        draft: held?.text === sent.text ? held : sent,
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
        if (session === undefined || refusedTokens.has(session.token) || sync.isMissing) {
          return;
        }
        const { token } = session;
        if (!(yield* readList(accountId, workspaceId, token))) {
          return;
        }
        const book = yield* cache.drafts.of(accountId);
        const ended = book.ended.find((each) => each.workspaceId === workspaceId);
        const chosen =
          ended === undefined
            ? nextToSave(book, workspaceId, yield* cache.unsentMessages(accountId), sync.refused)
            : undefined;
        if (ended === undefined && chosen === undefined) {
          sync.failures = 0;
          return;
        }
        const goesOn =
          ended === undefined
            ? chosen === undefined || (yield* save(accountId, workspaceId, token, chosen))
            : yield* tellEnded(accountId, workspaceId, token, ended.draftId);
        if (!goesOn) {
          return;
        }
        sync.failures = 0;
      }
    });

  /** {@link syncOnce}, in turn: a box's calls never overtake each other. */
  const inTurn = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const key = workspaceKey(accountId, workspaceId);
      const turn = turns.get(key) ?? (yield* Semaphore.make(1));
      turns.set(key, turn);
      yield* syncOnce(accountId, workspaceId).pipe(Semaphore.withPermit(turn));
    });

  /** Has the workspace's worker run, in the background, once more if it does already. */
  function ask(accountId: string, workspaceId: string): Effect.Effect<void> {
    return coalesced(workspaceKey(accountId, workspaceId), inTurn(accountId, workspaceId));
  }

  /** The account's workspaces with something the server has not heard. */
  const workspacesAhead = (accountId: string) =>
    Effect.map(cache.drafts.of(accountId), ({ drafts, ended }) => [
      ...new Set([
        ...[...drafts.values()]
          .filter(({ isAhead, text }) => isAhead && hasWords(text) && canGoToServer(text))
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

  /** An account's drafts as the windows are first told of them. */
  const show = (accountId: string) =>
    Effect.gen(function* () {
      shown.add(accountId);
      // Zeke may have stopped just after a message was queued, before its draft went.
      const queued = yield* queuedDraftIds(accountId);
      yield* cache.drafts.change(accountId, (book) => withoutQueued(book, queued));
      return [...(yield* cache.drafts.of(accountId)).drafts.values()].map(keptDraftOf);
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
      const boxes = [...new Set([...before.drafts.keys(), ...after.drafts.keys()])].flatMap(
        (key) => {
          const was = before.drafts.get(key);
          const is = after.drafts.get(key);
          const draft = is ?? was;
          return draft === undefined ||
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
          noteOver(ended.draftId);
          yield* ask(accountId, ended.workspaceId);
        }
      }
    }),
  );

  yield* accounts.follow(
    Effect.gen(function* () {
      const sessions = yield* accounts.signedInSessions;
      const tokens = new Set(sessions.map(({ token }) => token));
      const isChecking = (yield* accounts.view).accounts.some(
        ({ status }) => status === "checking",
      );
      for (const token of refusedTokens) {
        if (!tokens.has(token) || !isChecking) {
          refusedTokens.delete(token);
        }
      }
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

  // A message that left the queue lets the next draft of its box go.
  yield* cache.followUnsent(
    Effect.gen(function* () {
      const unsent = yield* cache.allUnsent;
      for (const { draftId } of unsent) {
        if (draftId !== undefined) {
          noteOver(draftId);
        }
      }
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
        sync.wanted += 1;
        sync.isMissing = false;
        sync.failures = 0;
        sync.refused.clear();
        yield* ask(accountId, workspaceId);
      } else if (Predicate.isTagged(notice, "ChannelsChanged")) {
        // Where the person may write may have changed, and with it what is listed.
        sync.wanted += 1;
        sync.refused.clear();
        yield* soon;
      } else if (Predicate.isTagged(notice, "MessageDraftChanged")) {
        const { updatedAt } = notice;
        const draftId = notice.draftId.toLowerCase();
        if (updatedAt === null) {
          sync.heard.delete(draftId);
          noteOver(draftId);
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
    keep: ({ box, draftId, text, picked, isLeft }) =>
      Effect.gen(function* () {
        const { accountId, workspaceId } = box;
        // One whose sign-in was just lost too: its last words stay with the rest.
        const isKnown = (yield* accounts.view).accounts.some(({ id }) => id === accountId);
        if (!isKnown || text.length > longestKeptDraft) {
          return { onDisk: false, draftId: null };
        }
        const queued = yield* queuedDraftIds(accountId);
        const now = isoOf(yield* DateTime.now);
        const onDisk = yield* cache.drafts.change(accountId, (book) =>
          withTyped(
            book,
            { box, draftId, text, picked },
            {
              newId: crypto.randomUUID(),
              changedAt: now,
              isOver: (id) =>
                over.has(id) || queued.has(id) || book.ended.some((ended) => ended.draftId === id),
            },
          ),
        );
        const keptId = currentIdOf(yield* cache.drafts.of(accountId), box, draftId) ?? null;
        const work = ask(accountId, workspaceId);
        const name = `typed ${workspaceKey(accountId, workspaceId)}`;
        if (isLeft) {
          yield* FiberMap.remove(timers, name);
          if ((yield* workspacesAhead(accountId)).includes(workspaceId)) {
            yield* work;
          }
        } else {
          yield* later(name, draftSavePause, work);
        }
        return { onDisk, draftId: keptId };
      }),
    remove: ({ box, draftId }) =>
      Effect.asVoid(cache.drafts.change(box.accountId, (book) => withDeleted(book, box, draftId))),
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
    /** Keeps what a window's box holds; answers whether it is on the disk, and under which id. */
    keep(request: KeepDraftRequest): Effect.Effect<KeepDraftAnswer>;
    /** Deletes a draft, here and on the server; one that took its place since stays. */
    remove(draft: KeptDraftName): Effect.Effect<void>;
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
