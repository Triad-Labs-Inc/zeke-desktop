import { MessageNotFound, messagePageSize } from "@zeke/shared";
import { Effect, Result, type Scope } from "effect";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { ServerApi } from "../ServerApi.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import type { MessagesState } from "./messagesState.ts";
import {
  addCachedThreadPage,
  closeThread,
  finishThreadLoad,
  isThreadOpen,
  openThread,
  type OpenThreadPlace,
  openThreadPlaceOf,
  type StartedThreadLoad,
  startOlderRepliesLoad,
  startThreadLoad,
  threadStretchOf,
} from "./threadLists.ts";

/**
 * The loads of the open thread (see `threadLists.ts` for the rules): its
 * newest page when it opens, turns stale (`start`, which `Messages` runs
 * with what every recorded answer returns) or did not load (`retry`), and
 * its older pages on the person's ask. Built inside `Messages` over its
 * state, and logging only fixed sentences, as it does.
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
  /**
   * Catches the channel on screen up to its largest position as far as the
   * app has heard, which a page may have raised past the run's end.
   */
  readonly catchUp: () => Effect.Effect<void>;
  /** Where the loads a change starts run. */
  readonly scope: Scope.Scope;
}) => {
  const { readState, modifyState, cache, server, loadFailed, answered, catchUp, scope } = deps;
  /** Those that follow where the open thread is (`follow`). */
  const followers: Array<(open: OpenThreadPlace | undefined) => Effect.Effect<void>> = [];

  /** Tells the followers where the open thread is now, after it opened or closed. */
  const tellFollowers = Effect.gen(function* () {
    const open = openThreadPlaceOf(yield* readState);
    for (const follower of followers) {
      yield* follower(open);
    }
  });

  /** Starts `started`, if any, in the background. */
  const start = (started: StartedThreadLoad | undefined): Effect.Effect<void> =>
    started === undefined ? Effect.void : Effect.asVoid(Effect.forkIn(run(started), scope));

  /** Runs `step` over the state, and starts the load it returns. */
  const finish = (
    step: (current: MessagesState) => readonly [StartedThreadLoad | undefined, MessagesState],
  ) => Effect.flatMap(modifyState(step), start);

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
      if (cached !== undefined && (!started.older || cached.claim !== undefined)) {
        yield* finish((current) => addCachedThreadPage(current, started, cached));
        if (started.older) {
          return;
        }
      }
      const { token } = started;
      if (token === undefined) {
        // Without a token the server cannot be asked: as when it cannot be reached.
        yield* finish((current) => finishThreadLoad(current, started, { kind: "failed" }));
        return;
      }
      const channelSavesBefore = yield* cache.channelSaves(started.accountId, started.workspaceId);
      const answer = yield* server
        .listThreadReplies(token, started.workspaceId, started.channelId, parentMessageId, {
          limit: messagePageSize,
          // The server pages a thread by sequence (`ThreadCursor`).
          ...(before === undefined ? {} : { before: before.sequence }),
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveThreadPage(started, threadStretchOf(answer.success, before));
        yield* finish((current) =>
          finishThreadLoad(current, started, { kind: "loaded", page: answer.success }),
        );
        yield* answered(started.accountId, token);
        // The page's latest position may be past the run's end: the replies
        // there, which the page leaves out, come with the catch-up.
        yield* catchUp();
        return;
      }
      const failure = answer.failure;
      if (failure instanceof MessageNotFound) {
        yield* Effect.logWarning("Loading a thread failed: MessageNotFound");
        yield* finish((current) => finishThreadLoad(current, started, { kind: "not-found" }));
        // Gone, if it was ever there: its queued replies keep no excerpt of
        // it, and the catch-up of changes reads how it went.
        yield* cache.parentGone(started, parentMessageId);
        yield* catchUp();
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

  /** Runs `begin` over the state, and the load it started, if any, and waits for it. */
  const runStarted = (
    begin: (current: MessagesState) => readonly [StartedThreadLoad | undefined, MessagesState],
  ) =>
    Effect.gen(function* () {
      const started = yield* modifyState(begin);
      if (started !== undefined) {
        yield* run(started);
      }
    });

  return {
    /** Opens the thread of `parentMessageId` in `key`, in place of any other, and loads its newest page. */
    open: (key: ChannelKey, parentMessageId: string) =>
      Effect.gen(function* () {
        const started = yield* modifyState((current) => {
          const opened = openThread(current, key, parentMessageId);
          return isThreadOpen(opened, key, parentMessageId)
            ? startThreadLoad(opened)
            : ([undefined, current] as const);
        });
        yield* tellFollowers;
        if (started !== undefined) {
          yield* run(started);
        }
      }),
    /** Closes the open thread of `key`; its loads' answers then change nothing. */
    close: (key: ChannelKey) =>
      Effect.andThen(
        modifyState((current) => [undefined, closeThread(current, key)] as const),
        tellFollowers,
      ),
    /**
     * Runs `follower` with where the open thread is after it opens or
     * closes, for `Live`, which stops the person's typing in a thread that
     * closed. A thread also closes when its channel leaves the screen,
     * which `Channels.follow` tells.
     */
    follow: (follower: (open: OpenThreadPlace | undefined) => Effect.Effect<void>) =>
      Effect.sync(() => {
        followers.push(follower);
      }),
    /** Loads the replies before the first known of the thread of `parentMessageId`, open in `key`. */
    loadOlder: (key: ChannelKey, parentMessageId: string) =>
      runStarted((current) =>
        isThreadOpen(current, key, parentMessageId)
          ? startOlderRepliesLoad(current)
          : ([undefined, current] as const),
      ),
    start,
    /**
     * Loads the open thread's newest page again when its last load did not
     * work (`unreachable`, or `loading` while its account was checked):
     * for the window's focus, and when the live connection opens or
     * passes a check (the server can be reached again). Never a thread
     * whose parent was deleted (it is gone), nor one the server answered
     * not found, whose answer a focus does not change: it loads again
     * only when the person opens it again or its parent arrives
     * (`threadAfterStretch`).
     */
    retry: runStarted((current) =>
      current.thread?.status === "unreachable" || current.thread?.status === "loading"
        ? startThreadLoad(current)
        : ([undefined, current] as const),
    ),
  };
};
