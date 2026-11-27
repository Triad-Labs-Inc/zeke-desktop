import type { AccountsViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type AccountsController = MainProcessView<AccountsViewEncoded>;
export type Account = AccountsViewEncoded["accounts"][number];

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

/** Whether any account can be used now: it has a sign-in the app holds. */
export function hasUsableAccount(view: AccountsViewEncoded | undefined) {
  return view?.accounts.some((account) => account.status !== "signed-out") ?? false;
}

/** The accounts that can create a workspace now: the server confirmed them. */
export function signedInAccounts(view: AccountsViewEncoded | undefined): Array<Account> {
  return (view?.accounts ?? []).filter((account) => account.status === "signed-in");
}
