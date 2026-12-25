import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import { activeAccountIdOf } from "./workspaces.ts";

export type AccountsController = MainProcessView<AccountsViewEncoded>;
export type Account = AccountsViewEncoded["accounts"][number];

/** How an account's sign-in status reads across Settings and the account menu. */
export const accountStatusLabel: Record<Account["status"], string> = {
  "signed-in": "Signed in",
  checking: "Checking…",
  unreachable: "Server not reachable",
  "signed-out": "Signed out",
};

const getAccounts = () => window.zeke.getAccounts();
const onAccountsChanged = (listener: (view: AccountsViewEncoded) => void) =>
  window.zeke.onAccountsChanged(listener);

/**
 * The accounts and sign-in state from the main process (see
 * `useMainProcessView`). The window never sees a token.
 */
export function useAccounts(): AccountsController {
  return useMainProcessView("accounts", getAccounts, onAccountsChanged);
}

/** The accounts that hold a sign-in (even while confirming or unreachable). */
export function usableAccounts(view: AccountsViewEncoded | undefined): Array<Account> {
  return (view?.accounts ?? []).filter((account) => account.status !== "signed-out");
}

/** The account's name, or an empty one while the view does not have it. */
export const accountNameOf = (view: AccountsViewEncoded | undefined, accountId?: string) =>
  view?.accounts.find((account) => account.id === accountId)?.name ?? "";

/** Whether any account can be used now: it has a sign-in the app holds. */
export function hasUsableAccount(view: AccountsViewEncoded | undefined) {
  return usableAccounts(view).length > 0;
}

/** The accounts that can create a workspace now: the server confirmed them. */
export function signedInAccounts(view: AccountsViewEncoded | undefined): Array<Account> {
  return (view?.accounts ?? []).filter((account) => account.status === "signed-in");
}

/**
 * The account the rail's menu and account-scoped notices are about: the
 * active account, else the first usable account, else the first listed.
 */
export function shownAccountOf(
  accountsView: AccountsViewEncoded | undefined,
  workspacesView: WorkspacesViewEncoded | undefined,
): Account | undefined {
  const list = accountsView?.accounts ?? [];
  const activeId = activeAccountIdOf(workspacesView);
  return (
    list.find((account) => account.id === activeId) ?? usableAccounts(accountsView)[0] ?? list[0]
  );
}
