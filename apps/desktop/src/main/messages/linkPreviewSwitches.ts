import type { AccountWorkspaces } from "@zeke/shared";

/**
 * The workspaces' "Show link previews" switches as `Messages` follows
 * them, as pure functions: which workspaces have it off, and which just
 * turned it back on.
 *
 * While a workspace's switch is off the server sends no preview, so a
 * message read or changed meanwhile holds none, in the state as in the
 * cache, and nothing stamps it again when the switch comes back on. So a
 * workspace whose switch turns back on has its cached runs dropped and
 * the channel on screen read again (`Messages`).
 */

/** One workspace reached through one account. */
export interface WorkspaceRef {
  readonly accountId: string;
  readonly workspaceId: string;
}

/** The workspaces whose switch is off, as `Workspaces` last said. */
export interface LinkPreviewSwitches {
  readonly off: ReadonlyArray<WorkspaceRef>;
}

const sameWorkspace = (left: WorkspaceRef, right: WorkspaceRef) =>
  left.accountId === right.accountId && left.workspaceId === right.workspaceId;

const listed = (accounts: ReadonlyArray<AccountWorkspaces>, ref: WorkspaceRef) =>
  accounts.some(
    (account) =>
      account.accountId === ref.accountId &&
      account.workspaces.some((workspace) => workspace.id === ref.workspaceId),
  );

/**
 * The switches after `accounts`, the workspaces `Workspaces` lists now,
 * from `previous` (`undefined` before the first look, which turns
 * nothing on): a workspace listed is off when it says `false`; one not
 * listed now (a list not loaded, the workspace left) keeps what was
 * known of it. `turnedOn` holds each workspace that was off and now says
 * `true` (one that says nothing, a server from before link previews,
 * turns nothing on), and `changed` whether any switch moved.
 */
export const followLinkPreviewSwitches = (
  previous: LinkPreviewSwitches | undefined,
  accounts: ReadonlyArray<AccountWorkspaces>,
): {
  readonly switches: LinkPreviewSwitches;
  readonly turnedOn: ReadonlyArray<WorkspaceRef>;
  readonly changed: boolean;
} => {
  const wasOff = previous?.off ?? [];
  const off: Array<WorkspaceRef> = [];
  const turnedOn: Array<WorkspaceRef> = [];
  for (const account of accounts) {
    for (const workspace of account.workspaces) {
      const ref = { accountId: account.accountId, workspaceId: workspace.id };
      if (workspace.linkPreviews === false) {
        off.push(ref);
      } else if (
        workspace.linkPreviews === true &&
        previous !== undefined &&
        wasOff.some((other) => sameWorkspace(other, ref))
      ) {
        turnedOn.push(ref);
      }
    }
  }
  for (const ref of wasOff) {
    if (!listed(accounts, ref)) {
      off.push(ref);
    }
  }
  const changed =
    previous !== undefined &&
    (off.length !== wasOff.length ||
      off.some((ref) => !wasOff.some((other) => sameWorkspace(other, ref))));
  return { switches: { off }, turnedOn, changed };
};
