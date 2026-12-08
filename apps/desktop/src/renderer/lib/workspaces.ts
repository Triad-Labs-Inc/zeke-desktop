import type { WorkspacesViewEncoded } from "@zeke/shared";

/** A workspace as the window's view lists it. */
export type ListedWorkspace = WorkspacesViewEncoded["accounts"][number]["workspaces"][number];

/** A workspace with the account it is reached through. */
export interface AccountWorkspace {
  readonly accountId: string;
  readonly workspace: ListedWorkspace;
}

/** Stable key for one workspace under its account: `${accountId}/${workspaceId}`. */
export const workspaceKey = (accountId: string, workspaceId: string): string =>
  `${accountId}/${workspaceId}`;

/** Stable key for an {@link AccountWorkspace}, or `null` for none. */
export const entryKey = (entry: AccountWorkspace): string =>
  workspaceKey(entry.accountId, entry.workspace.id);

/**
 * The active account id of `view`: `activeAccountId` when present, falling
 * back to `selected?.accountId ?? accounts[0]?.accountId ?? null`.
 */
export function activeAccountIdOf(view: WorkspacesViewEncoded | undefined): string | null {
  if (view === undefined) {
    return null;
  }
  if (view.activeAccountId !== undefined) {
    return view.activeAccountId;
  }
  return view.selected?.accountId ?? view.accounts[0]?.accountId ?? null;
}

/** The active account's list entry (at most one), in strict account-scoped mode. */
export function activeAccountLists(
  view: WorkspacesViewEncoded | undefined,
): ReadonlyArray<WorkspacesViewEncoded["accounts"][number]> {
  const activeId = activeAccountIdOf(view);
  if (activeId === null) {
    return [];
  }
  return (view?.accounts ?? []).filter((list) => list.accountId === activeId);
}

/** The active account's workspaces, in the view's order, as the rail shows them. */
export function allWorkspaces(view: WorkspacesViewEncoded | undefined): Array<AccountWorkspace> {
  return activeAccountLists(view).flatMap((list) =>
    list.workspaces.map((workspace) => ({ accountId: list.accountId, workspace })),
  );
}

/** The active account's workspace `place` names, if its list has it. */
export function findWorkspaceEntry(
  view: WorkspacesViewEncoded | undefined,
  place: { readonly accountId: string; readonly workspaceId: string },
): AccountWorkspace | undefined {
  const workspace = activeAccountLists(view)
    .find((list) => list.accountId === place.accountId)
    ?.workspaces.find((candidate) => candidate.id === place.workspaceId);
  return workspace === undefined ? undefined : { accountId: place.accountId, workspace };
}

/** The workspace on screen, if any. */
export function findSelectedEntry(
  view: WorkspacesViewEncoded | undefined,
): AccountWorkspace | undefined {
  const selected = view?.selected;
  return selected === null || selected === undefined
    ? undefined
    : findWorkspaceEntry(view, selected);
}

/**
 * The workspaces the main process sent for `accountId`. In strict
 * account-scoped mode it may send only the active account's, so another
 * account's list is often empty.
 */
export function workspacesOfAccount(
  view: WorkspacesViewEncoded | undefined,
  accountId: string,
): ReadonlyArray<ListedWorkspace> {
  return view?.accounts.find((list) => list.accountId === accountId)?.workspaces ?? [];
}
