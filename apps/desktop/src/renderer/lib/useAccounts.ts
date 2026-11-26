import type { AccountsViewEncoded } from "@zeke/shared";
import { useCallback, useEffect, useRef, useState } from "react";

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
 *
 * A pushed view is always the newest. An answer to a call was made when the
 * call finished in the main process, so it is shown only if no push arrived
 * while the call was running; otherwise a slow answer could paint an older
 * view over a newer push.
 */
export function useAccounts(): AccountsController {
  const [view, setView] = useState<AccountsViewEncoded>();
  const [failed, setFailed] = useState(false);
  const pushCount = useRef(0);

  useEffect(() => {
    let active = true;
    const stop = window.zeke.onAccountsChanged((next) => {
      pushCount.current += 1;
      setView(next);
      setFailed(false);
    });
    const pushesBefore = pushCount.current;
    window.zeke.getAccounts().then(
      (first) => {
        if (active && pushCount.current === pushesBefore) setView(first);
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
    const pushesBefore = pushCount.current;
    try {
      const next = await call();
      if (pushCount.current === pushesBefore) setView(next);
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
