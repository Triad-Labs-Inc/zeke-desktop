import type { FollowedThreadsViewEncoded } from "@zeke/shared";

/**
 * The IPC of Home's Threads view and of following a thread, apart from
 * `ipc.ts` (which spreads these names into `IpcChannel` and whose
 * `ZekeApi` extends {@link ThreadsZekeApi}), so that file stays small.
 */
export const ThreadsIpcChannel = {
  getFollowedThreads: "threads:get",
  refreshFollowedThreads: "threads:refresh",
  setThreadsUnreadsOnly: "threads:set-unreads-only",
  loadMoreFollowedThreads: "threads:load-more",
  setThreadFollow: "threads:set-follow",
  openFollowedThread: "threads:open",
  revealThreadParent: "threads:reveal-parent",
  /** Main to window: the selected workspace's followed threads changed. */
  followedThreadsChanged: "threads:changed",
} as const;

/** The channels the window invokes for followed threads, like `accountsChannels`. */
export const threadsChannels = [
  ThreadsIpcChannel.getFollowedThreads,
  ThreadsIpcChannel.refreshFollowedThreads,
  ThreadsIpcChannel.setThreadsUnreadsOnly,
  ThreadsIpcChannel.loadMoreFollowedThreads,
  ThreadsIpcChannel.setThreadFollow,
  ThreadsIpcChannel.openFollowedThread,
  ThreadsIpcChannel.revealThreadParent,
] as const;

export type ThreadsChannel = (typeof threadsChannels)[number];

/**
 * What `window.zeke` offers for followed threads. Each call that acts
 * names the workspace (and the channel and thread) it acts on, and does
 * nothing for one no longer on screen. The list calls answer the whole
 * `FollowedThreadsView`; problems arrive as its `error`, or, for
 * following and opening, as the messages view's notice.
 */
export interface ThreadsZekeApi {
  /** The selected workspace's followed threads, newest last reply first. */
  getFollowedThreads(): Promise<FollowedThreadsViewEncoded>;
  /** Reads the list again now (Try again). */
  refreshFollowedThreads(
    accountId: string,
    workspaceId: string,
  ): Promise<FollowedThreadsViewEncoded>;
  /** The Unreads switch: only threads with news, or all. */
  setThreadsUnreadsOnly(
    accountId: string,
    workspaceId: string,
    unreadsOnly: boolean,
  ): Promise<FollowedThreadsViewEncoded>;
  /** "Show older threads". */
  loadMoreFollowedThreads(
    accountId: string,
    workspaceId: string,
  ): Promise<FollowedThreadsViewEncoded>;
  /**
   * Follows or unfollows a thread; answers whether the server took it. The
   * open thread, the channel and the list follow at once.
   */
  setThreadFollow(
    accountId: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
    following: boolean,
  ): Promise<boolean>;
  /**
   * Shows the thread's channel (Chats' selection follows) and opens the
   * thread there, as from the channel, for the Threads view's pane.
   */
  openFollowedThread(
    accountId: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
  ): Promise<void>;
  /**
   * "View in #channel": asks the channel on screen to bring the thread's
   * parent into view, once, as a notification's click does
   * (`channel.reveal` in the messages view).
   */
  revealThreadParent(
    accountId: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
  ): Promise<void>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onFollowedThreadsChanged(listener: (view: FollowedThreadsViewEncoded) => void): () => void;
}
