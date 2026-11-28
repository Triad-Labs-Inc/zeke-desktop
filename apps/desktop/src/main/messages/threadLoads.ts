import { MessageNotFound, messagePageSize } from "@zeke/shared";
import { Effect, Result, type Scope } from "effect";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { ServerApi } from "../ServerApi.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import type { MessagesState } from "./messageLists.ts";
import {
  addCachedThreadPage,
  closeThread,
  finishThreadLoad,
  isThreadOpen,
  openThread,
  type StartedThreadLoad,
  startOlderRepliesLoad,
  startStaleThreadLoad,
  startThreadLoad,
  threadStretchOf,
} from "./threadLists.ts";

/**
 * The loads of the open thread (see `threadLists.ts` for the rules): its
 * newest page when it opens or turns stale, and its older pages on the
 * person's ask. Built inside `Messages` over its state, and logging only
 * fixed sentences, as it does.
 */
export const makeThreadLoads = (deps: {
  readonly readState: Effect.Effect<MessagesState>;
  readonly modifyState: <A>(
    modify: (current: MessagesState) => readonly [A, MessagesState],
  ) => Effect.Effect<A>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly loadFailed: ReturnType<typeof makeLoadFailures>["loadFailed"];
  /** The server answered a call of the account with `token`, as for any load. */
  readonly answered: (accountId: string, token: string) => Effect.Effect<void>;
  /** Where the loads a change starts run. */
  readonly scope: Scope.Scope;
}) => {
  const { readState, modifyState, cache, server, loadFailed, answered, scope } = deps;
  const updateState = (update: (current: MessagesState) => MessagesState) =>
    modifyState((current) => [undefined, update(current)] as const);

  /**
   * Runs `started`: the cache first, which holds the thread when its run
   * holds the parent, then the server, whose page is saved to the cache.
   * An older page from the cache ends the load when it continues the
   * replies; otherwise the server is asked.
   */
  const run = (started: StartedThreadLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { parentMessageId, parentSequence, before } = started;
      const cached =
        parentSequence === undefined
          ? undefined
          : yield* cache.threadPage(
              started,
              { id: parentMessageId, sequence: parentSequence },
              before,
              messagePageSize,
            );
      if (cached !== undefined && (before === undefined || cached.claim !== undefined)) {
        yield* updateState((current) => addCachedThreadPage(current, started, cached));
        if (before !== undefined) {
          return;
        }
      }
      const { token } = started;
      if (token === undefined) {
        // Without a token the server cannot be asked: as when it cannot be reached.
        yield* updateState((current) => finishThreadLoad(current, started, { kind: "failed" }));
        return;
      }
      const channelSavesBefore = yield* cache.channelSaves(started.accountId, started.workspaceId);
      const answer = yield* server
        .listThreadReplies(token, started.workspaceId, started.channelId, parentMessageId, {
          limit: messagePageSize,
          ...(before === undefined ? {} : { before }),
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveThreadPage(started, threadStretchOf(answer.success, before));
        yield* updateState((current) =>
          finishThreadLoad(current, started, { kind: "loaded", page: answer.success }),
        );
        yield* answered(started.accountId, token);
        return;
      }
      const failure = answer.failure;
      if (failure instanceof MessageNotFound) {
        yield* Effect.logWarning("Loading a thread failed: MessageNotFound");
        yield* updateState((current) => finishThreadLoad(current, started, { kind: "not-found" }));
        return;
      }
      yield* loadFailed(
        "Loading a thread",
        { ...started, token },
        channelSavesBefore,
        failure,
        (current) => finishThreadLoad(current, started, { kind: "failed" }),
      );
    });

  /**
   * Loads the open thread's newest page again, in the background, when it
   * turned stale. `Messages` runs it after every change, so it looks
   * first, and changes the state (a change that runs it again) only then.
   */
  const reloadIfStale = Effect.gen(function* () {
    if ((yield* readState).thread?.stale !== true) {
      return;
    }
    const started = yield* modifyState(startStaleThreadLoad);
    if (started !== undefined) {
      yield* Effect.forkIn(run(started), scope);
    }
  });

  /** Runs `start` over the state, and the load it started, if any, and waits for it. */
  const runStarted = (
    start: (current: MessagesState) => readonly [StartedThreadLoad | undefined, MessagesState],
  ) =>
    Effect.gen(function* () {
      const started = yield* modifyState(start);
      if (started !== undefined) {
        yield* run(started);
      }
    });

  return {
    /** Opens the thread of `parentMessageId` in `key`, and loads its newest page. */
    open: (key: ChannelKey, parentMessageId: string) =>
      runStarted((current) => {
        const opened = openThread(current, key, parentMessageId);
        return isThreadOpen(opened, key, parentMessageId)
          ? startThreadLoad(opened)
          : ([undefined, current] as const);
      }),
    /** Closes the open thread of `key`; its loads' answers then change nothing. */
    close: (key: ChannelKey) => updateState((current) => closeThread(current, key)),
    /** Loads the replies before the first known of the thread of `parentMessageId`, open in `key`. */
    loadOlder: (key: ChannelKey, parentMessageId: string) =>
      runStarted((current) =>
        isThreadOpen(current, key, parentMessageId)
          ? startOlderRepliesLoad(current)
          : ([undefined, current] as const),
      ),
    reloadIfStale,
    /** Loads the open thread's newest page again when its last load did not work: for the window's focus. */
    retry: runStarted((current) =>
      current.thread !== undefined && current.thread.status !== "loaded"
        ? startThreadLoad(current)
        : ([undefined, current] as const),
    ),
  };
};
