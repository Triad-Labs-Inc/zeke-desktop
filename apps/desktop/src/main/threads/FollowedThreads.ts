import {
  type FollowedThreadsView,
  type LiveNotice,
  NotSignedIn,
  type ThreadFollowState,
} from "@zeke/shared";
import { Context, Duration, Effect, Layer, Predicate, Ref, Result } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { makeCoalesced } from "../coalesced.ts";
import { Live } from "../live/Live.ts";
import type { HeardNotice } from "../live/noticeFollowers.ts";
import { Messages } from "../messages/Messages.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type FollowedThreadsState,
  isThreadsOf,
  type StartedThreadsLoad,
  startFirstPage,
  startMore,
  threadsFor,
  withFirstPage,
  withFirstPageFailed,
  withMoreFailed,
  withMorePage,
  withThreadFollow,
  withThreadRead,
  withUnreadsOnly,
} from "./followedThreadLists.ts";

/**
 * The selected workspace's followed threads (Home's Threads view), kept
 * live, and following or unfollowing a thread. The rules of the list are
 * in `followedThreadLists.ts`; this file holds it, loads it and acts.
 *
 * - It follows the selected workspace (`Workspaces.follow`) and loads its
 *   first page at once, so the Threads switch's dot shows while the person
 *   is in Chats. Each account's `signed-in` token only; a token the server
 *   refused (401) is not used again by the loads that start by themselves
 *   until `Accounts` has checked it (`Accounts.follow`): the person's own
 *   asks (the Unreads switch, "Show older threads", Try again) still go.
 * - It hears every live notice (`Live.followNotices`): a thread read
 *   moves its "New" and an unfollow takes it out at once; a follow, a new
 *   message, a change (an edit, a delete, a parent gone), the channels
 *   changing and every catch-up after a connection opened read the first
 *   page again, coalesced and a moment later, so a burst reads it once or
 *   twice, never emptying what is shown meanwhile.
 * - Following or unfollowing (`setThreadFollow`) asks the server, then
 *   says it at once everywhere: the open thread and the channel's summary
 *   and the cache (`Messages.threadFollowed`), and this list. A failure
 *   changes nothing and shows one calm notice over the messages.
 * - Opening a thread of the list (`openThread`) shows its channel (the
 *   person's own, or a public one only viewed) and opens the thread
 *   there, exactly as from the channel, so replying, editing, reacting,
 *   files, typing and marking it seen all work the same.
 *
 * Nothing here logs an id, a name or a text: fixed sentences, with at
 * most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class FollowedThreadsListener extends Context.Service<
  FollowedThreadsListener,
  { changed(view: FollowedThreadsView): Effect.Effect<void> }
>()("@zeke/desktop/FollowedThreadsListener") {}

/** What people read when something here goes wrong. No ids, codes or jargon. */
export const followedThreadsNotices = {
  notLoaded: "Zeke could not load your threads.",
  notLoadedMore: "Zeke could not load older threads. Try again in a moment.",
  followNotChanged: "Zeke could not change following for that thread. Try again in a moment.",
  threadNotOpened: "Zeke could not open that thread. It may be in a channel you cannot see now.",
} as const;

/** How long a notice's reload waits, so a burst of notices reads the list once. */
export const reloadDelay = Duration.millis(250);

/** Whether `notice` may change what the list shows, beyond what it says itself. */
const changesList = (notice: LiveNotice | "caught-up") =>
  notice === "caught-up" ||
  Predicate.isTagged(notice, "ChannelMessage") ||
  (Predicate.isTagged(notice, "MessagesChanged") && notice.reactionOnly !== true) ||
  Predicate.isTagged(notice, "ChannelsChanged") ||
  Predicate.isTagged(notice, "MembersChanged");

