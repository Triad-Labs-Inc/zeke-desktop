import { maxPastedCodeLength } from "@zeke/shared/desktopSignIn";
import { type FormEvent, useId, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** A problem, as one plain sentence. Screen readers announce it. */
export function Notice({ text }: { text: string | null }) {
  if (text === null) {
    return null;
  }
  return (
    <p role="alert" className="text-destructive">
      {text}
    </p>
  );
}

/**
 * Said when the app cannot keep sign-ins between runs: no keychain it can
 * trust (always on Linux), or an accounts file it could not read.
 */
export function NotRememberedNote({ accounts }: { accounts: AccountsController }) {
  if (accounts.view === undefined || accounts.view.remembersAccounts) {
    return null;
  }
  return (
    <p className="text-xs/[18px] text-muted-foreground">
      Zeke cannot keep your sign-ins safely on this computer, so you will need to sign in again each
      time you open Zeke.
    </p>
  );
}

/**
 * The main area when no account is signed in: one button that opens the
 * browser, and, while that sign-in waits, the way to finish it by hand.
 */
export function SignInPanel({ accounts }: { accounts: AccountsController }) {
  const { view } = accounts;
  const waiting = view !== undefined && view.signIn !== "idle";

  return (
    <section
      aria-labelledby="sign-in-title"
      className="flex w-full max-w-sm flex-col gap-3 text-left"
    >
      <h2 id="sign-in-title" className="font-display text-base/5 font-bold">
        Sign in to Zeke
      </h2>
      {waiting ? (
        <PendingSignIn accounts={accounts} />
      ) : (
        <>
          <p className="text-muted-foreground">
            {view?.server === "none"
              ? "This copy of Zeke has no server to sign in to yet."
              : "Zeke opens your browser so you can sign in with Google."}
          </p>
          <Notice text={accounts.notice} />
          <div>
            <Button
              disabled={view === undefined || view.server === "none"}
              onClick={() => accounts.act(() => window.zeke.startSignIn())}
            >
              Sign in with Google
            </Button>
          </div>
        </>
      )}
      <NotRememberedNote accounts={accounts} />
    </section>
  );
}

/**
 * A sign-in waiting for the browser: it says so, takes the code the
 * sign-in page shows when the app did not open by itself, and can be
 * cancelled.
 */
export function PendingSignIn({ accounts }: { accounts: AccountsController }) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const helpId = useId();
  const finishing = accounts.view?.signIn === "finishing";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void accounts.act(() => window.zeke.pasteSignInCode(code));
  };

  return (
    <div className="flex flex-col gap-3">
      <p role="status">
        {finishing
          ? "Finishing sign-in…"
          : "Your browser is open. Choose your Google account there, and Zeke opens again by itself."}
      </p>
      <Notice text={accounts.notice} />
      <form onSubmit={submit} className="flex flex-col gap-1.5">
        <Label htmlFor={codeId}>Paste code</Label>
        <p id={helpId} className="text-xs/[18px] text-muted-foreground">
          If Zeke did not open, copy the code your browser shows and paste it here.
        </p>
        <div className="flex gap-2">
          <Input
            id={codeId}
            aria-describedby={helpId}
            value={code}
            onValueChange={(value) => setCode(value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxPastedCodeLength}
          />
          <Button type="submit" variant="outline" disabled={finishing || code.trim() === ""}>
            Continue
          </Button>
        </div>
      </form>
      <div>
        {/* Once the code is with the server, cancelling would only wait for it. */}
        <Button
          variant="ghost"
          disabled={finishing}
          onClick={() => accounts.act(() => window.zeke.cancelSignIn())}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
