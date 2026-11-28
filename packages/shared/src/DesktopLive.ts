import { Schema } from "effect";
import { LivePersonPresence } from "./Live.ts";

/**
 * What the desktop window may know about the live connection of the
 * selected workspace: whether it is up, who is online, and who is typing
 * in the channel on screen. The main process sends it over IPC; like the
 * other views, it never carries a session token, and it holds no message
 * text.
 */

/**
 * Where the selected workspace's live connection stands.
 *
 * - `connected`: the connection is open.
 * - `connecting`: it is not open, for less than a short grace (the first
 *   connection, or a reconnect that is quick). The window shows nothing.
 * - `reconnecting`: it has not been open for longer than that grace, and
 *   the app is still trying. The window shows a quiet "Reconnecting…". A
 *   connection the app stopped trying (the room closed it to make room for
 *   another of the person's) is `connecting`, with no note.
 */
export const LiveConnectionStatus = Schema.Literals(["connected", "connecting", "reconnecting"]);

export type LiveConnectionStatus = typeof LiveConnectionStatus.Type;

/**
 * Who is typing a reply in one thread of the channel on screen, other
 * than the person themselves. The id is only what the typist's app named,
 * so it may name no thread at all: show it only in the panel of the
 * thread open with that `parentMessageId`, never anywhere else.
 */
export const LiveThreadTypingView = Schema.Struct({
  parentMessageId: Schema.String,
  /** In the order they started typing. The window finds their names. */
  userIds: Schema.Array(Schema.String),
});

export type LiveThreadTypingView = typeof LiveThreadTypingView.Type;

/** Who is typing in the channel on screen, other than the person themselves. */
export const LiveTypingView = Schema.Struct({
  channelId: Schema.String,
  /**
   * Who is typing in the channel's own text box, in the order they
   * started. Never someone typing in a thread. The window finds their
   * names.
   */
  userIds: Schema.Array(Schema.String),
  /**
   * Who is typing in each thread of the channel, one entry per thread
   * with someone typing (see `LiveThreadTypingView`); never shown in the
   * channel's typing line.
   */
  threads: Schema.Array(LiveThreadTypingView),
});

export type LiveTypingView = typeof LiveTypingView.Type;

/** The live state of the selected workspace, reached through one account. */
export const WorkspaceLiveView = Schema.Struct({
  /** The workspace on screen, as the workspaces view names it. */
  accountId: Schema.String,
  workspaceId: Schema.String,
  connection: LiveConnectionStatus,
  /**
   * The people the room told about, with their presence; `null` while the
   * connection is not open, so the window shows no dot rather than a stale
   * one.
   */
  presence: Schema.NullOr(Schema.Array(LivePersonPresence)),
  /**
   * Whether someone missing from `presence` is offline. True while the
   * connection is open for someone who is not a guest: the room tells them
   * about everyone with a connection. A guest hears only about the people
   * who share a channel with them, so for a guest someone missing is not
   * known, and shows no dot; a guest's `presence` never holds `offline`
   * either, so a guest sees dots only for people who are connected.
   */
  othersOffline: Schema.Boolean,
  /** Who is typing in the channel on screen; `null` when no channel is. */
  typing: Schema.NullOr(LiveTypingView),
});

export type WorkspaceLiveView = typeof WorkspaceLiveView.Type;

/** Everything the window needs to show what is live. */
export const LiveView = Schema.TaggedStruct("LiveView", {
  /** `null` when no workspace is selected, or it has no live connection to make. */
  workspace: Schema.NullOr(WorkspaceLiveView),
});

export type LiveView = typeof LiveView.Type;
export type LiveViewEncoded = typeof LiveView.Encoded;
