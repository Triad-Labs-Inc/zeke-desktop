import { messagesCount } from "@zeke/shared/unsentMessages";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { roleName } from "../lib/roles.ts";
import { waitingCountOf } from "../lib/sendQueueLine.ts";
import { type Account, type AccountsController, accountStatusLabel } from "../lib/useAccounts.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { afterStudioSaves, signOutAfterStudioSaves } from "../lib/studioWorkspaceSwitch.ts";
import { activeAccountIdOf, type ListedWorkspace, workspacesOfAccount } from "../lib/workspaces.ts";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SettingsCard } from "./settings-rows.tsx";
import { useSignOutConfirm } from "./sign-out-confirm.tsx";
import { NotRememberedNote, PendingSignIn } from "./sign-in.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

/** How many workspace chips a card shows before "+N more". */
const shownChips = 3;

const workspaceNoun = (count: number) => (count === 1 ? "workspace" : "workspaces");
const workspacesWords = (count: number) => `${count} ${workspaceNoun(count)}`;

/**
 * Settings' Accounts section: a card for each Google account on this
 * computer with its status, its workspaces when the main process sent
 * them, and Switch and Sign out; a signed-out account's card offers Sign
 * in again and Remove instead. Then a note on how accounts stay apart on
 * this computer, and Check again and Add account.
 *
 * Signing out, or removing a signed-out account, deletes the messages it
 * has not sent yet (`unsentCounts`, from the messages view): then Sign out
 * and Remove ask first, saying how many; when the main process could not
 * read an account's unsent messages (`uncheckedAccounts`), they ask
 * anyway, saying it could not check. The question lives here, above the
 * cards, so it stays open when the account's card changes or goes.
 */
export function AccountsSettings({
  accounts,
  workspaces,
  messages,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
}) {
  const unsentCounts = messages.view?.unsentCounts;
  const { view } = accounts;
  const list = view?.accounts ?? [];
  const activeAccountId = activeAccountIdOf(workspaces.view);
  const canSwitch = list.filter((account) => account.status !== "signed-out").length > 1;
  const signInWaiting = view !== undefined && view.signIn !== "idle";
  const canSignIn = view !== undefined && view.server !== "none" && !signInWaiting;

  const { signOut, dialog: signOutDialog } = useSignOutConfirm(
    messages,
    (account) => accounts.act(() => signOutAfterStudioSaves(account.id)),
    list,
  );
  const startSignIn = () => accounts.act(() => window.zeke.startSignIn());

  return (
    <div className="flex flex-col gap-4">
      {list.length === 0 ? (
        <p className="text-muted-foreground">No accounts yet.</p>
      ) : (
        <ul aria-label="Accounts" className="flex flex-col gap-3">
          {list.map((account) => {
            const accountWorkspaces = workspacesOfAccount(workspaces.view, account.id);
            return account.status === "signed-out" ? (
              <SignedOutCard
                key={account.id}
                account={account}
                messages={messages}
                waiting={waitingCountOf(unsentCounts, account.id)}
                workspaceCount={accountWorkspaces.length}
                canSignIn={canSignIn}
                onSignIn={startSignIn}
                onRemove={() => signOut(account)}
              />
            ) : (
              <AccountCard
                key={account.id}
                account={account}
                messages={messages}
                accountWorkspaces={accountWorkspaces}
                isActive={account.id === activeAccountId}
                canSwitch={canSwitch}
                onSwitch={() =>
                  workspaces.act(() =>
                    afterStudioSaves(() => window.zeke.selectAccount(account.id)),
                  )
                }
                onSignOut={() => signOut(account)}
              />
            );
          })}
        </ul>
      )}

      {list.length === 0 ? null : <SeparateAccountsNote />}

      {signInWaiting ? (
        <PendingSignIn accounts={accounts} titleAs="h3" />
      ) : (
        <Notice text={accounts.notice} />
      )}
      <NotRememberedNote accounts={accounts} />

      <div className="flex gap-2">
        <Button
          variant="outline"
          pendingAnnouncement="Checking"
          disabled={list.length === 0 || view?.server === "none"}
          onClick={() => accounts.act(() => window.zeke.checkAccounts())}
        >
          Check again
        </Button>
        <Button disabled={!canSignIn} onClick={startSignIn}>
          Add account
        </Button>
      </div>

      {signOutDialog}
    </div>
  );
}

/** The pill of an account's status, in red when it needs the person. */
function StatusPill({ account }: { account: Account }) {
  const needsPerson = account.status === "unreachable" || account.status === "signed-out";
  return (
    <Badge variant={needsPerson ? "danger" : "muted"}>{accountStatusLabel[account.status]}</Badge>
  );
}

