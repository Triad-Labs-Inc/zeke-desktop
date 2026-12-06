import type { AccountsViewEncoded } from "@zeke/shared";
import { CheckIcon, UsersIcon } from "lucide-react";
import { messagesCount } from "@zeke/shared/unsentMessages";
import { useRef, useState } from "react";
import { roleName } from "../lib/roles.ts";
import {
  uncheckedUnsentWarning,
  unsentCountOf,
  unsentWarning,
  waitingCountOf,
} from "../lib/sendQueueLine.ts";
import type { SettingsSection } from "../lib/settingsSections.ts";
import { updateBadgeOf, updateTitleOf } from "../lib/updates.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import {
  type SettingsController,
  settingsShortcutKeys,
  settingsShortcutLabel,
} from "../lib/useSettings.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { activeAccountIdOf, findSelectedEntry } from "../lib/workspaces.ts";
import { MessagesNotSentButton } from "./messages-not-sent.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { RestartQuestion, useRestartToUpdate } from "./restart-to-update.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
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
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Separator } from "./ui/separator.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { UpdateDot } from "./update-dot.tsx";

type Account = AccountsViewEncoded["accounts"][number];

const statusLabel: Record<Account["status"], string> = {
  "signed-in": "Signed in",
  checking: "Checking…",
  unreachable: "Server not reachable",
  "signed-out": "Signed out",
};

/** What the menu opens once it has finished closing. */
type AfterMenu =
  | { readonly kind: "settings"; readonly section: SettingsSection }
  | { readonly kind: "switch-account"; readonly accountId: string }
  | { readonly kind: "add-account" }
  | { readonly kind: "check-for-updates" }
  | { readonly kind: "restart" }
  | { readonly kind: "sign-out"; readonly account: Account };

/**
 * The rail's account menu: the button at its foot, with the active account's
 * initial (else the first signed-in account), and the popover it opens. The
 * popover shows that account, a 1-click account switcher when more than one
 * account can be used, Settings (with its shortcut), Notifications (while that
 * account is not signed out), which opens Settings at its Notifications
 * section, Accounts, Add account, Check for updates… (only in a copy that
 * updates itself), and Sign out for that account ("Remove" once it is signed
 * out, as in Settings). While an update is ready, a row on top says so with
 * Restart (asking first about text not sent, as everywhere); while one is
 * available, the row opens Settings at Updates. Either way the button carries
 * the clay dot, and its tooltip, which describes it, says why.
 *
 * Each row closes the popover first and acts only once it has finished
 * closing (`onOpenChangeComplete`), so focus has gone back to the button
 * before Settings or a confirmation takes it, and can return there after.
 */
