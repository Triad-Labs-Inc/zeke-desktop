import { Schema } from "effect";
import { channelPath } from "./Channels.ts";
import { RetentionChoice, workspacePath } from "./Workspaces.ts";

/**
 * The routes of "Keep messages" (`messageRetention.ts` says the rules),
 * all for a workspace's owners and admins: anyone else of the workspace
 * gets 403 `WorkspaceActionNotAllowed`, anyone not in it the one 404
 * `WorkspaceNotFound`, and a channel they cannot see the one 404
 * `ChannelNotFound`.
 *
 * - `PUT workspaceMessageRetentionPath` with
 *   {@link SetWorkspaceMessageRetentionRequest}: the workspace's choice,
 *   answered with its `Workspace`. A change tells everyone in the
 *   workspace `MembersChanged`, so their apps load the workspaces again.
 * - `PUT channelMessageRetentionPath` with
 *   {@link SetChannelMessageRetentionRequest}: a channel's own choice, or
 *   `null` to follow the workspace again, answered with its `Channel`. A
 *   conversation has no choice of its own: 403
 *   `WorkspaceActionNotAllowed` for someone in it. A change tells the
 *   channel's people `ChannelsChanged`.
 * - `GET workspaceMessageRetentionEstimatePath` and
 *   `GET channelMessageRetentionEstimatePath`, with `?keep=<choice>`:
 *   {@link MessageRetentionEstimate}, what that choice would delete now
 *   (for the workspace, in its conversations and the channels that follow
 *   it), for the confirmation of a shorter choice. A missing or unknown
 *   `keep` is 400 `InvalidWorkspaceRequest`.
 *
 * Nothing is deleted when a choice changes: the server's hourly sweep
 * deletes what is older than each channel's cutoff, so a shorter choice
 * takes effect within about an hour.
 */
export const workspaceMessageRetentionPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/message-retention`;

/** What a choice would delete in the workspace now: see the top. */
export const workspaceMessageRetentionEstimatePath = (workspaceId: string, keep: string) =>
  `${workspaceMessageRetentionPath(workspaceId)}/estimate?keep=${encodeURIComponent(keep)}`;

/** A channel's own choice: see the top. */
export const channelMessageRetentionPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/message-retention`;

/** What a choice would delete in the channel now: see the top. */
export const channelMessageRetentionEstimatePath = (
  workspaceId: string,
  channelId: string,
  keep: string,
) =>
  `${channelMessageRetentionPath(workspaceId, channelId)}/estimate?keep=${encodeURIComponent(keep)}`;

/** The JSON body of `PUT workspaceMessageRetentionPath`. */
export const SetWorkspaceMessageRetentionRequest = Schema.Struct({ keep: RetentionChoice });

export type SetWorkspaceMessageRetentionRequest = typeof SetWorkspaceMessageRetentionRequest.Type;

/** The JSON body of `PUT channelMessageRetentionPath`: `null` follows the workspace. */
export const SetChannelMessageRetentionRequest = Schema.Struct({
  keep: Schema.NullOr(RetentionChoice),
});

export type SetChannelMessageRetentionRequest = typeof SetChannelMessageRetentionRequest.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * What a choice would delete now: `messages` shown and older than its
 * cutoff, their `files` not being removed already and those files'
 * `bytes`. Counted up to `retentionEstimateCap` messages; past it,
 * `capped` says the real numbers are larger ("at least"). `forever`
 * deletes nothing.
 */
export const MessageRetentionEstimate = Schema.TaggedStruct("MessageRetentionEstimate", {
  messages: Count,
  files: Count,
  bytes: Count,
  capped: Schema.Boolean,
});

export type MessageRetentionEstimate = typeof MessageRetentionEstimate.Type;
