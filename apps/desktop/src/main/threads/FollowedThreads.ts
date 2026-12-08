import {
  ChannelNotFound,
  type FollowedThreadItem,
  type FollowedThreadsView,
  type LiveNotice,
  MessageNotFound,
  type ThreadFollowState,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Context, Duration, Effect, Layer, Predicate, Result, Semaphore } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { showChannelOnScreen } from "../channels/showChannel.ts";
import type { HeardNotice } from "../live/noticeFollowers.ts";
import { Messages } from "../messages/Messages.ts";
import { type ThreadFollowSnapshot, threadMarkKey } from "../messages/threadSeen.ts";
import { ServerApi } from "../ServerApi.ts";
import type { ThreadCallFailure } from "../serverApi/types.ts";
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
  withThreadFollowRestored,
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
 * - Following or unfollowing (`setThreadFollow`) flips the open thread and
 *   channel summary immediately (and removes the thread from this list on
 *   unfollow), then reconciles with the server's answer (saving to the cache
 *   and reloading the list on follow). A failure rolls back the optimistic
 *   change unless a newer toggle superseded it and shows one calm notice.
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

/** Whether a failed follow call says the thread, channel, or workspace is gone. */
const isGoneThreadFailure = (failure: ThreadCallFailure) =>
  failure instanceof MessageNotFound ||
  failure instanceof ChannelNotFound ||
  failure instanceof WorkspaceNotFound;

