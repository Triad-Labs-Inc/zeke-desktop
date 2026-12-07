import type { FollowedThreadsView, LiveNotice, ThreadFollowState } from "@zeke/shared";
import { Context, Duration, Effect, Layer, Predicate, Result } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { showChannelOnScreen } from "../channels/showChannel.ts";
import type { HeardNotice } from "../live/noticeFollowers.ts";
import { Messages } from "../messages/Messages.ts";
import { ServerApi } from "../ServerApi.ts";
import { makeSelectedWorkspaceList } from "../workspaceLists/selectedWorkspaceList.ts";
import {
  type Changed,
  type FollowedThreadsState,
  isThreadsOf,
  type StartedThreadsLoad,
  threadsFor,
  threadsPageSizes,
  withFirstPage,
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
 * - It holds and loads the list as `selectedWorkspaceList.ts` does for
 *   every list of the selected workspace, so the Threads switch's dot
 *   shows while the person is in Chats.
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

/** The list as the window gets it. */
const viewOf = (current: FollowedThreadsState | undefined): FollowedThreadsView => ({
  _tag: "FollowedThreadsView",
  workspace:
    current === undefined
      ? null
      : {
          accountId: current.accountId,
          workspaceId: current.workspaceId,
          items: current.items,
          hasMore: current.hasMore,
          hasUnread: current.hasUnread,
          unreadsOnly: current.query.unreadsOnly,
          status: current.status,
          reloading: current.loadingFirst,
          loadingMore: current.loadingMore,
          error: current.error,
        },
});

const makeFollowedThreads = Effect.gen(function* () {
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const listener = yield* FollowedThreadsListener;

  const list = yield* makeSelectedWorkspaceList({
    name: "followed threads",
    listFor: threadsFor,
    sizes: threadsPageSizes,
    fetch: (token, started: StartedThreadsLoad) =>
      server.listFollowedThreads(token, started.workspaceId, {
        unreadsOnly: started.query.unreadsOnly,
        limit: started.limit,
        before: started.before,
      }),
    withFirstPage,
    withMorePage,
    notices: followedThreadsNotices,
    reloadDelay,
    publish: (current) => listener.changed(viewOf(current)),
  });

  /** A change the list works out itself (see `withThreadRead`), reading it again when it cannot tell. */
  const changeList = (
    key: { readonly accountId: string; readonly workspaceId: string },
    change: (latest: FollowedThreadsState) => Changed,
  ) =>
    Effect.gen(function* () {
      const reload = yield* list.modify((latest) => {
        if (!isThreadsOf(latest, key.accountId, key.workspaceId)) {
          return [false, latest] as const;
        }
        const next = change(latest);
        return [next.reload, next.state] as const;
      });
      if (reload) {
        yield* list.reloadSoon(key.accountId, key.workspaceId);
      }
    });

  /** The thread was followed or unfollowed: the list follows (see `withThreadFollow`). */
  const followChanged = (key: ChannelKey, parentMessageId: string, following: boolean) =>
    changeList(key, (latest) =>
      withThreadFollow(latest, key.channelId, parentMessageId, following),
    );

  /** A notice a connection heard (see the top of this file). Must not wait. */
  const noticeHeard = ({ accountId, workspaceId, notice }: HeardNotice) => {
    if (notice !== "caught-up" && Predicate.isTagged(notice, "ThreadRead")) {
      return changeList({ accountId, workspaceId }, (latest) =>
        withThreadRead(latest, notice.channelId, notice.parentMessageId, notice.lastSeenSequence),
      );
    }
    if (notice !== "caught-up" && Predicate.isTagged(notice, "ThreadFollow")) {
      return followChanged(
        { accountId, workspaceId, channelId: notice.channelId },
        notice.parentMessageId,
        notice.following,
      );
    }
    return changesList(notice) ? list.reloadSoon(accountId, workspaceId) : Effect.void;
  };

  const setThreadFollow = (key: ChannelKey, parentMessageId: string, following: boolean) =>
    Effect.gen(function* () {
      const session = yield* list.sessionOf(key.accountId);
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
        if (answer !== undefined && session !== undefined) {
          yield* Effect.logWarning(`Following a thread failed: ${describeFailure(answer.failure)}`);
          yield* list.noteRefusal(answer.failure, session);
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
      const isLatest = yield* list.latestPick(accountId, workspaceId);
      const shown = yield* showChannelOnScreen(channels, key, isLatest);
      if (shown === "stale") {
        return;
      }
      if (shown === "not-shown") {
        yield* Effect.logWarning("A followed thread's channel could not be opened.");
        yield* messages.showNotice(followedThreadsNotices.threadNotOpened);
        return;
      }
      yield* messages.openThread(accountId, workspaceId, channelId, parentMessageId);
    });

  yield* list.start(noticeHeard);

  return FollowedThreads.of({
    view: Effect.map(list.current, viewOf),
    refresh: list.refresh,
    setUnreadsOnly: (accountId, workspaceId, unreadsOnly) =>
      list.restartWith(accountId, workspaceId, (current) => withUnreadsOnly(current, unreadsOnly)),
    loadMore: list.loadMore,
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
