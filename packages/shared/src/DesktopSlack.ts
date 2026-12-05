import { Schema } from "effect";
import { AccountId } from "./DesktopAccounts.ts";
import {
  MatchSlackPersonRequest,
  SlackAutoSyncAction,
  SlackChannel,
  SlackConnectPurpose,
  slackConnectionFields,
  SlackLinkChoice,
  SlackLinkTarget,
  SlackMembersCounts,
  SlackPeopleShow,
  SlackPerson,
} from "./Slack.ts";
import { WorkspaceId } from "./Workspaces.ts";

/**
 * What the desktop window may know about the selected workspace's Slack
 * connection (Settings › Slack). The main process sends it over IPC; it
 * never carries a token, a Slack address or a finish code. Dates cross IPC
 * as ISO 8601 strings, the encoded form of `DateTimeUtcFromString`.
 */

/**
 * Where the connection's view stands for the workspace on screen:
 * `loading` until its first answer, `loaded`, or `unreachable` when the
 * last load failed (the last known connection stays).
 */
export const SlackStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type SlackStatus = typeof SlackStatus.Type;

/**
 * How far a connection the person started on this computer has got:
 *
 * - `idle`: none.
 * - `opening`: asking the server for Slack's address.
 * - `waiting`: the browser is open at Slack; the app waits for the link
 *   back, or for the code to be pasted.
 * - `finishing`: finishing with the code.
 */
export const SlackConnecting = Schema.Literals(["idle", "opening", "waiting", "finishing"]);

export type SlackConnecting = typeof SlackConnecting.Type;

/**
 * The Members or Apps tab as the main process holds it (one at a time:
 * only the tab on screen is held): the pages loaded so far for one
 * search, never an email or a Slack id.
 */
export const SlackPeopleView = Schema.Struct({
  /** The search these people answer; empty for everyone. */
  query: Schema.String,
  /** The tab they are of, and for Members the filter they answer. */
  show: SlackPeopleShow,
  /**
   * How many the Members tab's filter holds for each choice, or `null`
   * when no page said: the Apps tab, or a server before tabs, whose pages
   * hold every person as they come (the window then shows them as
   * Members, with no filter and no Apps tab).
   */
  counts: Schema.NullOr(SlackMembersCounts),
  /** `loading` until the search's first answer, `unreachable` when the last load failed. */
  status: SlackStatus,
  people: Schema.Array(SlackPerson),
  /** Whether the server has more people after these. */
  hasMore: Schema.Boolean,
  /** Whether the next page is loading. */
  loadingMore: Schema.Boolean,
  /** Whether a same-query reload of the current page is in flight. */
  refreshing: Schema.optionalKey(Schema.Boolean),
  /** Every member matched to someone, so the match picker offers the others. */
  matchedUserIds: Schema.Array(Schema.String),
  /** The people whose match is being saved. */
  matching: Schema.Array(Schema.String),
  /** The last load was refused for the person's role (a guest now): the list is not theirs to see. */
  refused: Schema.Boolean,
  /**
   * The matches that failed, each shown on its person's row with Try
   * again, which sends the same choice.
   */
  matchFailures: Schema.Array(
    Schema.Struct({
      personId: Schema.String,
      notice: Schema.String,
      choice: MatchSlackPersonRequest,
    }),
  ),
});

export type SlackPeopleView = typeof SlackPeopleView.Type;

/**
 * A link, an unlink, or an "Add Zeke Sync" (`bot`, on a link) the window
 * asked for, as Try again sends it again. Between the main process and
 * the window only.
 */
export const SlackLinkRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("link"), target: SlackLinkTarget }),
  Schema.Struct({ kind: Schema.Literal("unlink"), linkId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("bot"), linkId: Schema.String }),
]);

export type SlackLinkRequest = typeof SlackLinkRequest.Type;

/**
 * The Channels tab as the main process holds it: the pages loaded so far
 * for one search, never a Slack id.
 */
