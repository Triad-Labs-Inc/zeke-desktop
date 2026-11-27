import type { AccountsViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type AccountsController = MainProcessView<AccountsViewEncoded>;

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
