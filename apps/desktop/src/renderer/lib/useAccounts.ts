import type { AccountsViewEncoded } from "@zeke/shared";
import { useCallback } from "react";
import { useMainProcessView } from "./useMainProcessView.ts";

export interface AccountsController {
  /** The main process's latest view; `undefined` until it first answers. */
  readonly view: AccountsViewEncoded | undefined;
  /** A problem reaching the main process, or the view's own notice. */
  readonly notice: string | null;
  /**
   * Runs one `window.zeke` account call and shows the view it answers
   * with. Returns the promise, so a Button stays pending until it settles.
   */
  readonly act: (call: () => Promise<AccountsViewEncoded>) => Promise<void>;
}

const getAccounts = () => window.zeke.getAccounts();
const onAccountsChanged = (listener: (view: AccountsViewEncoded) => void) =>
  window.zeke.onAccountsChanged(listener);

/**
 * The accounts and sign-in state from the main process (see
 * `useMainProcessView`). The window never sees a token.
 */
export function useAccounts(): AccountsController {
  const { view, notice, act } = useMainProcessView("accounts", getAccounts, onAccountsChanged);
  const actOnAccounts = useCallback(
    async (call: () => Promise<AccountsViewEncoded>) => {
      await act(call);
    },
    [act],
  );
  return { view, notice, act: actOnAccounts };
}

/** Whether any account can be used now: it has a sign-in the app holds. */
export function hasUsableAccount(view: AccountsViewEncoded | undefined) {
  return view?.accounts.some((account) => account.status !== "signed-out") ?? false;
}
