import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";

/** A workspace as the window's view lists it. */
export type ListedWorkspace = WorkspacesViewEncoded["accounts"][number]["workspaces"][number];
export type Account = AccountsViewEncoded["accounts"][number];

/** A workspace with the account it is reached through. */
export interface AccountWorkspace {
  readonly accountId: string;
  readonly workspace: ListedWorkspace;
}

/**
 * The letter on a workspace's square: its name's first character,
 * upper-cased. Taken by code point, so an accented letter or an emoji is
 * not cut in half.
 */
export function initialOf(name: string) {
  const [first = "?"] = name;
  return first.toLocaleUpperCase();
}

/** Every account's workspaces together, in the view's order, as the rail shows them. */
export function allWorkspaces(view: WorkspacesViewEncoded | undefined): Array<AccountWorkspace> {
  return (view?.accounts ?? []).flatMap((list) =>
    list.workspaces.map((workspace) => ({ accountId: list.accountId, workspace })),
  );
}

/** The workspace on screen, if any. */
export function findSelectedEntry(
  view: WorkspacesViewEncoded | undefined,
): AccountWorkspace | undefined {
  const selected = view?.selected;
  if (selected === null || selected === undefined) {
    return undefined;
  }
  return allWorkspaces(view).find(
    (entry) =>
      entry.accountId === selected.accountId && entry.workspace.id === selected.workspaceId,
  );
}

/** The accounts that can create a workspace now: the server confirmed them. */
export function signedInAccounts(view: AccountsViewEncoded | undefined): Array<Account> {
  return (view?.accounts ?? []).filter((account) => account.status === "signed-in");
}