export const SlackChannelsView = Schema.Struct({
  /** The search these channels answer; empty for everyone. */
  query: Schema.String,
  /** `loading` until the search's first answer, `unreachable` when the last load failed. */
  status: SlackStatus,
  channels: Schema.Array(SlackChannel),
  /** Whether the server has more channels after these. */
  hasMore: Schema.Boolean,
  /** Whether the next page is loading. */
  loadingMore: Schema.Boolean,
  /** The Slack channels (by `id`) whose link is being made or turned off. */
  linking: Schema.Array(Schema.String),
  /**
   * The Slack channels (by `id`) whose link or unlink ended without the
   * server's row as it is now: their switch may be out of date, so it is
   * not offered until the tab's reload brings the row.
   */
  outdated: Schema.Array(Schema.String),
  /** The last load was refused for the person's role (a guest now): the list is not theirs to see. */
  refused: Schema.Boolean,
  /**
   * The links and unlinks that failed, each shown under its channel's row
   * (or above the list once the row is gone, with the name it had), with
   * Try again, which sends the same request, only when `canRetry`: the
   * server could not be reached.
   */
  linkFailures: Schema.Array(
    Schema.Struct({
      slackChannelId: Schema.String,
      channelName: Schema.String,
      notice: Schema.String,
      request: SlackLinkRequest,
      canRetry: Schema.Boolean,
    }),
  ),
});

export type SlackChannelsView = typeof SlackChannelsView.Type;

/**
 * What the main process answers the link dialog when it opens: the Zeke
 * channels the Slack channel may be linked to, read from the server, or
 * why they could not be read, with Try again only when `canRetry`.
 */
export const SlackLinkChoicesView = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("choices"), channels: Schema.Array(SlackLinkChoice) }),
  Schema.Struct({
    kind: Schema.Literal("failed"),
    notice: Schema.String,
    canRetry: Schema.Boolean,
  }),
]);

export type SlackLinkChoicesView = typeof SlackLinkChoicesView.Type;

/**
 * "Auto-sync new channels" as the main process holds it for an owner or
 * admin while the window shows Settings › Slack: the held channels and
 * those auto-sync linked (`GET …/slack/auto-sync`), and the decisions on
 * them. Never a Slack id: a channel's `id` is the Channels tab's.
 */
export const SlackAutoSyncView = Schema.Struct({
  /** `loading` until the first answer, `unreachable` when the last load failed. */
  status: SlackStatus,
  /** The channels waiting for an owner or admin: a Zeke channel has their name. */
  held: Schema.Array(SlackChannel),
  /** The channels auto-sync linked, newest first, each saying whether Undo may still work. */
  synced: Schema.Array(SlackChannel),
  /** How many held private channels the list leaves out: the person is not in them in Slack. */
  heldPrivateUnseen: Schema.Number,
  /** The last load was refused for the person's role. */
  refused: Schema.Boolean,
  /** The channels (by `id`) a decision is out for. */
  deciding: Schema.Array(Schema.String),
  /**
   * The channels (by `id`) whose decision ended without the list as it is
   * now: their actions are not offered until the reload brings it.
   */
  outdated: Schema.Array(Schema.String),
  /**
   * The decisions that failed, each shown where it was taken (the held
   * row, or the Channels tab's row for Undo), with Try again, which sends
   * the same action, only when `canRetry`: the server could not be reached.
   */
  failures: Schema.Array(
    Schema.Struct({
      slackChannelId: Schema.String,
      channelName: Schema.String,
      notice: Schema.String,
      action: SlackAutoSyncAction,
      canRetry: Schema.Boolean,
    }),
  ),
});

export type SlackAutoSyncView = typeof SlackAutoSyncView.Type;

