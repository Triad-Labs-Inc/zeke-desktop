import { Schema } from "effect";
import { AccountId } from "./DesktopAccounts.ts";
import { slackConnectionFields } from "./Slack.ts";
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
  /** Whether a disconnect is out. */
  disconnecting: Schema.Boolean,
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
