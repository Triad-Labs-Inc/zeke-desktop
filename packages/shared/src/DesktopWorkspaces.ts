import { Schema } from "effect";
import { RetentionChoice, WorkspaceIconVersion, WorkspaceRole } from "./Workspaces.ts";

/**
 * What the desktop window may know about the workspaces of the accounts
 * signed in on this computer. The main process sends it over IPC; like
 * `AccountsView`, it never carries a session token.
 *
 * - `loading`: the account's list has not loaded yet this run.
 * - `loaded`: the list below is what the server last answered.
 * - `unreachable`: the last load failed. The list below is the one loaded
 *   before, if any; it is not "no workspaces".
 * - `unconfirmed`: the server has not confirmed the account right now (it
 *   is being checked again, or the check failed), so nothing is loaded or
 *   created with its token. The list below is the one loaded before, if
 *   any.
 */
export const WorkspaceListStatus = Schema.Literals([
  "loading",
  "loaded",
  "unreachable",
  "unconfirmed",
]);

export type WorkspaceListStatus = typeof WorkspaceListStatus.Type;

/**
 * One workspace, as the window shows it. `role` is the person's own role.
 * `linkPreviews` is its "Show link previews" switch (`Workspace.linkPreviews`):
 * `false` when an owner or admin turned it off; missing means on (a server
 * from before link previews, which sends none anyway).
 * `messageRetention` is how long it keeps messages ("Keep messages",
 * `Workspace.messageRetention`), which its conversations and the channels
 * without a choice of their own follow; missing means forever (a server
 * from before it, which deletes nothing).
 * `publicDocLinksEnabled` is whether its docs may have public links
 * (`Workspace.publicDocLinksEnabled`): `false` when an owner or admin
 * turned them off; missing means allowed (a server from before the
 * switch, or a list from this computer's cache, which does not keep it).
 * `iconVersion` is its picture's version (`Workspace.iconVersion`);
 * missing means no picture, and the window shows the name's initial.
 */
export const WorkspaceView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: WorkspaceRole,
  linkPreviews: Schema.optionalKey(Schema.Boolean),
  messageRetention: Schema.optionalKey(RetentionChoice),
  publicDocLinksEnabled: Schema.optionalKey(Schema.Boolean),
  iconVersion: Schema.optionalKey(WorkspaceIconVersion),
});

export type WorkspaceView = typeof WorkspaceView.Type;

/** One signed-in account's workspaces, oldest first. */
export const AccountWorkspaces = Schema.Struct({
  accountId: Schema.String,
  status: WorkspaceListStatus,
  workspaces: Schema.Array(WorkspaceView),
});

export type AccountWorkspaces = typeof AccountWorkspaces.Type;

/**
 * The workspace on screen. A pair, because one workspace can later be
 * reachable from two accounts on the same computer.
 */
export const WorkspaceSelection = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
});

export type WorkspaceSelection = typeof WorkspaceSelection.Type;

/**
 * Everything the window needs to draw workspaces. The main process sends a
 * fresh one after every change.
 *
 * In strict account-scoped mode, at most one account is active at a time
 * (`activeAccountId`), and `accounts` holds only that active account's
 * workspaces (at most one entry, or empty when no usable account is signed in).
 */
export const WorkspacesView = Schema.TaggedStruct("WorkspacesView", {
  /**
   * The active non-signed-out account id, or `null` when none is signed in.
   * Optional on the wire for backwards compatibility with fixtures that omit it.
   */
  activeAccountId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The active account's workspaces (at most one entry), or empty when none is active. */
  accounts: Schema.Array(AccountWorkspaces),
  /** `null` while the active account's remembered workspace is still loading, or when it has none. */
  selected: Schema.NullOr(WorkspaceSelection),
  /** The last problem, as a plain sentence for people, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type WorkspacesView = typeof WorkspacesView.Type;
export type WorkspacesViewEncoded = typeof WorkspacesView.Encoded;