/** The workspace on screen and its Slack connection. */
export const SlackWorkspaceView = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
  status: SlackStatus,
  /** `null` until the first answer. */
  connection: Schema.NullOr(Schema.Struct(slackConnectionFields)),
  connecting: SlackConnecting,
  /**
   * Whether Try again can finish: a finish could not reach the server, and
   * the main process holds its code. Only then does the window offer it.
   */
  canRetryFinish: Schema.Boolean,
  /** What the connection under way is for, while `connecting` is not `idle`. */
  connectingPurpose: SlackConnectPurpose,
  /**
   * Whether the workspace connection under way (`connecting !== "idle"` and
   * `connectingPurpose === "workspace"`) was started for incremental Slack
   * Connect shared-channel scopes (`sharedChannels: true`), so Settings ›
   * Slack shows its waiting prompt in the Shared channels row rather than
   * duplicating it under Zeke Sync.
   */
  connectingSharedChannels: Schema.optionalKey(Schema.Boolean),
  /** Whether a disconnect is out. */
  disconnecting: Schema.Boolean,
  /** Whether a disconnect of the person's own account is out. */
  disconnectingAccount: Schema.Boolean,
  /** Whether a Refresh from Slack is out. */
  refreshing: Schema.Boolean,
  /** Why the last Refresh from Slack failed, shown in the workspace's row with Try again. */
  refreshFailure: Schema.NullOr(Schema.String),
  /** Why the last disconnect of the person's own account failed, shown in its row with Try again. */
  disconnectAccountFailure: Schema.NullOr(Schema.String),
  /** Whether the last failed disconnect of the person's own account asked to remove DM copies. */
  disconnectAccountRemoveCopies: Schema.Boolean,
  /** The People tab, or `null` while the window does not show it. */
  people: Schema.NullOr(SlackPeopleView),
  /** The Channels tab, or `null` while the window does not show it. */
  channels: Schema.NullOr(SlackChannelsView),
  /** Auto-sync's list, or `null` while the window does not show it. */
  autoSync: Schema.NullOr(SlackAutoSyncView),
  /** Whether turning "New Slack channels" on or off is out. */
  switchingAutoSync: Schema.Boolean,
  /**
   * Why the last turn of "New Slack channels" failed, shown under its row,
   * with Try again (which asks for `on` again) only when `canRetry`.
   */
  autoSyncSwitchFailure: Schema.NullOr(
    Schema.Struct({ notice: Schema.String, on: Schema.Boolean, canRetry: Schema.Boolean }),
  ),
  /** Whether turning workspace "Let people bring their own direct messages" on or off is out. */
  switchingDmPolicy: Schema.Boolean,
  /** Why the last workspace DM policy switch failed, shown under its row. */
  dmPolicyFailure: Schema.NullOr(
    Schema.Struct({ notice: Schema.String, allow: Schema.Boolean, canRetry: Schema.Boolean }),
  ),
  /** Whether starting or stopping personal DM sync is out. */
  switchingDmSync: Schema.Boolean,
  /** Why the last personal DM sync start/stop failed, shown under the personal DM row. */
  dmSyncFailure: Schema.NullOr(
    Schema.Struct({
      notice: Schema.String,
      action: Schema.Literals(["start", "stop"]),
      removeCopies: Schema.optionalKey(Schema.Boolean),
      canRetry: Schema.Boolean,
    }),
  ),
  /** Whether turning workspace "Shared channels (Slack Connect)" on or off is out. */
  switchingSharedChannels: Schema.Boolean,
  /** Why the last workspace shared channels switch failed, shown under its row. */
  sharedChannelsFailure: Schema.NullOr(
    Schema.Struct({ notice: Schema.String, enabled: Schema.Boolean, canRetry: Schema.Boolean }),
  ),
});

export type SlackWorkspaceView = typeof SlackWorkspaceView.Type;

/** The Slack page's view: the selected workspace's, or `null` for none. */
export const SlackView = Schema.TaggedStruct("SlackView", {
  workspace: Schema.NullOr(SlackWorkspaceView),
  /** A sentence about the last action that went wrong, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type SlackView = typeof SlackView.Type;

export type SlackViewEncoded = typeof SlackView.Encoded;
