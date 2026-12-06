import type { UnreadViewEncoded } from "@zeke/shared";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { OnboardingScreen } from "../lib/onboarding.ts";
import { roleName } from "../lib/roles.ts";
import { type AccountsController, usableAccounts } from "../lib/useAccounts.ts";
import type { JoinController } from "../lib/useJoin.ts";
import { hasUnreadIn } from "../lib/useUnread.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { activeAccountIdOf, allWorkspaces, type AccountWorkspace } from "../lib/workspaces.ts";
import { JoinCard } from "./join.tsx";
import { Notice } from "./notice.tsx";
import {
  OnboardingCard,
  OnboardingDivider,
  OnboardingLayout,
  OnboardingTitle,
  WorkspaceBadge,
} from "./onboarding-layout.tsx";
import { NotRememberedNote, PendingSignInCard, SignInPanel } from "./sign-in.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { createWorkspaceDescription, CreateWorkspaceForm } from "./workspace-form.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

/**
 * The onboarding canvas with the card for `screen` (see `onboardingScreen`
 * in lib/onboarding.ts for which one shows when).
 */
export function Onboarding({
  screen,
  accounts,
  workspaces,
  join,
  unread,
  onPastingChange,
  onLauncherDone,
  banner,
  corner,
}: {
  screen: OnboardingScreen;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  join: JoinController;
  unread: UnreadViewEncoded | undefined;
  onPastingChange: (pasting: boolean) => void;
  /** Ends "Choose where to start": a workspace was picked or created, or another account chosen. */
  onLauncherDone: () => void;
  /** Notices and unsent-message recovery kept visible after losing the last workspace. */
  banner?: ReactNode;
  /** See `OnboardingLayout`. */
  corner: ReactNode;
}) {
  const joinWithCode = () => onPastingChange(true);
  return (
    // Nothing in the corner while Zeke is still starting or loading, so a
    // usual launch does not flash it before the workspace.
    <OnboardingLayout
      banner={screen.kind === "starting" ? undefined : banner}
      corner={screen.kind === "starting" || screen.kind === "loading" ? undefined : corner}
    >
      <OnboardingContent
        screen={screen}
        accounts={accounts}
        workspaces={workspaces}
        join={join}
        unread={unread}
        onPastingChange={onPastingChange}
        onJoinWithCode={joinWithCode}
        onLauncherDone={onLauncherDone}
      />
    </OnboardingLayout>
  );
}

function OnboardingContent({
  screen,
  accounts,
  workspaces,
  join,
  unread,
  onPastingChange,
  onJoinWithCode,
  onLauncherDone,
}: {
  screen: OnboardingScreen;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  join: JoinController;
  unread: UnreadViewEncoded | undefined;
  onPastingChange: (pasting: boolean) => void;
  onJoinWithCode: () => void;
  onLauncherDone: () => void;
}) {
  switch (screen.kind) {
    case "starting":
      return null;
    case "invite":
    case "paste-invite":
      return (
        <JoinCard
          accounts={accounts}
          workspaces={workspaces}
          join={join}
          onPastingChange={onPastingChange}
        />
      );
    case "sign-in":
      return <SignInPanel accounts={accounts} onJoinTeam={onJoinWithCode} />;
    case "signing-in":
      return <PendingSignInCard accounts={accounts} />;
    case "loading":
      return <Loading />;
    case "problem":
      return <Problem problem={screen.problem} accounts={accounts} workspaces={workspaces} />;
    case "create":
      return (
        <CreateFirstWorkspace
          accounts={accounts}
          workspaces={workspaces}
          footer={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">Have an invite?</span>
              <Button variant="outline" onClick={onJoinWithCode}>
                Join with a code
              </Button>
            </div>
          }
        />
      );
    case "launcher":
      return (
        <ChooseWhereToStart
          accounts={accounts}
          workspaces={workspaces}
          unread={unread}
          onJoinWithCode={onJoinWithCode}
          onDone={onLauncherDone}
        />
      );
  }
  return screen satisfies never;
}

function Loading() {
  return (
    <OnboardingCard className="items-center py-10 text-center">
      <ZekeMark className="size-10" />
      <p role="status" className="text-muted-foreground">
        Loading your workspaces…
      </p>
    </OnboardingCard>
  );
}

/**
 * A problem with the lists, and "Try again". The main process decides what
 * trying again takes (checking an account again, then loading the lists),
 * and the button stays pending until it is done.
 */