/** The top row of an account card: its initial, name, pills, the line under it and its buttons. */
function CardHeader({
  account,
  pills,
  workspaceCount,
  children,
}: {
  account: Account;
  pills: ReactNode;
  /** How many workspaces the main process lists for it; 0 says nothing. */
  workspaceCount: number;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <InitialAvatar userId={account.id} name={account.name} size="lg" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 truncate text-sm/5 font-semibold">{account.name}</p>
          {pills}
        </div>
        <p className="truncate text-[13px]/[18px] text-muted-foreground">
          <span>{account.email}</span>
          {workspaceCount === 0 ? null : <span> · {workspacesWords(workspaceCount)}</span>}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function AccountCard({
  account,
  messages,
  accountWorkspaces,
  isActive,
  canSwitch,
  onSwitch,
  onSignOut,
}: {
  account: Account;
  messages: MessagesController;
  /** Its workspaces, when the main process sent them; empty otherwise. */
  accountWorkspaces: ReadonlyArray<ListedWorkspace>;
  /** Whether this account is the one active in the window. */
  isActive: boolean;
  /** Whether more than one account that is not signed out exists to switch between. */
  canSwitch: boolean;
  onSwitch: () => Promise<unknown>;
  onSignOut: () => Promise<unknown>;
}) {
  const count = accountWorkspaces.length;
  return (
    <SettingsCard as="li">
      <CardHeader
        account={account}
        workspaceCount={count}
        pills={
          <>
            {isActive ? <Badge variant="connected">Active</Badge> : null}
            <StatusPill account={account} />
          </>
        }
      >
        {canSwitch && !isActive ? (
          <Button variant="outline" aria-label={`Switch to ${account.email}`} onClick={onSwitch}>
            Switch
          </Button>
        ) : null}
        <Button variant="outline" aria-label={`Sign out ${account.email}`} onClick={onSignOut}>
          Sign out
        </Button>
      </CardHeader>
      {count === 0 ? null : <WorkspaceChips accountWorkspaces={accountWorkspaces} />}
      <div className="pl-12 text-[13px]/[18px] empty:hidden">
        <MessagesNotSentButton
          messages={messages}
          accountId={account.id}
          label="See messages not sent"
        />
      </div>
    </SettingsCard>
  );
}

/** The account's first workspaces as chips, the rest behind "+N more". */
function WorkspaceChips({
  accountWorkspaces,
}: {
  accountWorkspaces: ReadonlyArray<ListedWorkspace>;
}) {
  const headingId = useId();
  const shown = accountWorkspaces.slice(0, shownChips);
  const rest = accountWorkspaces.slice(shownChips);
  return (
    <div className="flex flex-wrap items-center gap-1.5 pl-12">
      {/* Chips, not list items: the accounts' list counts one item per account. */}
      {shown.map((workspace) => (
        <WorkspaceChip key={workspace.id} workspace={workspace} />
      ))}
      {rest.length === 0 ? null : (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                aria-label={`${rest.length} more ${workspaceNoun(rest.length)}`}
                className="h-6 gap-1 rounded-md px-2 text-xs/4 font-normal text-muted-foreground"
              />
            }
          >
            +{rest.length} more
            <ChevronDownIcon aria-hidden="true" className="size-3" />
          </PopoverTrigger>
          <PopoverContent
            aria-labelledby={headingId}
            side="bottom"
            align="start"
            className="w-64 p-3"
          >
            <p id={headingId} className="pb-2 text-xs/4 font-medium text-muted-foreground">
              More workspaces
            </p>
            <ul className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
              {rest.map((workspace) => (
                <li key={workspace.id} className="flex items-center gap-2 text-sm/5">
                  <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                  <span className="shrink-0 text-xs/4 text-muted-foreground">
                    {roleName[workspace.role]}
                  </span>
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

function WorkspaceChip({ workspace }: { workspace: ListedWorkspace }) {
  return (
    <span className="inline-flex h-6 max-w-56 items-center rounded-md border bg-background px-2 text-xs/4">
      <span className="truncate font-medium">{workspace.name}</span>
      <span className="shrink-0 whitespace-pre text-muted-foreground">
        {` · ${roleName[workspace.role]}`}
      </span>
    </span>
  );
}

/**
 * A signed-out account: the server ended its sign-in, or it was never
 * finished. Server copies are already cleared when signed out; only
 * messages not sent yet stay on this computer until Remove. Sign in again
 * starts the usual browser sign-in, which brings the account back when the
 * person picks it.
 */
function SignedOutCard({
  account,
  messages,
  waiting,
  workspaceCount,
  canSignIn,
  onSignIn,
  onRemove,
}: {
  account: Account;
  messages: MessagesController;
  /** How many of its messages not sent wait to go after a new sign-in. */
  waiting: number;
  /** How many workspaces the main process still lists for it, often none. */
  workspaceCount: number;
  canSignIn: boolean;
  onSignIn: () => Promise<unknown>;
  onRemove: () => Promise<unknown>;
}) {
  return (
    <SettingsCard as="li">
      <CardHeader
        account={account}
        workspaceCount={workspaceCount}
        pills={<StatusPill account={account} />}
      >
        <Button
          aria-label={`Sign in again as ${account.email}`}
          disabled={!canSignIn}
          onClick={onSignIn}
        >
          Sign in again
        </Button>
        <Button variant="outline" aria-label={`Remove ${account.email}`} onClick={onRemove}>
          Remove
        </Button>
      </CardHeader>
      <div className="flex flex-col gap-1 pl-12 text-[13px]/[18px] text-muted-foreground">
        <p>
          This session has ended. Any messages not sent yet stay on this computer until you remove
          this account; sign in again to catch up.
        </p>
        {waiting > 0 ? (
          <p>
            {messagesCount(waiting)} not sent yet. {waiting === 1 ? "It sends" : "They send"} after
            you sign in again.
          </p>
        ) : null}
        <MessagesNotSentButton
          messages={messages}
          accountId={account.id}
          label="See messages not sent"
        />
      </div>
    </SettingsCard>
  );
}

/** How accounts stay apart on this computer. */
function SeparateAccountsNote() {
  const headingId = useId();
  return (
    <SettingsCard as="section" aria-labelledby={headingId}>
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className="text-sm/5 font-semibold">
          Each account stays separate
        </h2>
        <p className="text-[13px]/[18px] text-muted-foreground">
          Each Google account keeps its own encrypted sign-in and its own copy of its messages on
          this computer. Signing out or removing an account deletes only that account&apos;s saved
          messages and files.
        </p>
      </div>
    </SettingsCard>
  );
}