const makeFollowedThreads = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const live = yield* Live;
  const listener = yield* FollowedThreadsListener;
  const scope = yield* Effect.scope;
  const coalesced = yield* makeCoalesced(scope);
  const state = yield* Ref.make<FollowedThreadsState | undefined>(undefined);
  // One counter for every load, across workspaces and filters.
  let lastLoad = 0;
  /** The number of the latest `openThread`: an older one stops (see there). */
  let lastOpen = 0;
  /** Tokens the server answered 401 for: no load that starts by itself uses them. */
  let refusedTokens: ReadonlySet<string> = new Set();

  const view: Effect.Effect<FollowedThreadsView> = Ref.get(state).pipe(
    Effect.map((current) => ({
      _tag: "FollowedThreadsView" as const,
      workspace:
        current === undefined
          ? null
          : {
              accountId: current.accountId,
              workspaceId: current.workspaceId,
              items: current.items,
              hasMore: current.hasMore,
              hasUnread: current.hasUnread,
              unreadsOnly: current.unreadsOnly,
              status: current.status,
              loadingMore: current.loadingMore,
              error: current.error,
            },
    })),
  );

  const publish = Effect.flatMap(view, (current) => listener.changed(current));

  const modifyState = <A>(
    modify: (
      current: FollowedThreadsState | undefined,
    ) => readonly [A, FollowedThreadsState | undefined],
  ) => Ref.modify(state, modify).pipe(Effect.tap(() => publish));

  /** `update` on the workspace `accountId` / `workspaceId`, if it is still the one held. */
  const updateFor = (
    accountId: string,
    workspaceId: string,
    update: (current: FollowedThreadsState) => FollowedThreadsState,
  ) =>
    modifyState(
      (current) =>
        [
          undefined,
          isThreadsOf(current, accountId, workspaceId) ? update(current) : current,
        ] as const,
    );

  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  /** The account's `signed-in` session, if any. */
  const sessionOf = (accountId: string) =>
    Effect.map(accounts.signedInSessions, (sessions) =>
      sessions.find((session) => session.accountId === accountId),
    );

  /** A 401 for `session`: its token waits for `Accounts`' check. */
  const refused = (session: SignedInSession) =>
    Effect.gen(function* () {
      refusedTokens = new Set(refusedTokens).add(session.token);
      yield* checkAccountsLater;
    });

  /** Runs `started` with `session`, and records its answer. */
  const runLoad = (started: StartedThreadsLoad, session: SignedInSession, more: boolean) =>
    Effect.gen(function* () {
      const answer = yield* server
        .listFollowedThreads(session.token, started.workspaceId, {
          unreadsOnly: started.unreadsOnly,
          limit: started.limit,
          before: started.before,
        })
        .pipe(Effect.result);
      const { accountId, workspaceId, load } = started;
      if (Result.isSuccess(answer)) {
        yield* updateFor(accountId, workspaceId, (current) =>
          more
            ? withMorePage(current, load, answer.success)
            : withFirstPage(current, load, answer.success),
        );
        return;
      }
      yield* Effect.logWarning(
        `Loading followed threads failed: ${describeFailure(answer.failure)}`,
      );
      if (answer.failure instanceof NotSignedIn) {
        yield* refused(session);
      }
      yield* updateFor(accountId, workspaceId, (current) =>
        more
          ? withMoreFailed(current, load, followedThreadsNotices.notLoadedMore)
          : withFirstPageFailed(current, load, followedThreadsNotices.notLoaded),
      );
    });

  /**
   * Reads the first page of the workspace held again (as many as shown),
   * and waits for it. `byPerson`: the person asked, so a refused token is
   * tried all the same.
   */
  const loadFirstPage = (byPerson: boolean) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current === undefined) {
        return;
      }
      const session = yield* sessionOf(current.accountId);
      if (session === undefined || (!byPerson && refusedTokens.has(session.token))) {
        return;
      }
      const started = yield* modifyState((latest) => {
        if (!isThreadsOf(latest, current.accountId, current.workspaceId)) {
          return [undefined, latest] as const;
        }
        const [load, next] = startFirstPage(latest, lastLoad);
        lastLoad = load.load;
        return [load, next] as const;
      });
      if (started !== undefined) {
        yield* runLoad(started, session, false);
      }
    });

  /** A reload a moment from now, coalesced per workspace (see the top of this file). */
  const reloadSoon = (accountId: string, workspaceId: string) =>
    coalesced(
      `followed threads ${accountId} ${workspaceId}`,
      Effect.gen(function* () {
        yield* Effect.sleep(reloadDelay);
        if (isThreadsOf(yield* Ref.get(state), accountId, workspaceId)) {
          yield* loadFirstPage(false);
        }
      }),
    );

  /** The selected workspace changed, or the accounts: start over for another, load a new one. */
  const selectionChanged = Effect.gen(function* () {
    const selected = (yield* workspaces.view).selected;
    const sessions = yield* accounts.signedInSessions;
    // A refused token that is `signed-in` again was confirmed by `Accounts`.
    const signedIn = new Set(sessions.map((session) => session.token));
    refusedTokens = new Set([...refusedTokens].filter((token) => !signedIn.has(token)));
    const startOver = yield* modifyState((current) => {
      if (selected === null) {
        return [false, undefined] as const;
      }
      if (isThreadsOf(current, selected.accountId, selected.workspaceId)) {
        return [current.status === "idle" || current.status === "error", current] as const;
      }
      return [true, threadsFor(selected.accountId, selected.workspaceId)] as const;
    });
    if (startOver) {
      yield* Effect.forkIn(loadFirstPage(false), scope);
    }
  });

  /** A notice a connection heard (see the top of this file). Must not wait. */
  const noticeHeard = ({ accountId, workspaceId, notice }: HeardNotice) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (!isThreadsOf(current, accountId, workspaceId)) {
        return;
      }
      if (notice !== "caught-up" && Predicate.isTagged(notice, "ThreadRead")) {
        const changed = yield* modifyState((latest) => {
          if (!isThreadsOf(latest, accountId, workspaceId)) {
            return [false, latest] as const;
          }
          const next = withThreadRead(
            latest,
            notice.channelId,
            notice.parentMessageId,
            notice.lastSeenSequence,
          );
          return [next.reload, next.state] as const;
        });
        if (changed) {
          yield* reloadSoon(accountId, workspaceId);
        }
        return;
      }
      if (notice !== "caught-up" && Predicate.isTagged(notice, "ThreadFollow")) {
        yield* followChanged(
          { accountId, workspaceId, channelId: notice.channelId },
          notice.parentMessageId,
          notice.following,
        );
        return;
      }
      if (changesList(notice)) {
        yield* reloadSoon(accountId, workspaceId);
      }
    });

  /** The thread was followed or unfollowed: the list follows (see `withThreadFollow`). */
  const followChanged = (key: ChannelKey, parentMessageId: string, following: boolean) =>
    Effect.gen(function* () {
      const reload = yield* modifyState((latest) => {
        if (!isThreadsOf(latest, key.accountId, key.workspaceId)) {
          return [false, latest] as const;
        }
        const next = withThreadFollow(latest, key.channelId, parentMessageId, following);
        return [next.reload, next.state] as const;
      });
      if (reload) {
        yield* reloadSoon(key.accountId, key.workspaceId);
      }
    });

  const setThreadFollow = (key: ChannelKey, parentMessageId: string, following: boolean) =>
    Effect.gen(function* () {
      const session = yield* sessionOf(key.accountId);
      const answer =
        session === undefined
          ? undefined
          : yield* server
              .setThreadFollow(
                session.token,
                key.workspaceId,
                key.channelId,
                parentMessageId,
                following,
              )
              .pipe(Effect.result);
      if (answer === undefined || Result.isFailure(answer)) {
        if (answer !== undefined) {
          yield* Effect.logWarning(`Following a thread failed: ${describeFailure(answer.failure)}`);
          if (answer.failure instanceof NotSignedIn && session !== undefined) {
            yield* refused(session);
          }
        }
        yield* messages.showNotice(followedThreadsNotices.followNotChanged);
        return false;
      }
      const stored: ThreadFollowState = answer.success;
      yield* messages.threadFollowed(
        key,
        stored.parentMessageId,
        stored.following,
        stored.lastSeenSequence,
      );
      yield* followChanged(key, stored.parentMessageId, stored.following);
      return true;
    });

  const openThread = (key: ChannelKey, parentMessageId: string) =>
    Effect.gen(function* () {
      const { accountId, workspaceId, channelId } = key;
      // Only the latest pick acts: one picked since, or another workspace
      // selected, stops this one before its next step, and its notice.
      lastOpen += 1;
      const request = lastOpen;
      const isLatest = Effect.map(
        Ref.get(state),
        (current) => request === lastOpen && isThreadsOf(current, accountId, workspaceId),
      );
      const isOnScreen = Effect.map(
        channels.onScreen,
        (onScreen) =>
          onScreen?.accountId === accountId &&
          onScreen.workspaceId === workspaceId &&
          onScreen.channelId === channelId,
      );
      if (!(yield* isOnScreen)) {
        yield* channels.select(accountId, workspaceId, channelId);
      }
      if (!(yield* isLatest)) {
        return;
      }
      // A public channel the person only reads is viewed, as Browse does.
      if (!(yield* isOnScreen)) {
        yield* channels.browse(accountId, workspaceId);
        if (!(yield* isLatest)) {
          return;
        }
        yield* channels.viewChannel(accountId, workspaceId, channelId);
      }
      if (!(yield* isLatest)) {
        return;
      }
      if (!(yield* isOnScreen)) {
        yield* Effect.logWarning("A followed thread's channel could not be opened.");
        yield* messages.showNotice(followedThreadsNotices.threadNotOpened);
        return;
      }
      yield* messages.openThread(accountId, workspaceId, channelId, parentMessageId);
    });

  yield* workspaces.follow(Effect.forkIn(selectionChanged, scope).pipe(Effect.asVoid));
  yield* accounts.follow(Effect.forkIn(selectionChanged, scope).pipe(Effect.asVoid));
  yield* live.followNotices((heard) =>
    Effect.forkIn(noticeHeard(heard), scope).pipe(Effect.asVoid),
  );
  yield* selectionChanged;

  /** Whether `accountId` / `workspaceId` is the workspace held, else logs. */
  const holdsOrLog = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (isThreadsOf(yield* Ref.get(state), accountId, workspaceId)) {
        return true;
      }
      yield* Effect.logWarning(
        "The window acted on followed threads of a workspace not on screen; nothing was done.",
      );
      return false;
    });

  return FollowedThreads.of({
    view,
    refresh: (accountId, workspaceId) =>
      Effect.gen(function* () {
        if (yield* holdsOrLog(accountId, workspaceId)) {
          yield* loadFirstPage(true);
        }
      }),
    setUnreadsOnly: (accountId, workspaceId, unreadsOnly) =>
      Effect.gen(function* () {
        if (!(yield* holdsOrLog(accountId, workspaceId))) {
          return;
        }
        yield* updateFor(accountId, workspaceId, (current) =>
          withUnreadsOnly(current, unreadsOnly),
        );
        yield* loadFirstPage(true);
      }),
    loadMore: (accountId, workspaceId) =>
      Effect.gen(function* () {
        if (!(yield* holdsOrLog(accountId, workspaceId))) {
          return;
        }
        const session = yield* sessionOf(accountId);
        if (session === undefined) {
          return;
        }
        const started = yield* modifyState((current) => {
          if (!isThreadsOf(current, accountId, workspaceId)) {
            return [undefined, current] as const;
          }
          const [load, next] = startMore(current, lastLoad);
          if (load !== undefined) {
            lastLoad = load.load;
          }
          return [load, next] as const;
        });
        if (started !== undefined) {
          yield* runLoad(started, session, true);
        }
      }),
    setThreadFollow,
    openThread,
  });
});

export class FollowedThreads extends Context.Service<
  FollowedThreads,
  {
    /** The selected workspace's followed threads, as the window gets them. */
    readonly view: Effect.Effect<FollowedThreadsView>;
    /** Reads the list of the workspace on screen again, now (Try again, the window's focus). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** The Unreads switch: the list starts over with only threads with news, or all. */
    setUnreadsOnly(
      accountId: string,
      workspaceId: string,
      unreadsOnly: boolean,
    ): Effect.Effect<void>;
    /** "Show older threads": the page after those shown, if any. */
    loadMore(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * Follows or unfollows the thread of `parentMessageId` in channel
     * `key` (see the top of this file). Answers whether the server took
     * it; a failure shows a notice over the messages.
     */
    setThreadFollow(
      key: ChannelKey,
      parentMessageId: string,
      following: boolean,
    ): Effect.Effect<boolean>;
    /**
     * Shows channel `key` (selected, or viewed for a public channel the
     * person only reads) and opens the thread of `parentMessageId` there.
     */
    openThread(key: ChannelKey, parentMessageId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/FollowedThreads") {
  static readonly layer = Layer.effect(FollowedThreads, makeFollowedThreads);
}
