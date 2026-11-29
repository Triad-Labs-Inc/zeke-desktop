import type { AccountsViewEncoded, ThemeChoice } from "@zeke/shared";
import { MonitorIcon, MoonIcon, SunIcon, UsersIcon } from "lucide-react";
import { messagesCount } from "@zeke/shared/unsentMessages";
import { useId, useRef, useState } from "react";
import { initialOf } from "../lib/initials.ts";
import { roleName } from "../lib/roles.ts";
import {
  uncheckedUnsentWarning,
  unsentCountOf,
  unsentWarning,
  waitingCountOf,
} from "../lib/sendQueueLine.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { AppearanceController } from "../lib/useAppearance.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { NotRememberedNote, PendingSignIn } from "./sign-in.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

type Account = AccountsViewEncoded["accounts"][number];

const statusLabel: Record<Account["status"], string> = {
  "signed-in": "Signed in",
  checking: "Checking…",
  unreachable: "Server not reachable",
  "signed-out": "Signed out",
};

/** What the menu opens once it has finished closing. */
type AfterMenu =
  { readonly kind: "accounts" } | { readonly kind: "sign-out"; readonly account: Account };

/**
 * The rail's account menu: the button at its foot, with the person's
 * initial (the account of the workspace on screen, else the first one),
 * and the popover it opens. The popover shows that account, the theme
 * (System, Light or Dark, for this computer), Accounts, which opens the
 * Accounts dialog, and Sign out for that account ("Remove" once it is
 * signed out, as in the dialog).
 *
 * Accounts and Sign out close the popover first and open their dialog
 * only once it has finished closing (`onOpenChangeComplete`), so focus has
 * gone back to the button before a dialog takes it, and returns there
 * when the dialog closes.
 */