export function AccountMenu({
  accounts,
  workspaces,
  messages,
  settings,
  updates,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
  settings: SettingsController;
  updates: UpdatesController;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Kept after the confirmation closes, so its text stays while it animates out.
  const [confirming, setConfirming] = useState<Account>();
  const afterMenu = useRef<AfterMenu>(undefined);
  const restarter = useRestartToUpdate(updates, messages.hasDrafts);
  const updateBadge = updateBadgeOf(updates.view);
  const updateTitle = updateTitleOf(updates.view);
  // A copy that does not update itself offers no check, as the Mac menu does not.
  const canCheckForUpdates = updates.view !== undefined && updates.view.status !== "unavailable";

  const list = accounts.view?.accounts ?? [];
  const switchable = list.filter((account) => account.status !== "signed-out");
  const activeAccountId = activeAccountIdOf(workspaces.view);
  const selected = findSelectedEntry(workspaces.view);
  const shown = list.find((account) => account.id === activeAccountId) ?? switchable[0] ?? list[0];
  const workspace =
    shown !== undefined && selected?.accountId === shown.id ? selected.workspace : undefined;
  const canAddAccount =
    accounts.view !== undefined &&
    accounts.view.server !== "none" &&
    accounts.view.signIn === "idle";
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
   * saved") opens Settings at Accounts, which shows the notice.
   */
  const signOutFromMenu = async (account: Account) => {
    const view = await accounts.act(() => window.zeke.signOut(account.id));
    if (view === undefined || view.notice !== null) {
      settings.open("accounts");
    }
    return view;
  };

  const menuClosed = () => {
    const next = afterMenu.current;
    afterMenu.current = undefined;
    if (next?.kind === "settings") {
      settings.open(next.section);
    } else if (next?.kind === "switch-account") {
      settings.close();
      void workspaces.act(() => window.zeke.selectAccount(next.accountId));
    } else if (next?.kind === "add-account") {
      settings.open("accounts");
      void accounts.act(() => window.zeke.startSignIn());
    } else if (next?.kind === "check-for-updates") {
      settings.open("updates");
      void updates.act(() => window.zeke.checkForUpdates());
    } else if (next?.kind === "restart") {
      restarter.request();
    } else if (next?.kind === "sign-out") {
      if (needsConfirm(next.account)) {
        setConfirming(next.account);
        setConfirmOpen(true);
      } else {
        void signOutFromMenu(next.account);
      }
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
                    className="relative hover:bg-sidebar-accent"
                    aria-label="Account menu"
                  />
                }
              />
            }
          >
            {shown === undefined ? (
              <UsersIcon aria-hidden="true" />
            ) : (
              <InitialAvatar userId={shown.id} name={shown.name} size="sm" />
            )}
            {updateBadge === null ? null : (
              <UpdateDot className="absolute right-0.5 bottom-0.5 ring-2 ring-sidebar" />
            )}
          </TooltipTrigger>
          {/* The tooltip describes the button, so its words reach screen readers too. */}
          <TooltipContent side="right">
            {updateBadge === null ? "Account menu" : `Account menu · ${updateBadge}`}
          </TooltipContent>
        </Tooltip>

        <PopoverContent
          aria-label="Account menu"
          side="right"
          align="end"
          className="flex w-66 flex-col gap-1.5 rounded-lg p-1.5"
        >
          {updateTitle === null ? null : (
            <>
              <div className="flex items-center gap-2.5 px-2 py-1">
                <UpdateDot />
                <p className="min-w-0 flex-1 truncate text-sm/5">{updateTitle}</p>
                <Button
                  variant="outline"
                  className="h-7"
                  onClick={() =>
                    closeMenuThen(
                      updates.view?.status === "ready"
                        ? { kind: "restart" }
                        : { kind: "settings", section: "updates" },
                    )
                  }
                >
                  {updates.view?.status === "ready" ? "Restart" : "View"}
                </Button>
              </div>
              <Separator />
            </>
          )}

          {shown === undefined ? null : (
            <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-1">
              <InitialAvatar userId={shown.id} name={shown.name} size="sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm/5 font-semibold">{shown.name}</p>
                {workspace === undefined ? (
                  <p className="truncate text-xs/4 text-muted-foreground">{shown.email}</p>
                ) : (
                  <p className="truncate text-xs/4 text-muted-foreground">
                    {workspace.name} · {roleName[workspace.role]}
                  </p>
                )}
              </div>
            </div>
          )}

          {shown === undefined ? null : <Separator />}

          {switchable.length > 1 ? (
            <>
              <div role="group" aria-label="Switch account" className="flex flex-col">
                {switchable.map((account) => {
                  const isActive = account.id === shown?.id;
                  return (
                    <Button
                      key={account.id}
                      variant="ghost"
                      aria-current={isActive ? "true" : undefined}
                      className="h-auto w-full justify-start gap-2.5 px-2 py-1.5 text-left"
                      onClick={() => {
                        if (isActive) {
                          setMenuOpen(false);
                        } else {
                          closeMenuThen({ kind: "switch-account", accountId: account.id });
                        }
                      }}
                    >
                      <InitialAvatar userId={account.id} name={account.name} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm/5 font-medium">{account.name}</span>
                        <span className="block truncate text-xs/4 font-normal text-muted-foreground">
                          {account.email}
                        </span>
                      </span>
                      {isActive ? (
                        <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-foreground" />
                      ) : null}
                    </Button>
                  );
                })}
              </div>
              <Separator />
            </>
          ) : null}

          <div className="flex flex-col">
            <Button
              variant="ghost"
              className="h-8 w-full justify-start text-sm"
              aria-keyshortcuts={settingsShortcutKeys()}
              onClick={() => closeMenuThen({ kind: "settings", section: "general" })}
            >
              Settings
              <span
                aria-hidden="true"
                className="ml-auto text-xs font-normal text-muted-foreground"
              >
                {settingsShortcutLabel()}
              </span>
            </Button>
            {shown === undefined || shown.status === "signed-out" ? null : (
              <Button
                variant="ghost"
                className="h-8 w-full justify-start text-sm"
                onClick={() => closeMenuThen({ kind: "settings", section: "notifications" })}
              >
                Notifications
              </Button>
            )}
            <Button
              variant="ghost"
              className="h-8 w-full justify-start text-sm"
              onClick={() => closeMenuThen({ kind: "settings", section: "accounts" })}
            >
              Accounts
            </Button>
            {shown !== undefined && canAddAccount ? (
              <Button
                variant="ghost"
                className="h-8 w-full justify-start text-sm"
                onClick={() => closeMenuThen({ kind: "add-account" })}
              >
                Add account
              </Button>
            ) : null}
            {canCheckForUpdates ? (
              <Button
                variant="ghost"
                className="h-8 w-full justify-start text-sm"
                onClick={() => closeMenuThen({ kind: "check-for-updates" })}
              >
                Check for updates…
              </Button>
            ) : null}
          </div>

          {shown === undefined ? null : (
            <>
              <Separator />
              <Button
                variant="ghost"
                className="h-8 w-full justify-start text-sm"
                onClick={() => closeMenuThen({ kind: "sign-out", account: shown })}
              >
                {signOutActionOf(shown)}
              </Button>
            </>
          )}
        </PopoverContent>
      </Popover>

      <AlertDialog open={restarter.asking} onOpenChange={restarter.setAsking}>
        <RestartQuestion restart={restarter.restart} />
      </AlertDialog>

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

/**
 * Settings' Accounts section: every account on this computer with its
 * status, Sign out for each, then Check again and Add account.
 *
 * Signing out, or removing a signed-out account, deletes the messages it
 * has not sent yet (`unsentCounts`, from the messages view): then Sign out
 * and Remove ask first, saying how many; when the main process could not
 * read an account's unsent messages (`uncheckedAccounts`), they ask
 * anyway, saying it could not check. A row also says how many
 * messages wait for a new sign-in, and opens "Messages not sent" for
 * those whose channel is gone.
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

  return (
    <div className="flex flex-col gap-4">
      {list.length === 0 ? (
        <p className="text-muted-foreground">No accounts yet.</p>
      ) : (
        <SettingsGroup listLabel="Accounts">
          {list.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              accounts={accounts}
              workspaces={workspaces}
              messages={messages}
              canSwitch={canSwitch}
              isActive={account.id === activeAccountId}
              unsent={unsentCountOf(unsentCounts, account.id)}
              unchecked={messages.view?.uncheckedAccounts.includes(account.id) ?? false}
              waiting={waitingCountOf(unsentCounts, account.id)}
            />
          ))}
        </SettingsGroup>
      )}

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
        <Button
          disabled={view === undefined || view.server === "none" || signInWaiting}
          onClick={() => accounts.act(() => window.zeke.startSignIn())}
        >
          Add account
        </Button>
      </div>
    </div>
  );
}

/** A signed-out account has nothing to end on the server; it is only forgotten. */
function signOutActionOf(account: Account) {
  return account.status === "signed-out" ? "Remove" : "Sign out";
}

/** Asks before signing out deletes messages not sent, for the Accounts rows and the menu. */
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
  workspaces,
  messages,
  canSwitch,
  isActive,
  unsent,
  unchecked,
  waiting,
}: {
  account: Account;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
  /** Whether more than one non-signed-out account exists to switch between. */
  canSwitch: boolean;
  /** Whether this account is currently active in the window. */
  isActive: boolean;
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
  const switchToAccount = () => workspaces.act(() => window.zeke.selectAccount(account.id));
  return (
    <SettingsRow
      element="li"
      title={account.name}
      description={
        <>
          <p className="truncate">{account.email}</p>
          {/* After the server ended the session, what was not sent stays on this computer for a new sign-in. */}
          {signedOut && waiting > 0 ? (
            <p>
              {messagesCount(waiting)} not sent yet. {waiting === 1 ? "It sends" : "They send"}{" "}
              after you sign in again.
            </p>
          ) : null}
          <MessagesNotSentButton
            messages={messages}
            accountId={account.id}
            label="See messages not sent"
          />
        </>
      }
    >
      <span
        className={cn(
          "text-[13px]/[18px]",
          account.status === "unreachable" || signedOut
            ? "text-destructive"
            : "text-muted-foreground",
        )}
      >
        {statusLabel[account.status]}
      </span>
      {canSwitch && !signedOut ? (
        isActive ? (
          <span className="text-[13px]/[18px] font-medium text-foreground">Active</span>
        ) : (
          <Button
            variant="outline"
            aria-label={`Switch to ${account.email}`}
            onClick={switchToAccount}
          >
            Switch
          </Button>
        )
      ) : null}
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
    </SettingsRow>
  );
}
