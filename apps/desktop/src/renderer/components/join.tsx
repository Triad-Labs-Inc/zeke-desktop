import { maxPastedInviteCodeLength } from "@zeke/shared/desktopInvites";
import { TicketIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { roleInSentence } from "../lib/roles.ts";
import { type AccountsController, hasUsableAccount, signedInAccounts } from "../lib/useAccounts.ts";
import type { JoinController, PendingInvite } from "../lib/useJoin.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { PendingSignIn } from "./sign-in.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The one dialog for joining a workspace with an invite. It is open while
 * the main process holds an invite, which can arrive from a link at any
 * time, or while the person is pasting a code ("Join with a code"). Closing
 * it in any way forgets the invite (`dismissInvite`); a join that finishes
 * after that still puts the workspace in the rail.
 */
export function JoinDialog({
  accounts,
  workspaces,
  join,
  pasting,
  onPastingChange,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  join: JoinController;
  pasting: boolean;
  onPastingChange: (pasting: boolean) => void;
}) {
  const invite = join.view?.invite ?? null;
  const open = pasting || invite !== null;

  const dismiss = () => {
    onPastingChange(false);
    if (invite !== null) {
      return join.act(() => window.zeke.dismissInvite());
    }
    return undefined;
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void dismiss();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {invite === null ? (
          <PasteInviteCode join={join} />
        ) : (
          <InviteStatus
            invite={invite}
            accounts={accounts}
            workspaces={workspaces}
            join={join}
            dismiss={dismiss}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The field that takes a pasted invite link or code. It shows a problem
 * only after it was submitted, so an old notice does not greet a fresh
 * opening. A code that works turns the dialog into the invite itself.
 */
function PasteInviteCode({ join }: { join: JoinController }) {
  const [text, setText] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const fieldId = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    void join.act(() => window.zeke.pasteInviteCode(text));
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Join with a code</DialogTitle>
        <DialogDescription>Paste the invite link or code someone sent you.</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={fieldId}>Invite link or code</Label>
          <Input
            id={fieldId}
            value={text}
            onValueChange={setText}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxPastedInviteCodeLength}
          />
        </div>
        {submitted ? <Notice text={join.notice} /> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={text.trim() === ""}>
            Continue
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

function workspaceTitle(invite: PendingInvite) {
  return invite.workspaceName ?? "a workspace";
}

function InviteStatus({
  invite,
  accounts,
  workspaces,
  join,
  dismiss,
}: {
  invite: PendingInvite;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  join: JoinController;
  dismiss: () => Promise<unknown> | undefined;
}) {
  const notNow = (
    <Button variant="outline" onClick={dismiss}>
      Not now
    </Button>
  );

  switch (invite.status) {
    case "checking":
      return (
        <Layout title="Join a workspace" footer={notNow}>
          <p role="status">Checking the invite…</p>
        </Layout>
      );
    case "not-valid":
      return (
        <Layout title="Join a workspace" footer={<Button onClick={dismiss}>Close</Button>}>
          <p role="alert">This invite does not work any more. Ask for a new one.</p>
        </Layout>
      );
    case "no-server":
      // The notice says why; trying again cannot help.
      return (
        <Layout title="Join a workspace" footer={<Button onClick={dismiss}>Close</Button>}>
          <Notice text={join.notice} />
        </Layout>
      );
    case "unreachable":
      return (
        <Layout
          title="Join a workspace"
          footer={
            <>
              {notNow}
              <Button
                pendingAnnouncement="Checking"
                onClick={() => join.act(() => window.zeke.retryInvite())}
              >
                Try again
              </Button>
            </>
          }
        >
          <p role="alert">Zeke could not reach the server to check this invite.</p>
        </Layout>
      );
    case "sign-in-first":
      return (
        <Layout title={`Join ${workspaceTitle(invite)}`} footer={notNow}>
          <SignInFirst invite={invite} accounts={accounts} />
        </Layout>
      );
    case "ready":
    case "joining":
      return (
        <ChooseAccount
          invite={invite}
          accounts={accounts}
          workspaces={workspaces}
          join={join}
          notNow={notNow}
        />
      );
    case "joined":
      // The main process put the workspace in the rail and selected it.
      return (
        <Layout
          title={
            invite.alreadyMember
              ? `You are already in ${workspaceTitle(invite)}`
              : `You joined ${workspaceTitle(invite)}`
          }
          footer={<Button onClick={dismiss}>Done</Button>}
        >
          <p role="status" className="text-muted-foreground">
            It is open in Zeke now.
          </p>
        </Layout>
      );
  }
  // Every status is handled above; this stops compiling when one is added.
  return invite.status satisfies never;
}

function Layout({
  title,
  footer,
  children,
}: {
  title: string;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
      </DialogHeader>
      <div className="flex flex-col gap-3">{children}</div>
      <DialogFooter>{footer}</DialogFooter>
    </>
  );
}

/**
 * A valid invite while no account is confirmed with the server. The main
 * process keeps the invite through the sign-in, so this dialog turns into
 * the account choice by itself once one is signed in.
 */
function SignInFirst({
  invite,
  accounts,
}: {
  invite: PendingInvite;
  accounts: AccountsController;
}) {
  const { view } = accounts;
  const waiting = view !== undefined && view.signIn !== "idle";
  const role = invite.role === null ? "" : ` as ${roleInSentence[invite.role]}`;

  if (waiting) {
    return <PendingSignIn accounts={accounts} />;
  }
  if (hasUsableAccount(view)) {
    // An account is held but the server has not confirmed it right now.
    return (
      <>
        <p>
          Zeke could not confirm your account with the server yet. It keeps this invite, so you can
          join{role} once it does.
        </p>
        <Notice text={accounts.notice} />
        <div>
          <Button
            variant="outline"
            pendingAnnouncement="Checking"
            onClick={() => accounts.act(() => window.zeke.checkAccounts())}
          >
            Check again
          </Button>
        </div>
      </>
    );
  }
  return (
    <>
      <p>
        Sign in to join{role}. Zeke keeps this invite while you sign in, so you will not need the
        link again.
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
  );
}

/**
 * "Join <workspace> as a <role>": the account to join with, chosen among
 * the signed-in ones when there are several, then Join.
 */
function ChooseAccount({
  invite,
  accounts,
  workspaces,
  join,
  notNow,
}: {
  invite: PendingInvite;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  join: JoinController;
  notNow: ReactNode;
}) {
  const choices = signedInAccounts(accounts.view);
  const selectedAccountId = findSelectedEntry(workspaces.view)?.accountId;
  const defaultAccountId =
    choices.find((account) => account.id === selectedAccountId)?.id ?? choices[0]?.id;
  const [chosenAccountId, setChosenAccountId] = useState<string | undefined>(undefined);
  const accountLabelId = useId();
  // A choice whose account has meanwhile signed out falls back to the default.
  const accountId = choices.some((account) => account.id === chosenAccountId)
    ? chosenAccountId
    : defaultAccountId;
  const only = choices.length === 1 ? choices[0] : undefined;
  const joining = invite.status === "joining";
  const role = invite.role === null ? "" : ` as ${roleInSentence[invite.role]}`;

  return (
    <Layout
      title={`Join ${workspaceTitle(invite)}${role}`}
      footer={
        <>
          {notNow}
          <Button
            disabled={joining || accountId === undefined}
            onClick={() => {
              if (accountId === undefined) return undefined;
              return join.act(() => window.zeke.joinWorkspace(accountId));
            }}
          >
            Join
          </Button>
        </>
      }
    >
      {only === undefined ? (
        <div className="flex flex-col gap-1.5">
          <span id={accountLabelId} className="text-[13px]/4 font-medium">
            Join with
          </span>
          <RadioGroup
            aria-labelledby={accountLabelId}
            value={accountId ?? null}
            onValueChange={(value) => setChosenAccountId(value ?? undefined)}
            disabled={joining}
          >
            {choices.map((account) => (
              <label key={account.id} className="flex items-center gap-2.5">
                <RadioGroupItem value={account.id} />
                <span className="min-w-0">
                  <span className="block truncate">{account.name}</span>
                  <span className="block truncate text-xs/[18px] text-muted-foreground">
                    {account.email}
                  </span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
      ) : (
        <p className="wrap-anywhere">
          You will join as {only.name} ({only.email}).
        </p>
      )}
      {joining ? <p role="status">Joining…</p> : null}
      <Notice text={join.notice} />
    </Layout>
  );
}

/**
 * The rail's "Join with a code" button, beside Create a workspace. Like
 * that one, it shows while any account has a sign-in.
 */
export function JoinWithCodeRailButton({
  accounts,
  onOpen,
}: {
  accounts: AccountsController;
  onOpen: () => void;
}) {
  if (!hasUsableAccount(accounts.view)) {
    return null;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0 hover:bg-sidebar-accent"
            aria-label="Join with a code"
            onClick={onOpen}
          />
        }
      >
        <TicketIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="right">Join with a code</TooltipContent>
    </Tooltip>
  );
}
