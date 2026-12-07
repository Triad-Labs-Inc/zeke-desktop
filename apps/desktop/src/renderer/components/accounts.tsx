import type { AccountsViewEncoded, ThemeChoice } from "@zeke/shared";
import { CheckIcon, PlusIcon, SettingsIcon, UsersIcon } from "lucide-react";
import { activePauseOf } from "@zeke/shared/notifySettings";
import { messagesCount } from "@zeke/shared/unsentMessages";
import { useState } from "react";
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
import { type AppearanceController, themeLabels } from "../lib/useAppearance.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { type NotificationSettingsController, settingsOf } from "../lib/useNotificationSettings.ts";
import { useNow } from "../lib/useNow.ts";
import {
  type SettingsController,
  settingsShortcutKeys,
  settingsShortcutLabel,
} from "../lib/useSettings.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { activeAccountIdOf, findSelectedEntry } from "../lib/workspaces.ts";
import { AccountPauseItems, PausedBadge } from "./account-pause.tsx";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { UpdateDot } from "./update-dot.tsx";

type Account = AccountsViewEncoded["accounts"][number];

const statusLabel: Record<Account["status"], string> = {
  "signed-in": "Signed in",
  checking: "Checking…",
  unreachable: "Server not reachable",
  "signed-out": "Signed out",
};

/**
 * The rail's account menu: the button at its foot, with the active
 * account's initial (else the first signed-in account), and the menu it
 * opens. The menu stays short whatever the number of accounts: it shows
 * the account on screen, then Notifications (while that account is not
 * signed out) with its quick Pause notifications, or Resume while paused
 * (`AccountPauseItems`, once its settings have loaded), Appearance (a
 * submenu of System, Light and Dark), Settings with its shortcut, and
 * Check for updates… (only in a copy that updates itself). Every account
 * sits one level down, in the Switch account submenu, which the pointer or
 * the arrow key opens: each account with the active one checked, then Add
 * another Google account and Manage accounts (Settings › Accounts). Sign out ends that account ("Remove"
 * once it is signed out, as in Settings), asking first about messages not
 * sent. With no account at all, an Accounts row takes Switch account's
 * place. While an update is ready, a row on top says so and restarts
 * (asking first about text not sent, as everywhere); while one is
 * available, the row opens Settings at Updates. Either way the button
 * carries the clay dot, and its tooltip, which describes it, says why.
 * While the account's notifications are paused, the button carries a
 * quiet moon on its top corner and the tooltip says "Notifications paused".
 *
 * Each row closes the menu first and acts only once it has finished
 * closing (`onOpenChangeComplete`), so focus has gone back to the button
 * before Settings or a confirmation takes it, and can return there after.
 */
