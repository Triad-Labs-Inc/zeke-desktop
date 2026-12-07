import { Schema } from "effect";
import { FollowedThreadItem } from "./Threads.ts";

/**
 * Where loading the selected workspace's followed threads stands: not
 * asked yet, the first page out, a page shown, or the first page failed
 * (`error` then says why, plainly).
 */
export const FollowedThreadsStatus = Schema.Literals(["idle", "loading", "loaded", "error"]);

export type FollowedThreadsStatus = typeof FollowedThreadsStatus.Type;

/**
 * The selected workspace's followed threads, as the window's Threads view
 * shows them (`FollowedThreads` in the main process keeps them, and keeps
 * them live): the pages loaded so far, newest last reply first, whether
 * older ones follow, and whether any thread the person follows there has
 * news (`hasUnread`, whatever the filter), for the Threads switch's dot.
 */
export const FollowedThreadsWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  items: Schema.Array(FollowedThreadItem),
  hasMore: Schema.Boolean,
  hasUnread: Schema.Boolean,
  /** Whether only threads with news are listed (the Unreads switch). */
  unreadsOnly: Schema.Boolean,
  status: FollowedThreadsStatus,
  /** Whether a background first-page reload is out over the shown list. */
  reloading: Schema.optionalKey(Schema.Boolean),
  /** Whether "Show older threads" is out. */
  loadingMore: Schema.Boolean,
  /** Why the last load failed, as a plain sentence, or `null`. */
  error: Schema.NullOr(Schema.String),
});

export type FollowedThreadsWorkspaceView = typeof FollowedThreadsWorkspaceView.Type;

/** What the window gets of the followed threads: the selected workspace's, or `null` with none. */
export const FollowedThreadsView = Schema.TaggedStruct("FollowedThreadsView", {
  workspace: Schema.NullOr(FollowedThreadsWorkspaceView),
});

export type FollowedThreadsView = typeof FollowedThreadsView.Type;
export type FollowedThreadsViewEncoded = typeof FollowedThreadsView.Encoded;
