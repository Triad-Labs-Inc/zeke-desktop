import type { FontChoice, ThemeChoice } from "@zeke/shared";
import { activePauseOf } from "@zeke/shared/notifySettings";
import { CheckIcon, PlusIcon, SettingsIcon, UsersIcon } from "lucide-react";
import { fontChoices, fontLabels } from "../../fontChoice.ts";
import { roleName } from "../lib/roles.ts";
import type { SettingsSection } from "../lib/settingsSections.ts";
import { updateBadgeOf, updateTitleOf } from "../lib/updates.ts";
import { type Account, type AccountsController, shownAccountOf } from "../lib/useAccounts.ts";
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
import type { HelpController } from "../lib/useWindowOverlay.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { afterStudioSaves, signOutAfterStudioSaves } from "../lib/studioWorkspaceSwitch.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { AccountPauseItems, PausedBadge } from "./account-pause.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { RestartQuestion, useRestartToUpdate } from "./restart-to-update.tsx";
import { signOutActionOf, useSignOutConfirm } from "./sign-out-confirm.tsx";
import { AlertDialog } from "./ui/alert-dialog.tsx";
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

/**
 * The rail's account menu: the button at its foot, with the active
 * account's initial (else the first signed-in account), and the menu it
 * opens. The menu stays short whatever the number of accounts: it shows
 * the account on screen, then Notifications (while that account is not
 * signed out) with its quick Pause notifications, or Resume while paused
 * (`AccountPauseItems`, once its settings have loaded), Theme and
 * Font (a submenu each), Settings with its shortcut, and
 * Check for updates… (only in a copy that updates itself). Every account
 * sits one level down, in the Switch account submenu, which the pointer or
 * the arrow key opens: each account with the active one checked, then Add
 * another Google account and Manage accounts (Settings › Accounts). Sign out ends that account ("Remove"
 * once it is signed out, as in Settings), asking first about messages not
 * sent. With no account at all, an Accounts row takes Switch account's
 * place. While an update is ready, a row on top says so and restarts
 * (asking first about what it would lose, as everywhere); while one is
 * available, the row opens Settings at Updates. Either way the button
 * carries the ink dot, and its tooltip, which describes it, says why.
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
  help,
  updates,
  appearance,
  notificationSettings,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  messages: MessagesController;
  settings: SettingsController;
  help: HelpController;
  updates: UpdatesController;
  appearance: AppearanceController;
  /** The accounts' notification settings, for Pause notifications and the moon. */
  notificationSettings: NotificationSettingsController;
}) {
  const afterMenu = useAfterMenuClose();
  const restarter = useRestartToUpdate(updates, messages.drafts);
  const updateBadge = updateBadgeOf(updates.view);
  const updateTitle = updateTitleOf(updates.view);
  // A copy that does not update itself offers no check, as the Mac menu does not.
  const canCheckForUpdates = updates.view !== undefined && updates.view.status !== "unavailable";

  const list = accounts.view?.accounts ?? [];
  const switchable = list.filter((account) => account.status !== "signed-out");
  const selected = findSelectedEntry(workspaces.view);
  const shown = shownAccountOf(accounts.view, workspaces.view);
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
  const font = appearance.view?.font ?? "default";

  /**
   * Signs `account` out from the menu. Nothing of the menu is on screen by
   * then, so a problem (no answer, or a notice such as "could not be
   * saved") opens Settings at Accounts, which shows the notice.
   */
  const signOutFromMenu = async (account: Account) => {
    const view = await accounts.act(() => signOutAfterStudioSaves(account.id));
    if (view === undefined || view.notice !== null) {
      settings.open("accounts");
    }
    return view;
  };
  const signOutConfirm = useSignOutConfirm(messages, signOutFromMenu, list);

  const openSettings = (section: SettingsSection) => () => settings.open(section);
  const openHelp = () => help.open();
  const switchAccount = (accountId: string) => () => {
    settings.close();
    void workspaces.act(() => afterStudioSaves(() => window.zeke.selectAccount(accountId)));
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
    void signOutConfirm.signOut(account);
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
                    className="relative rounded-full hover:bg-sidebar-accent"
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
              <UpdateDot className="absolute -right-px -bottom-px ring-2 ring-rail" />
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
                <span className="rounded-sm border border-border px-1.5 text-xs font-medium">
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
                  <p className="truncate text-sm font-semibold">{shown.name}</p>
                  {workspace === undefined ? (
                    <p className="truncate text-xs text-muted-foreground">{shown.email}</p>
                  ) : (
                    <p className="truncate text-xs text-muted-foreground">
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
              Theme
              <span className="ml-auto min-w-0 truncate pl-4 text-xs text-muted-foreground">
                {themeLabels[theme]}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="Theme" className="min-w-40">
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
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              Font
              <span className="ml-auto min-w-0 truncate pl-4 text-xs text-muted-foreground">
                {fontLabels[font]}
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="Font" className="min-w-40">
              <DropdownMenuRadioGroup<FontChoice>
                value={font}
                onValueChange={(value) => {
                  void appearance.act(() => window.zeke.setFont(value));
                }}
              >
                {fontChoices.map((choice) => (
                  <DropdownMenuRadioItem key={choice} value={choice} closeOnSelect>
                    {fontLabels[choice]}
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
          <DropdownMenuItem onSelect={() => afterMenu.afterClose(openHelp)}>
            Help &amp; support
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
                <span className="ml-auto pl-4 text-xs text-muted-foreground">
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
                          <span className="block truncate text-xs text-muted-foreground">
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

      <AlertDialog open={restarter.losing !== null} onOpenChange={restarter.stopAsking}>
        <RestartQuestion restarter={restarter} />
      </AlertDialog>

      {signOutConfirm.dialog}
    </>
  );
}