function Problem({
  problem,
  accounts,
  workspaces,
}: {
  problem: string;
  accounts: AccountsController;
  workspaces: WorkspacesController;
}) {
  return (
    <OnboardingCard className="items-center text-center">
      <ZekeMark className="size-10" />
      <p role="alert">{problem}</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => workspaces.act(() => window.zeke.refreshWorkspaces())}
      >
        Try again
      </Button>
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

/** The signed-in account's first workspace: create one, or join with a code. */
function CreateFirstWorkspace({
  accounts,
  workspaces,
  onCreated,
  footer,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  onCreated?: () => void;
  /** Under the hairline: "Join with a code", or Back to "Choose where to start". */
  footer: ReactNode;
}) {
  const titleId = useId();
  return (
    <OnboardingCard labelledBy={titleId}>
      <div className="flex flex-col gap-1.5">
        <OnboardingTitle id={titleId}>Create a workspace</OnboardingTitle>
        <p className="text-muted-foreground">{createWorkspaceDescription}</p>
      </div>
      <CreateWorkspaceForm accounts={accounts} workspaces={workspaces} onCreated={onCreated} />
      <OnboardingDivider />
      {footer}
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

/**
 * "Choose where to start", after a fresh sign-in whose account is in two
 * or more workspaces: one click opens a workspace. The account it is for
 * sits on top, with Switch account.
 */
function ChooseWhereToStart({
  accounts,
  workspaces,
  unread,
  onJoinWithCode,
  onDone,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  unread: UnreadViewEncoded | undefined;
  onJoinWithCode: () => void;
  onDone: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const titleId = useId();
  if (creating) {
    return (
      <CreateFirstWorkspace
        accounts={accounts}
        workspaces={workspaces}
        onCreated={onDone}
        footer={
          <div>
            <Button variant="ghost" onClick={() => setCreating(false)}>
              Back
            </Button>
          </div>
        }
      />
    );
  }
  const entries = allWorkspaces(workspaces.view);
  const pick = async ({ accountId, workspace }: AccountWorkspace) => {
    const ok = await workspaces.act(() => window.zeke.selectWorkspace(accountId, workspace.id));
    if (ok) {
      onDone();
    }
  };
  return (
    <OnboardingCard labelledBy={titleId}>
      <AccountPill accounts={accounts} workspaces={workspaces} onSwitched={onDone} />
      <OnboardingTitle id={titleId}>Choose where to start</OnboardingTitle>
      <Notice text={accounts.notice} />
      <Notice text={workspaces.notice} />
      <ul aria-labelledby={titleId} className="-mt-1 flex flex-col gap-1.5">
        {entries.map((entry) => {
          const unreadHere = hasUnreadIn(unread, {
            accountId: entry.accountId,
            workspaceId: entry.workspace.id,
          });
          return (
            <li key={`${entry.accountId}/${entry.workspace.id}`}>
              <Button
                variant="outline"
                className="h-auto w-full justify-start gap-3 rounded-lg border-onboarding-border bg-onboarding-surface px-3 py-2.5 text-left font-normal"
                onClick={() => pick(entry)}
              >
                <WorkspaceBadge name={entry.workspace.name} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px]/5 font-semibold">
                    {entry.workspace.name}
                  </span>
                  <span className="block truncate text-xs/4 text-muted-foreground">
                    {roleName[entry.workspace.role]}
                  </span>
                </span>
                {unreadHere ? (
                  <span className="shrink-0 rounded-full bg-clay px-2 py-0.5 text-[11px]/4 font-medium text-clay-foreground">
                    Unread
                  </span>
                ) : null}
                <ChevronRightIcon aria-hidden="true" className="text-muted-foreground" />
              </Button>
            </li>
          );
        })}
      </ul>
      <OnboardingDivider />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" onClick={() => setCreating(true)}>
          <PlusIcon aria-hidden="true" />
          Create a workspace
        </Button>
        <Button variant="ghost" onClick={onJoinWithCode}>
          Join with a code
        </Button>
      </div>
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

/**
 * The active account's email, and Switch account: with one account it
 * signs in another; with several it offers them, and another sign-in.
 */
function AccountPill({
  accounts,
  workspaces,
  onSwitched,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  onSwitched: () => void;
}) {
  const { view } = accounts;
  const usable = usableAccounts(view);
  const activeId = activeAccountIdOf(workspaces.view);
  const active = usable.find((account) => account.id === activeId);
  const others = usable.filter((account) => account.id !== activeId);
  const canSignIn = view !== undefined && view.server !== "none" && view.signIn === "idle";
  const signInAnother = () => accounts.act(() => window.zeke.startSignIn());

  return (
    <div className="flex items-center gap-2 rounded-full border border-onboarding-border py-1 pr-1 pl-3">
      <span className="min-w-0 flex-1 truncate text-[13px]/5 text-muted-foreground">
        {active?.email}
      </span>
      {others.length === 0 ? (
        <Button
          variant="ghost"
          className="h-7 rounded-full"
          disabled={!canSignIn}
          onClick={signInAnother}
        >
          Switch account
        </Button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" className="h-7 rounded-full" />}>
            Switch account
            <ChevronDownIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {others.map((account) => (
              <DropdownMenuItem
                key={account.id}
                onSelect={() => {
                  void workspaces
                    .act(() => window.zeke.selectAccount(account.id))
                    .then((ok) => {
                      if (ok) onSwitched();
                    });
                }}
              >
                {account.email}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!canSignIn} onSelect={() => void signInAnother()}>
              Use another Google account
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
