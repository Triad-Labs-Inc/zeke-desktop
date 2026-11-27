import { Schema } from "effect";
import { GrantableRole } from "./WorkspaceMembers.ts";

/**
 * What the desktop window may know about the invite the person is joining
 * with. The main process holds at most one such invite, in memory only; its
 * code never crosses IPC.
 *
 * - `checking`: the main process is asking the server what the invite is for.
 * - `not-valid`: the server does not know the code, or it expired, was
 *   revoked or was used up. The server never says which.
 * - `unreachable`: the server could not be asked. `retryInvite` asks again.
 * - `no-server`: this copy of the app talks to no server, so the invite
 *   cannot be checked or used. The view's `notice` says why; trying again
 *   cannot help.
 * - `sign-in-first`: the invite is valid, but no account on this computer is
 *   signed in. It waits until one is, so the person can join without the
 *   link again.
 * - `ready`: the invite is valid; the window offers each `signed-in` account
 *   from `AccountsView` to join with.
 * - `joining`: the main process is joining with the chosen account.
 * - `joined`: done. The workspace is in the rail and selected.
 */
export const JoinStatus = Schema.Literals([
  "checking",
  "not-valid",
  "unreachable",
  "no-server",
  "sign-in-first",
  "ready",
  "joining",
  "joined",
]);

export type JoinStatus = typeof JoinStatus.Type;

/** The pending invite, as the window shows it. */
export const PendingInviteView = Schema.Struct({
  status: JoinStatus,
  /** The workspace's name, once the server has said; `null` before. */
  workspaceName: Schema.NullOr(Schema.String),
  /** The role the invite gives, once the server has said; `null` before. */
  role: Schema.NullOr(GrantableRole),
  /**
   * With `joined`: `true` when the person was in the workspace already, so
   * the window says "You are already in …" in place of "You joined …".
   */
  alreadyMember: Schema.Boolean,
});

export type PendingInviteView = typeof PendingInviteView.Type;

/** Everything the window needs to draw joining with an invite. */
export const JoinView = Schema.TaggedStruct("JoinView", {
  /** `null` when there is no invite: none arrived, or it was dismissed. */
  invite: Schema.NullOr(PendingInviteView),
  /** The last problem, as a plain sentence for people, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type JoinView = typeof JoinView.Type;
export type JoinViewEncoded = typeof JoinView.Encoded;