export function AccountMenu({
  accounts,
  workspaces,
  messages,
  settings,
  updates,
  appearance,
  notificationSettings,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
  settings: SettingsController;
  updates: UpdatesController;
  appearance: AppearanceController;
  /** The accounts' notification settings, for Pause notifications and the moon. */
  notificationSettings: NotificationSettingsController;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Kept after the confirmation closes, so its text stays while it animates out.
  const [confirming, setConfirming] = useState<Account>();
  const afterMenu = useAfterMenuClose();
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
  // Read again every 30 seconds, so a pause that ends takes its moon away.
  const now = useNow(30_000);
  const shownSettings =
    shown === undefined || shown.status === "signed-out"
      ? undefined
      : settingsOf(notificationSettings, shown.id);
  const pausedUntil = activePauseOf(
    shownSettings?.status === "loaded" ? shownSettings.pausedUntil : null,
    now,
  );
  const paused = pausedUntil !== null;
  const tooltip = [
    "Account menu",
    ...(updateBadge === null ? [] : [updateBadge]),
    ...(paused ? ["Notifications paused"] : []),
  ].join(" · ");
  const canAddAccount =
    accounts.view !== undefined &&
    accounts.view.server !== "none" &&
    accounts.view.signIn === "idle";
  const theme = appearance.view?.theme ?? "system";
  const unsentCounts = messages.view?.unsentCounts;
  const needsConfirm = (account: Account) =>
    unsentCountOf(unsentCounts, account.id) > 0 ||
    (messages.view?.uncheckedAccounts.includes(account.id) ?? false);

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

  const openSettings = (section: SettingsSection) => () => settings.open(section);
  const switchAccount = (accountId: string) => () => {
    settings.close();
    void workspaces.act(() => window.zeke.selectAccount(accountId));
  };
  const addAccount = () => {
    settings.open("accounts");
    void accounts.act(() => window.zeke.startSignIn());
  };
  const checkForUpdates = () => {
    settings.open("updates");
    void updates.act(() => window.zeke.checkForUpdates());
  };
  const signOut = (account: Account) => () => {
    if (needsConfirm(account)) {
      setConfirming(account);
      setConfirmOpen(true);
    } else {
      void signOutFromMenu(account);
    }
  };

  return (
    <>
      <DropdownMenu
        onOpenChange={afterMenu.onOpenChange}
        onOpenChangeComplete={afterMenu.onOpenChangeComplete}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={afterMenu.trigger}
                    variant="ghost"
                    size="icon"
                    className="relative size-[30px] rounded-full hover:bg-sidebar-accent"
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
              <UpdateDot className="absolute -right-px -bottom-px ring-2 ring-sidebar" />
            )}
            {paused ? <PausedBadge /> : null}
          </TooltipTrigger>
          {/* The tooltip describes the button, so its words reach screen readers too. */}
          <TooltipContent side="right">{tooltip}</TooltipContent>
        </Tooltip>

        <DropdownMenuContent
          aria-label="Account menu"
          side="right"
          align="end"
          className="w-60 p-1.5"
        >
          {updateTitle === null ? null : (
            <>
              <DropdownMenuItem
                label={updateTitle}
                onSelect={() =>
                  afterMenu.afterClose(
                    updates.view?.status === "ready" ? restarter.request : openSettings("updates"),
                  )
                }
              >
                <UpdateDot />
                <span className="min-w-0 flex-1 truncate">{updateTitle}</span>
                <span className="rounded-sm border border-border px-1.5 text-xs/[18px] font-medium">
                  {updates.view?.status === "ready" ? "Restart" : "View"}
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}

          {shown === undefined ? null : (
            <>
              <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-2">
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
              <DropdownMenuSeparator />
            </>
          )}

          {shown === undefined || shown.status === "signed-out" ? null : (
            <DropdownMenuItem onSelect={() => afterMenu.afterClose(openSettings("notifications"))}>
              Notifications
            </DropdownMenuItem>
          )}
          {shownSettings?.status === "loaded" ? (
            <AccountPauseItems
              controller={notificationSettings}
              settings={shownSettings}
              pausedUntil={pausedUntil}
              now={now}
            />
          ) : null}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              Appearance
              <span className="ml-auto pl-4 text-xs/[18px] text-muted-foreground">
                {themeLabels[theme]}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="Appearance" className="w-40">
              <DropdownMenuRadioGroup<ThemeChoice>
                value={theme}
                onValueChange={(value) => {
                  void appearance.act(() => window.zeke.setTheme(value));
                }}
              >
                {(["system", "light", "dark"] as const).map((choice) => (
                  <DropdownMenuRadioItem key={choice} value={choice} closeOnSelect>
                    {themeLabels[choice]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            label="Settings"
            aria-keyshortcuts={settingsShortcutKeys()}
            onSelect={() => afterMenu.afterClose(openSettings("general"))}
          >
            Settings
            <DropdownMenuShortcut>{settingsShortcutLabel()}</DropdownMenuShortcut>
          </DropdownMenuItem>
          {canCheckForUpdates ? (
            <DropdownMenuItem onSelect={() => afterMenu.afterClose(checkForUpdates)}>
              Check for updates…
            </DropdownMenuItem>
          ) : null}

          <DropdownMenuSeparator />
          {list.length === 0 ? (
            <DropdownMenuItem onSelect={() => afterMenu.afterClose(openSettings("accounts"))}>
              Accounts
            </DropdownMenuItem>
          ) : (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                Switch account
                <span className="ml-auto pl-4 text-xs/[18px] text-muted-foreground">
                  {switchable.length}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent aria-label="Switch account" className="w-68 p-1.5">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Accounts</DropdownMenuLabel>
                  {list.map((account) => {
                    const isActive = account.id === shown?.id;
                    const signedOut = account.status === "signed-out";
                    return (
                      <DropdownMenuItem
                        key={account.id}
                        label={account.email}
                        disabled={signedOut}
                        aria-current={isActive ? "true" : undefined}
                        className="gap-2.5 py-1.5"
                        onSelect={() => {
                          if (!isActive) {
                            afterMenu.afterClose(switchAccount(account.id));
                          }
                        }}
                      >
                        <InitialAvatar userId={account.id} name={account.name} size="sm" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{account.email}</span>
                          <span className="block truncate text-xs/4 text-muted-foreground">
                            {signedOut ? "Signed out" : account.name}
                          </span>
                        </span>
                        {isActive ? (
                          <CheckIcon aria-hidden="true" className="text-foreground" />
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                {canAddAccount ? (
                  <DropdownMenuItem onSelect={() => afterMenu.afterClose(addAccount)}>
                    <PlusIcon aria-hidden="true" className="text-muted-foreground" />
                    Add another Google account
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={() => afterMenu.afterClose(openSettings("accounts"))}>
                  <SettingsIcon aria-hidden="true" className="text-muted-foreground" />
                  Manage accounts
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {shown === undefined ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => afterMenu.afterClose(signOut(shown))}>
                {signOutActionOf(shown)}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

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