export function AccountMenu({
  accounts,
  workspaces,
  messages,
  appearance,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
  appearance: AppearanceController;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Kept after the confirmation closes, so its text stays while it animates out.
  const [confirming, setConfirming] = useState<Account>();
  const afterMenu = useRef<AfterMenu>(undefined);
  const themeLabelId = useId();

  const list = accounts.view?.accounts ?? [];
  const selected = findSelectedEntry(workspaces.view);
  const shown = list.find((account) => account.id === selected?.accountId) ?? list[0];
  const workspace =
    shown !== undefined && selected?.accountId === shown.id ? selected.workspace : undefined;
  const unsentCounts = messages.view?.unsentCounts;
  const needsConfirm = (account: Account) =>
    unsentCountOf(unsentCounts, account.id) > 0 ||
    (messages.view?.uncheckedAccounts.includes(account.id) ?? false);

  const closeMenuThen = (next: AfterMenu) => {
    afterMenu.current = next;
    setMenuOpen(false);
  };

  /**
   * Signs `account` out from the menu. Nothing of the menu is on screen by
   * then, so a problem (no answer, or a notice such as "could not be
   * saved") opens the Accounts dialog, which shows the notice.
   */
  const signOutFromMenu = async (account: Account) => {
    const view = await accounts.act(() => window.zeke.signOut(account.id));
    if (view === undefined || view.notice !== null) {
      setAccountsOpen(true);
    }
    return view;
  };

  const menuClosed = () => {
    const next = afterMenu.current;
    afterMenu.current = undefined;
    if (next?.kind === "accounts") {
      setAccountsOpen(true);
    } else if (next?.kind === "sign-out") {
      if (needsConfirm(next.account)) {
        setConfirming(next.account);
        setConfirmOpen(true);
      } else {
        void signOutFromMenu(next.account);
      }
    }
  };

  const chooseTheme = (theme: ThemeChoice | null) => {
    if (theme !== null) {
      void appearance.act(() => window.zeke.setTheme(theme));
    }
  };

  return (
    <>
      <Popover
        open={menuOpen}
        onOpenChange={(open) => {
          // A menu opened again while it was closing never finishes that
          // close: what was to follow it must not follow a later one.
          if (open) afterMenu.current = undefined;
          setMenuOpen(open);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) menuClosed();
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="hover:bg-sidebar-accent"
                    aria-label="Account menu"
                  />
                }
              />
            }
          >
            {shown === undefined ? (
              <UsersIcon aria-hidden="true" />
            ) : (
              <AccountInitial name={shown.name} />
            )}
          </TooltipTrigger>
          <TooltipContent side="right">Account menu</TooltipContent>
        </Tooltip>

        <PopoverContent
          aria-label="Account menu"
          side="right"
          align="end"
          className="flex w-66 flex-col gap-1.5 rounded-lg p-1.5"
        >
          {shown === undefined ? null : (
            <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-1">
              <AccountInitial name={shown.name} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm/5 font-semibold">{shown.name}</p>
                {workspace === undefined ? null : (
                  <p className="truncate text-xs/4 text-muted-foreground">
                    {workspace.name} · {roleName[workspace.role]}
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5 border-y px-2 py-2.5">
            <span
              id={themeLabelId}
              className="text-[11px]/4 font-medium tracking-[0.06em] text-muted-foreground uppercase"
            >
              Theme
            </span>
            <SegmentedControl<ThemeChoice>
              aria-labelledby={themeLabelId}
              value={appearance.view?.theme ?? "system"}
              onValueChange={chooseTheme}
            >
              <SegmentedControlItem value="system">
                <MonitorIcon aria-hidden="true" />
                System
              </SegmentedControlItem>
              <SegmentedControlItem value="light">
                <SunIcon aria-hidden="true" />
                Light
              </SegmentedControlItem>
              <SegmentedControlItem value="dark">
                <MoonIcon aria-hidden="true" />
                Dark
              </SegmentedControlItem>
            </SegmentedControl>
            <Notice text={appearance.notice} />
          </div>

          <div className="flex flex-col">
            <Button
              variant="ghost"
              className="h-8 w-full justify-start text-sm"
              onClick={() => closeMenuThen({ kind: "accounts" })}
            >
              Accounts
            </Button>
            {shown === undefined ? null : (
              <Button
                variant="ghost"
                className="h-8 w-full justify-start text-sm"
                onClick={() => closeMenuThen({ kind: "sign-out", account: shown })}
              >
                {signOutActionOf(shown)}
              </Button>
            )}
          </div>
        </PopoverContent>
      </Popover>

      <Dialog open={accountsOpen} onOpenChange={setAccountsOpen}>
        <AccountsDialogContent accounts={accounts} messages={messages} />
      </Dialog>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        {confirming === undefined ? null : (
          <SignOutConfirmContent
            account={confirming}
            unsent={unsentCountOf(unsentCounts, confirming.id)}
            unchecked={messages.view?.uncheckedAccounts.includes(confirming.id) ?? false}
            onConfirm={() => signOutFromMenu(confirming)}
          />
        )}
      </AlertDialog>
    </>
  );
}

/** A person's initial in a circle, on the menu's button and at the top of the menu. */
function AccountInitial({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-[13px]/none font-medium text-muted-foreground"
    >
      {initialOf(name)}
    </span>
  );
}

/**
 * The Accounts dialog: every account on this computer with its status,
 * Add account, and Sign out for each.
 *
 * Signing out, or removing a signed-out account, deletes the messages it
 * has not sent yet (`unsentCounts`, from the messages view): then Sign out
 * and Remove ask first, saying how many; when the main process could not
 * read an account's unsent messages (`uncheckedAccounts`), they ask
 * anyway, saying it could not check. A row also says how many
 * messages wait for a new sign-in, and opens "Messages not sent" for
 * those whose channel is gone.
 */
function AccountsDialogContent({
  accounts,
  messages,
}: {
  accounts: AccountsController;
  messages: MessagesController;
}) {
  const unsentCounts = messages.view?.unsentCounts;
  const { view } = accounts;
  const list = view?.accounts ?? [];
  const signInWaiting = view !== undefined && view.signIn !== "idle";

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Accounts</DialogTitle>
        <DialogDescription>
          The Google accounts signed in to Zeke on this computer.
        </DialogDescription>
      </DialogHeader>

      {list.length === 0 ? (
        <p className="text-muted-foreground">No accounts yet.</p>
      ) : (
        <ul aria-label="Accounts" className="flex flex-col divide-y">
          {list.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              accounts={accounts}
              messages={messages}
              unsent={unsentCountOf(unsentCounts, account.id)}
              unchecked={messages.view?.uncheckedAccounts.includes(account.id) ?? false}
              waiting={waitingCountOf(unsentCounts, account.id)}
            />
          ))}
        </ul>
      )}

      {signInWaiting ? <PendingSignIn accounts={accounts} /> : <Notice text={accounts.notice} />}
      <NotRememberedNote accounts={accounts} />

      <DialogFooter>
        <Button
          variant="outline"
          pendingAnnouncement="Checking"
          disabled={list.length === 0 || view?.server === "none"}
          onClick={() => accounts.act(() => window.zeke.checkAccounts())}
        >
          Check again
        </Button>
        <Button
          disabled={view === undefined || view.server === "none" || signInWaiting}
          onClick={() => accounts.act(() => window.zeke.startSignIn())}
        >
          Add account
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/** A signed-out account has nothing to end on the server; it is only forgotten. */
function signOutActionOf(account: Account) {
  return account.status === "signed-out" ? "Remove" : "Sign out";
}

/** Asks before signing out deletes messages not sent, for the dialog's rows and the menu. */
function SignOutConfirmContent({
  account,
  unsent,
  unchecked,
  onConfirm,
}: {
  account: Account;
  unsent: number;
  unchecked: boolean;
  onConfirm: () => Promise<unknown>;
}) {
  const signedOut = account.status === "signed-out";
  const action = signOutActionOf(account);
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {signedOut ? "Remove" : "Sign out of"} {account.email}?
        </AlertDialogTitle>
        <AlertDialogDescription>
          {unchecked
            ? uncheckedUnsentWarning(signedOut ? "Removing this account" : "Signing out")
            : unsentWarning(unsent, signedOut ? "Removing this account" : "Signing out")}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction action={onConfirm}>{action} anyway</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

function AccountRow({
  account,
  accounts,
  messages,
  unsent,
  unchecked,
  waiting,
}: {
  account: Account;
  accounts: AccountsController;
  messages: MessagesController;
  /** How many messages of this account have not been sent: signing out deletes them. */
  unsent: number;
  /** Whether its unsent messages could not be read, so `unsent` may miss some. */
  unchecked: boolean;
  /** Of those, how many wait to be sent, and go by themselves after a new sign-in. */
  waiting: number;
}) {
  const signedOut = account.status === "signed-out";
  const action = signOutActionOf(account);
  const signOut = () => accounts.act(() => window.zeke.signOut(account.id));
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{account.name}</p>
        <p className="truncate text-xs/[18px] text-muted-foreground">{account.email}</p>
        {/* After the server ended the session, what was not sent stays on this computer for a new sign-in. */}
        {signedOut && waiting > 0 ? (
          <p className="text-xs/[18px] text-muted-foreground">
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
      <span
        className={
          account.status === "unreachable" || signedOut
            ? "text-xs/[18px] text-destructive"
            : "text-xs/[18px] text-muted-foreground"
        }
      >
        {statusLabel[account.status]}
      </span>
      {/* A signed-out account has nothing to end on the server; it is only forgotten. */}
      {unsent === 0 && !unchecked ? (
        <Button variant="outline" aria-label={`${action} ${account.email}`} onClick={signOut}>
          {action}
        </Button>
      ) : (
        <AlertDialog>
          <AlertDialogTrigger
            render={<Button variant="outline" aria-label={`${action} ${account.email}`} />}
          >
            {action}
          </AlertDialogTrigger>
          <SignOutConfirmContent
            account={account}
            unsent={unsent}
            unchecked={unchecked}
            onConfirm={signOut}
          />
        </AlertDialog>
      )}
    </li>
  );
}
