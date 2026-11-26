import type { AccountsViewEncoded } from "@zeke/shared";
import { useCallback, useEffect, useState } from "react";

/** Shown when the main process does not answer at all. */
const noAnswer = "Zeke could not do that. Try again.";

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

/**
 * The accounts and sign-in state from the main process. It asks once, then
 * follows the views the main process pushes, so a sign-in that finishes in
 * the browser shows up without polling. The window never sees a token.
 */
export function useAccounts(): AccountsController {
  const [view, setView] = useState<AccountsViewEncoded>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const stop = window.zeke.onAccountsChanged((next) => {
      setView(next);
      setFailed(false);
    });
    window.zeke.getAccounts().then(
      (first) => {
        if (active) setView(first);
      },
      (error: unknown) => {
        console.error("Could not get the accounts", error);
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      stop();
    };
  }, []);

  const act = useCallback(async (call: () => Promise<AccountsViewEncoded>) => {
    try {
      setView(await call());
      setFailed(false);
    } catch (error) {
      console.error("An account action failed", error);
      setFailed(true);
    }
  }, []);

  return { view, notice: failed ? noAnswer : (view?.notice ?? null), act };
}

/** Whether any account can be used now: it has a sign-in the app holds. */
export function hasUsableAccount(view: AccountsViewEncoded | undefined) {
  return view?.accounts.some((account) => account.status !== "signed-out") ?? false;
}
