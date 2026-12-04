/**
 * Syncing a person's own Slack direct messages and group DMs: the scopes
 * they need, the sync states, and the scope checks shared by the server,
 * the database layer and the desktop window. This file imports nothing, so
 * the window can import it without pulling in Effect.
 *
 * Each person opts in for themselves with their own connected Slack
 * account (`dms: true` on personal OAuth). Nobody else reconnects, and the
 * Zeke Sync bot never touches DMs.
 */

/**
 * The user scopes needed to discover and read a person's Slack direct
 * messages and group DMs (`users.conversations?types=im,mpim`,
 * `conversations.history`, `conversations.replies`, `conversations.members`,
 * `message.im`, `message.mpim`, `im_created`). All four are optional
 * (`user_optional` in `manifest.yaml`) and asked for only when a person
 * turns DM sync on (or reconnects after already granting them).
 */
export const slackDmReadScopes = ["im:read", "mpim:read", "im:history", "mpim:history"] as const;

/**
 * The user scopes needed to mark a person's Slack DMs read from Zeke
 * (`conversations.mark` on `im` and `mpim`). Optional (`user_optional` in
 * `manifest.yaml`), asked for beside {@link slackDmReadScopes} only when
 * `SLACK_READ_MARKS` is not `off`.
 */
export const slackDmWriteScopes = ["im:write", "mpim:write"] as const;

/**
 * Where a person's own DM sync stands (`slack_dm_syncs.state`):
 *
 * - `off`: not syncing DMs (never turned on, or stopped).
 * - `active`: opted in and syncing (discovering, copying history, or live).
 * - `revoked`: was active, then Slack disconnected their account or took
 *   back the DM permission (`revokedReason` says which).
 * - `removing`: stopped with "Also remove the copies from Zeke"; copies
 *   are being deleted in batches before returning to `off`.
 */
export const slackDmSyncStates = ["off", "active", "revoked", "removing"] as const;

export type SlackDmSyncState = (typeof slackDmSyncStates)[number];

/**
 * Why a person's DM sync stopped with `state: "revoked"`:
 *
 * - `account`: Slack ended their account's token (or it became unreadable).
 * - `permission`: Slack answered `missing_scope` to a DM call while their
 *   account stayed connected for channels.
 */
export const slackDmRevokedReasons = ["account", "permission"] as const;

export type SlackDmRevokedReason = (typeof slackDmRevokedReasons)[number];

/** Splits Slack's comma-separated OAuth scope list into a trimmed set. */
export const grantedScopeSet = (grantedScopes: string): ReadonlySet<string> =>
  new Set(grantedScopes.split(",").map((scope) => scope.trim()));

const hasAllScopes = (grantedScopes: string, required: ReadonlyArray<string>): boolean => {
  const granted = grantedScopeSet(grantedScopes);
  return required.every((scope) => granted.has(scope));
};

/**
 * Whether the scopes a person granted (Slack's comma-separated list, as
 * `slack_accounts.scopes` keeps it) allow syncing their Slack DMs: all
 * four of {@link slackDmReadScopes}.
 */
export const grantsDmSync = (grantedScopes: string) =>
  hasAllScopes(grantedScopes, slackDmReadScopes);

/**
 * Whether the scopes a person granted allow marking Slack DMs read from
 * Zeke (`conversations.mark` on `im` and `mpim`): both of
 * {@link slackDmWriteScopes}.
 */
export const grantsDmReadMarks = (grantedScopes: string) =>
  hasAllScopes(grantedScopes, slackDmWriteScopes);