interface PendingFollow {
  generation: number;
  inFlight: number;
  readonly lock: Semaphore.Semaphore;
  liveConfirmed: boolean;
  lastConfirmed: ThreadFollowState | undefined;
  baseline:
    | {
        readonly snapshot: ThreadFollowSnapshot;
        readonly removed:
          | {
              readonly item: FollowedThreadItem;
              readonly hasUnread: boolean;
              readonly load: number;
              readonly unreadsOnly: boolean;
            }
          | undefined;
        readonly droppedFirstLoad: boolean;
        readonly needsReloadOnConfirm: boolean;
      }
    | undefined;
}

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
      const pending = pendingFollows.get(
        threadMarkKey(
          { accountId, workspaceId, channelId: notice.channelId },
          notice.parentMessageId,
        ),
      );
      if (pending !== undefined) {
        pending.liveConfirmed = true;
      }
      return followChanged(
        { accountId, workspaceId, channelId: notice.channelId },
        notice.parentMessageId,
        notice.following,
      );
    }
    return changesList(notice) ? list.reloadSoon(accountId, workspaceId) : Effect.void;
  };

  // Per-thread pending state and serialization lock: rapid Follow ↔ Unfollow
  // toggles apply optimistically immediately, send HTTP requests in order,
  // preserve the original confirmed baseline for rollback, and prune on settle.
  const pendingFollows = new Map<string, PendingFollow>();
  const followStartLock = yield* Semaphore.make(1);

  const setThreadFollow = (key: ChannelKey, parentMessageId: string, following: boolean) =>
    Effect.gen(function* () {
      const session = yield* list.sessionOf(key.accountId);
      if (session === undefined) {
        yield* messages.showNotice(followedThreadsNotices.followNotChanged);
        return false;
      }
      const genKey = threadMarkKey(key, parentMessageId);
      const { entry, generation } = yield* Effect.gen(function* () {
        let current = pendingFollows.get(genKey);
        if (current === undefined) {
          current = {
            generation: 0,
            inFlight: 0,
            lock: Semaphore.makeUnsafe(1),
            liveConfirmed: false,
            lastConfirmed: undefined,
            baseline: undefined,
          };
          pendingFollows.set(genKey, current);
        }
        current.generation += 1;
        current.inFlight += 1;
        const gen = current.generation;

        // Apply optimistically at once so the button and Threads list respond immediately.
        const snapshot = yield* messages.previewThreadFollow(key, parentMessageId, following);
        let removed:
          | {
              readonly item: FollowedThreadItem;
              readonly hasUnread: boolean;
              readonly load: number;
              readonly unreadsOnly: boolean;
            }
          | undefined;
        let droppedFirstLoad = false;
        let needsReloadOnConfirm = false;
        if (!following) {
          const [removedInfo, dropped, reloadOnConfirm] = yield* list.modify((latest) => {
            if (!isThreadsOf(latest, key.accountId, key.workspaceId)) {
              return [[undefined, false, false] as const, latest] as const;
            }
            const found = latest.items.find(
              (item) =>
                item.channelId === key.channelId && item.parentMessageId === parentMessageId,
            );
            const next = withThreadFollow(latest, key.channelId, parentMessageId, false);
            return [
              [
                found === undefined
                  ? undefined
                  : {
                      item: found,
                      hasUnread: latest.hasUnread,
                      load: next.state.load,
                      unreadsOnly: latest.query.unreadsOnly,
                    },
                latest.loadingFirst,
                next.reload,
              ] as const,
              next.state,
            ] as const;
          });
          removed = removedInfo;
          droppedFirstLoad = dropped;
          needsReloadOnConfirm = reloadOnConfirm;
        } else if (current.baseline?.removed !== undefined) {
          const saved = current.baseline.removed;
          yield* list.updateFor(key.accountId, key.workspaceId, (latest) =>
            latest.load === saved.load && latest.query.unreadsOnly === saved.unreadsOnly
              ? withThreadFollowRestored(latest, saved.item, saved.hasUnread)
              : latest,
          );
        }

        if (current.baseline === undefined || current.liveConfirmed) {
          current.baseline = { snapshot, removed, droppedFirstLoad, needsReloadOnConfirm };
          current.liveConfirmed = false;
          current.lastConfirmed = undefined;
        } else {
          current.baseline = {
            ...current.baseline,
            removed: current.baseline.removed ?? removed,
            droppedFirstLoad: current.baseline.droppedFirstLoad || droppedFirstLoad,
            needsReloadOnConfirm: current.baseline.needsReloadOnConfirm || needsReloadOnConfirm,
          };
        }
        return { entry: current, generation: gen };
      }).pipe(Semaphore.withPermit(followStartLock));

      const isLatest = () =>
        pendingFollows.get(genKey) === entry && entry.generation === generation;

      return yield* Effect.gen(function* () {
        // Superseded before its turn on the wire: skip sending an obsolete toggle.
        if (!isLatest()) {
          return true;
        }
        const answer = yield* server
          .setThreadFollow(
            session.token,
            key.workspaceId,
            key.channelId,
            parentMessageId,
            following,
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(`Following a thread failed: ${describeFailure(answer.failure)}`);
          yield* list.noteRefusal(answer.failure, session);
          if (isLatest()) {
            const baseline = entry.baseline;
            const gone = isGoneThreadFailure(answer.failure);
            if (!gone && entry.lastConfirmed !== undefined) {
              const confirmed = entry.lastConfirmed;
              yield* messages.threadFollowed(
                key,
                confirmed.parentMessageId,
                confirmed.following,
                confirmed.lastSeenSequence,
              );
              yield* followChanged(key, confirmed.parentMessageId, confirmed.following);
            } else if (!gone && !entry.liveConfirmed && baseline !== undefined) {
              yield* messages.restoreThreadFollow(key, parentMessageId, baseline.snapshot);
              if (baseline.removed !== undefined) {
                const { item, hasUnread, load, unreadsOnly } = baseline.removed;
                yield* list.updateFor(key.accountId, key.workspaceId, (latest) =>
                  latest.load === load && latest.query.unreadsOnly === unreadsOnly
                    ? withThreadFollowRestored(latest, item, hasUnread)
                    : latest,
                );
              }
              if (baseline.droppedFirstLoad) {
                yield* list.reloadSoon(key.accountId, key.workspaceId);
              }
            } else {
              yield* messages.clearPendingThreadFollow(key, parentMessageId);
              if (entry.liveConfirmed || baseline?.droppedFirstLoad) {
                yield* list.reloadSoon(key.accountId, key.workspaceId);
              }
            }
            yield* messages.showNotice(followedThreadsNotices.followNotChanged);
          }
          return false;
        }
        const stored: ThreadFollowState = answer.success;
        if (!isLatest()) {
          entry.lastConfirmed = stored;
          return true;
        }
        yield* messages.threadFollowed(
          key,
          stored.parentMessageId,
          stored.following,
          stored.lastSeenSequence,
        );
        yield* followChanged(key, stored.parentMessageId, stored.following);
        if (entry.baseline?.droppedFirstLoad || entry.baseline?.needsReloadOnConfirm) {
          yield* list.reloadSoon(key.accountId, key.workspaceId);
        }
        return true;
      }).pipe(
        Semaphore.withPermit(entry.lock),
        Effect.ensuring(
          Effect.sync(() => {
            entry.inFlight -= 1;
            if (entry.inFlight === 0 && pendingFollows.get(genKey) === entry) {
              pendingFollows.delete(genKey);
            }
          }),
        ),
      );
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
