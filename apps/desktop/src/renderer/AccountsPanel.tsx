import { useCallback, useEffect, useState } from "react";
import type { AccountInfo } from "../ipc.ts";

/**
 * FIRST-DAYS CHECKS 9 and 10. Signed-in accounts, with "Who am I" per
 * account: each answer comes from the server using only that account's
 * session, which shows that several accounts work at once. The window gets
 * emails and names from the main process, never tokens.
 */

const buttonClass =
  "h-8 rounded-md border border-neutral-300 bg-white px-3 text-sm hover:bg-neutral-100 disabled:opacity-50";

function AccountRow({ account, onSignedOut }: { account: AccountInfo; onSignedOut: () => void }) {
  const [answer, setAnswer] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function whoAmI() {
    setBusy(true);
    const result = await window.zeke.whoAmI(account.userId);
    setBusy(false);
    if (!result.ok) {
      setAnswer(result.reason);
    } else if (result.value.signedIn) {
      setAnswer(
        `Server says: ${result.value.user.email} (session until ${result.value.expiresAt})`,
      );
    } else {
      setAnswer("Server says: this session has ended.");
    }
  }

  async function signOut() {
    setBusy(true);
    const result = await window.zeke.signOut(account.userId);
    setBusy(false);
    if (result.ok) {
      onSignedOut();
    } else {
      setAnswer(result.reason);
    }
  }

  return (
    <li className="flex flex-col gap-2 border-t border-neutral-200 py-3 first:border-t-0">
      <div className="flex items-center justify-between gap-2">
        <span>
          <span className="font-medium">{account.email}</span>{" "}
          <span className="text-neutral-500">{account.name}</span>
        </span>
        <span className="flex gap-2">
          <button
            type="button"
            className={buttonClass}
            disabled={busy}
            onClick={() => void whoAmI()}
          >
            Who am I
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={busy}
            onClick={() => void signOut()}
          >
            Sign out
          </button>
        </span>
      </div>
      {answer === undefined ? null : <p className="font-mono text-xs text-neutral-700">{answer}</p>}
    </li>
  );
}

export function AccountsPanel() {
  const [accounts, setAccounts] = useState<ReadonlyArray<AccountInfo>>([]);
  const [message, setMessage] = useState<string>();
  const [code, setCode] = useState("");

  const refresh = useCallback(() => {
    void window.zeke.listAccounts().then((result) => {
      if (result.ok) {
        setAccounts(result.value);
      } else {
        setMessage(result.reason);
      }
    });
  }, []);

  useEffect(() => {
    refresh();
    // The main process says when a sign-in from the browser has finished.
    return window.zeke.onAccountsChanged(() => {
      setMessage(undefined);
      refresh();
    });
  }, [refresh]);

  async function signIn() {
    const result = await window.zeke.signIn();
    setMessage(result.ok ? "Finish signing in in your browser." : result.reason);
  }

  async function pasteCode() {
    const result = await window.zeke.pasteSignInCode(code);
    if (result.ok) {
      setCode("");
      setMessage(`Signed in as ${result.value.email}.`);
    } else {
      setMessage(result.reason);
    }
  }

  return (
    <section className="w-[36rem] rounded-lg border border-neutral-200 bg-white p-4 text-sm">
      <h2 className="mb-2 font-medium">Accounts</h2>
      {accounts.length === 0 ? (
        <p className="text-neutral-500">No account signed in.</p>
      ) : (
        <ul>
          {accounts.map((account) => (
            <AccountRow key={account.userId} account={account} onSignedOut={refresh} />
          ))}
        </ul>
      )}
      <div className="mt-3 flex gap-2">
        <button type="button" className={buttonClass} onClick={() => void signIn()}>
          {accounts.length === 0 ? "Sign in" : "Add account"}
        </button>
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-neutral-600">
          The app did not open after sign-in?
        </summary>
        <div className="mt-2 flex gap-2">
          <input
            className="h-8 flex-1 rounded-md border border-neutral-300 px-2 font-mono text-xs"
            placeholder="Code from the sign-in page"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <button
            type="button"
            className={buttonClass}
            disabled={code === ""}
            onClick={() => void pasteCode()}
          >
            Paste code
          </button>
        </div>
      </details>
      {message === undefined ? null : <p className="mt-3 text-neutral-700">{message}</p>}
    </section>
  );
}
