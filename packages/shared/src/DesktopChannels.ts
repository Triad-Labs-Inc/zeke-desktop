import { Schema } from "effect";
import { ChannelVisibility } from "./Channels.ts";
import { WorkspaceRole } from "./Workspaces.ts";

/**
 * What the desktop window may know about the channels of the selected
 * workspace. The main process sends it over IPC; like `MembersView`, it
 * never carries a session token.
 */

/**
 * Where a list stands: the person's channels, the public channels to
 * browse, or the people in a channel.
 *
 * - `loading`: it has not loaded yet.
 * - `loaded`: it is what the server last answered.
 * - `unreachable`: the last load failed, or the account is not confirmed
 *   with the server right now. The list is the one loaded before, if any.
 */
export const ChannelsStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type ChannelsStatus = typeof ChannelsStatus.Type;

/**
 * One channel, as the window shows it: the server's `Channel` without its
 * tag. With the person's workspace role, these are the inputs of the
 * channel functions in `workspacePermissions.ts`.
 */
export const ChannelView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  visibility: ChannelVisibility,
  isGeneral: Schema.Boolean,
  isInChannel: Schema.Boolean,
  isCreator: Schema.Boolean,
  memberCount: Schema.Int,
});

export type ChannelView = typeof ChannelView.Type;

/** A person in the open channel. `role` is their role in the workspace. */
export const ChannelPersonView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  /** Whether this is the person looking at the window, through this account. */
  isYou: Schema.Boolean,
});

export type ChannelPersonView = typeof ChannelPersonView.Type;

/** The people in one channel, loaded when the window asks for them. */
export const ChannelPeopleView = Schema.Struct({
  channelId: Schema.String,
  status: ChannelsStatus,
  /** By when they joined the channel. */
  people: Schema.Array(ChannelPersonView),
});

export type ChannelPeopleView = typeof ChannelPeopleView.Type;

/** The workspace's public channels, loaded when the window opens Browse. */
export const BrowseChannelsView = Schema.Struct({
  status: ChannelsStatus,
  /** By name, whether the person is in them or not. */
  channels: Schema.Array(ChannelView),
});

export type BrowseChannelsView = typeof BrowseChannelsView.Type;

/** The channels of the selected workspace. */
export const WorkspaceChannelsView = Schema.Struct({
  /** The selected workspace, reached through this account. */
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: ChannelsStatus,
  /** The channels the person is in, "general" first, then by name. */
  channels: Schema.Array(ChannelView),
  /**
   * The channel on screen: `viewedChannel`'s id while there is one, else
   * the one the person last chose in this workspace if they are still in
   * it, else "general", else the first, else `null`.
   */
  selectedChannelId: Schema.NullOr(Schema.String),
  /**
   * A public channel the person opened from Browse without joining it, or
   * `null`. While it is set, it is the channel on screen although it is
   * not in `channels`: the person reads it, and the window offers "Join"
   * in place of the text box. It is not remembered. It goes away when the
   * person selects a channel of their own, joins it (it is then in
   * `channels`), selects another workspace, or it is no longer there.
   */
  viewedChannel: Schema.NullOr(ChannelView),
  /** The people of the channel the window last asked about, or `null`. */
  people: Schema.NullOr(ChannelPeopleView),
  /** The public channels, once the window has opened Browse, or `null`. */
  browse: Schema.NullOr(BrowseChannelsView),
});

export type WorkspaceChannelsView = typeof WorkspaceChannelsView.Type;

/**
 * Everything the window needs to draw the channels of the selected
 * workspace. The main process sends a fresh one after every change.
 */
export const ChannelsView = Schema.TaggedStruct("ChannelsView", {
  /** `null` when no workspace is selected. */
  workspace: Schema.NullOr(WorkspaceChannelsView),
  /**
   * The last problem, as a plain sentence for people, or `null`. Like the
   * members' notice, it outlives what it is about: "You are no longer in
   * #…" stays after that channel leaves the list.
   */
  notice: Schema.NullOr(Schema.String),
});

export type ChannelsView = typeof ChannelsView.Type;
export type ChannelsViewEncoded = typeof ChannelsView.Encoded;
