import { maxPastedCodeLength } from "@zeke/shared/desktopSignIn";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import { Notice } from "./notice.tsx";
import {
  GoogleMark,
  OnboardingCard,
  OnboardingDivider,
  OnboardingTitle,
  WorkingSpinner,
} from "./onboarding-layout.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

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
 * The ink "Continue with Google" button, full width, which opens the
 * browser for a sign-in. `label` names what it continues to.
 */
export function ContinueWithGoogle({
  accounts,
  label = "Continue with Google",
}: {
  accounts: AccountsController;
  label?: string;
}) {
  const { view } = accounts;
  return (
    <Button
      className="h-10 w-full gap-2.5 rounded-md text-[14px]/5"
      disabled={view === undefined || view.server === "none"}
      onClick={() => accounts.act(() => window.zeke.startSignIn())}
    >
      <GoogleMark />
      {label}
    </Button>
  );
}

/**
 * The onboarding card when no account is signed in: Continue with Google,
 * and the way to an invite. While that sign-in waits for the browser, the
 * canvas switches to `PendingSignInCard` (`signing-in`).
 */
export function SignInPanel({
  accounts,
  onJoinTeam,
}: {
  accounts: AccountsController;
  /** Opens "Join with a code". */
  onJoinTeam: () => void;
}) {
  const { view } = accounts;
  const titleId = useId();

  return (
    <OnboardingCard labelledBy={titleId}>
      <div className="flex flex-col items-center gap-4 text-center">
        <ZekeMark className="size-12" />
        <div className="flex flex-col gap-1.5">
          <OnboardingTitle id={titleId}>Sign in to Zeke</OnboardingTitle>
          <p className="text-muted-foreground">
            {view?.server === "none"
              ? "This copy of Zeke has no server to sign in to."
              : "Team chat for humans and agents."}
          </p>
        </div>
      </div>
      <Notice text={accounts.notice} />
      <div className="flex flex-col gap-2">
        <ContinueWithGoogle accounts={accounts} />
        <p className="text-center text-xs/[18px] text-muted-foreground">
          Opens your browser to choose your Google account.
        </p>
      </div>
      <OnboardingDivider />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted-foreground">Have an invite link or code?</span>
        <Button variant="outline" onClick={onJoinTeam}>
          Join team
        </Button>
      </div>
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

/**
 * The onboarding card while a sign-in waits for the browser (from sign-in,
 * "Switch account", or an invite), with its accessible landmark and
 * not-remembered note.
 */
export function PendingSignInCard({
  accounts,
  context,
}: {
  accounts: AccountsController;
  context?: ReactNode;
}) {
  const titleId = useId();
  return (
    <OnboardingCard labelledBy={titleId}>
      <PendingSignIn accounts={accounts} titleAs="h1" titleId={titleId} context={context} />
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

/**
 * A sign-in waiting for the browser: it says so, takes the code the
 * sign-in page shows when the app did not open by itself, opens the
 * browser again, and can be cancelled. `context` sits above it, such as
 * the workspace an invite is for.
 */
export function PendingSignIn({
  accounts,
  titleAs: Title = "h2",
  titleId,
  context,
}: {
  accounts: AccountsController;
  /** The heading's level: `h1` as a card's own heading, lower inside a page. */
  titleAs?: "h1" | "h2" | "h3";
  /** Optional id for the heading, so an enclosing card can name its landmark. */
  titleId?: string | undefined;
  context?: ReactNode;
}) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const finishing = accounts.view?.signIn === "finishing";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void accounts.act(() => window.zeke.pasteSignInCode(code));
  };

  return (
    <div className="flex flex-col gap-4">
      {context}
      <span className="inline-flex w-fit items-center gap-2 rounded-full border border-onboarding-border bg-onboarding-canvas px-2.5 py-1 text-xs/4 font-medium">
        <WorkingSpinner />
        {finishing ? "Finishing sign-in" : "Waiting for browser"}
      </span>
      <div className="flex flex-col gap-1.5">
        <Title id={titleId} className="font-display text-lg/6 font-bold">
          Finish signing in in your browser
        </Title>
        <p role="status" className="text-muted-foreground">
          {finishing
            ? "Finishing sign-in…"
            : "Your browser is open. Choose your Google account there, and Zeke opens again by itself."}
        </p>
      </div>
      <Notice text={accounts.notice} />
      <OnboardingDivider />
      <form onSubmit={submit} className="flex flex-col gap-2">
        <p className="text-[13px]/5 text-muted-foreground">
          Didn&rsquo;t open automatically?{" "}
          <Label htmlFor={codeId} className="inline text-[13px]/5 text-foreground">
            Paste code
          </Label>
        </p>
        <div className="flex gap-2">
          <Input
            id={codeId}
            value={code}
            onValueChange={setCode}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxPastedCodeLength}
            className="font-mono"
          />
          <Button type="submit" variant="outline" disabled={finishing || code.trim() === ""}>
            Continue
          </Button>
        </div>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/*
         * Starts the sign-in again: the main process replaces the waiting
         * one, so a code from the earlier tab is refused. Both stay off
         * once the code is with the server; starting or cancelling then
         * would only race it.
         */}
        <Button
          variant="outline"
          disabled={finishing}
          onClick={() => accounts.act(() => window.zeke.startSignIn())}
        >
          Re-open browser
        </Button>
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
