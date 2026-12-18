import type { UnreadViewEncoded } from "@zeke/shared";
import { canInvitePeople } from "@zeke/shared/workspacePermissions";
import {
  CheckIcon,
  ChevronDownIcon,
  CompassIcon,
  HashIcon,
  LayoutGridIcon,
  LinkIcon,
  PlusIcon,
  SettingsIcon,
  UserPlusIcon,
  UsersRoundIcon,
} from "lucide-react";
import { firstWorkspaceSectionFor } from "../lib/settingsSections.ts";
import { type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import { hasUnreadIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { type AccountWorkspace, allWorkspaces, findSelectedEntry } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { selectWorkspaceAfterStudioSaves } from "../lib/studioWorkspaceSwitch.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { WorkspaceAvatar, workspaceIconSrc } from "./workspace-avatar.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

/**
 * The top of the rail: the workspace on screen, as its picture or
 * initial, and the menu it opens. A clay dot at its corner says another
 * workspace of the active account has unread messages; the one on screen
 * never counts, since its sidebar shows what is unread, and no other
 * account's workspace ever does (`allWorkspaces` lists the active
 * account's alone).
 *
 * The menu: the workspace and the account it is reached through,
 * Workspace settings, Invite teammates (for who may invite) and Members,
 * then Switch workspace, a submenu of the active account's workspaces
 * with the one on screen checked, then Create a workspace and Join with
 * a code. With no workspace on screen it is the Zeke mark alone.
 */
export function WorkspaceMenu({
  accounts,
  workspaces,
  pages,
  settings,
  unread,
  onCreateWorkspace,
  onJoinWithCode,
  onPick,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
  settings: SettingsController;
  unread: UnreadViewEncoded | undefined;
  /** Create a workspace, once the menu has closed. */
  onCreateWorkspace: () => void;
  /** Join with a code, once the menu has closed. */
  onJoinWithCode: () => void;
  /** Called when a workspace is picked, before it is shown; ends the fresh-sign-in launcher. */
  onPick: () => void;
}) {
  const entries = allWorkspaces(workspaces.view);
  const selected = findSelectedEntry(workspaces.view);
  const afterMenu = useAfterMenuClose();
  if (selected === undefined) {
    return <ZekeMark className="size-9 shrink-0" />;
  }
  const isSelected = (entry: AccountWorkspace) =>
    entry.accountId === selected.accountId && entry.workspace.id === selected.workspace.id;
  const hasUnread = (entry: AccountWorkspace) =>
    hasUnreadIn(unread, { accountId: entry.accountId, workspaceId: entry.workspace.id });
  const unreadElsewhere = entries.some((entry) => !isSelected(entry) && hasUnread(entry));
  const email = accounts.view?.accounts.find((account) => account.id === selected.accountId)?.email;
  const iconOf = (entry: AccountWorkspace) =>
    workspaceIconSrc(accounts.view, entry.accountId, entry.workspace);
  const canInvite = canInvitePeople(selected.workspace.role);
  const openWorkspaceSettings = () =>
    settings.open(firstWorkspaceSectionFor(selected.workspace.role) ?? "general");
  const pick = (entry: AccountWorkspace) => {
    onPick();
    if (isSelected(entry)) {
      // Picking the workspace on screen goes back to its Home.
      pages.go("home");
      return;
    }
    // Another workspace is no move of this one's pages: Settings closes here.
    settings.close();
    void workspaces.act(() => selectWorkspaceAfterStudioSaves(entry.accountId, entry.workspace.id));
  };
  const canCreate = hasUsableAccount(accounts.view);

  return (
    <DropdownMenu
      onOpenChange={afterMenu.onOpenChange}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  ref={afterMenu.trigger}
                  type="button"
                  aria-label="Workspace menu"
                  className="relative size-9 shrink-0 rounded-[9px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                />
              }
            />
          }
        >
          <WorkspaceAvatar
            name={selected.workspace.name}
            src={iconOf(selected)}
            className="size-9 rounded-[9px] bg-sidebar-primary text-sidebar-primary-foreground shadow-[inset_0_0_0_1px_rgb(0_0_0/0.08)]"
          />
          {unreadElsewhere ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-[3px] -right-[3px] size-[9px] rounded-full border-2 border-sidebar bg-clay"
            />
          ) : null}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -right-[3px] -bottom-[3px] flex size-3.5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground"
          >
            <ChevronDownIcon className="size-2" strokeWidth={2.6} />
          </span>
        </TooltipTrigger>
        {/* The tooltip describes the button, so its words reach screen readers too. */}
        <TooltipContent side="right">
          {unreadElsewhere
            ? `${selected.workspace.name} · Unread in another workspace`
            : selected.workspace.name}
        </TooltipContent>
      </Tooltip>

      <DropdownMenuContent
        aria-label="Workspace menu"
        side="right"
        align="start"
        className="w-64 p-1.5"
      >
        <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-2">
          <WorkspaceAvatar
            name={selected.workspace.name}
            src={iconOf(selected)}
            className="size-8 rounded-lg font-display text-sm/5 font-bold"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm/5 font-semibold">{selected.workspace.name}</p>
            {email === undefined ? null : (
              <p className="truncate text-xs/4 text-muted-foreground">{email}</p>
            )}
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => afterMenu.afterClose(openWorkspaceSettings)}>
          <SettingsIcon aria-hidden="true" className="text-muted-foreground" />
          Workspace settings
        </DropdownMenuItem>
        {canInvite ? (
          <DropdownMenuItem onSelect={() => pages.go("invite")}>
            <UserPlusIcon aria-hidden="true" className="text-muted-foreground" />
            Invite teammates
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={() => pages.go("members")}>
          <UsersRoundIcon aria-hidden="true" className="text-muted-foreground" />
          Members
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <LayoutGridIcon aria-hidden="true" className="text-muted-foreground" />
            Switch workspace
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="Workspaces" className="w-68 p-1.5">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="truncate font-mono text-[10px]/4">
                {email === undefined ? "Workspaces" : `Workspaces · ${email}`}
              </DropdownMenuLabel>
              {entries.map((entry) => {
                const current = isSelected(entry);
                const showsDot = !current && hasUnread(entry);
                return (
                  <DropdownMenuItem
                    key={`${entry.accountId}/${entry.workspace.id}`}
                    label={entry.workspace.name}
                    aria-current={current ? "true" : undefined}
                    aria-label={
                      showsDot ? `${entry.workspace.name}, unread messages` : entry.workspace.name
                    }
                    className="gap-2.5 py-1.5"
                    onSelect={() => pick(entry)}
                  >
                    <WorkspaceAvatar
                      name={entry.workspace.name}
                      src={iconOf(entry)}
                      className="size-6 rounded-md text-xs/4 font-bold"
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {entry.workspace.name}
                    </span>
                    {entry.workspace.role === "guest" ? (
                      <span className="rounded-sm border border-border px-1.5 text-[11px]/4 text-muted-foreground">
                        Guest
                      </span>
                    ) : null}
                    {showsDot ? (
                      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-clay" />
                    ) : null}
                    {current ? <CheckIcon aria-hidden="true" className="text-foreground" /> : null}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {canCreate ? (
          <>
            <DropdownMenuSeparator />
            <CreateAndJoinItems
              onCreateWorkspace={() => afterMenu.afterClose(onCreateWorkspace)}
              onJoinWithCode={() => afterMenu.afterClose(onJoinWithCode)}
            />
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CreateAndJoinItems({
  onCreateWorkspace,
  onJoinWithCode,
}: {
  onCreateWorkspace: () => void;
  onJoinWithCode: () => void;
}) {
  return (
    <>
      <DropdownMenuItem onSelect={onCreateWorkspace}>
        <PlusIcon aria-hidden="true" className="text-muted-foreground" />
        Create a workspace
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={onJoinWithCode}>
        <LinkIcon aria-hidden="true" className="text-muted-foreground" />
        Join with a code
      </DropdownMenuItem>
    </>
  );
}

/**
 * The rail's "+" at its foot: Create a channel and Browse channels for the
 * workspace on screen (each for who may), then Create a workspace and Join
 * with a code, in a small menu. Shown while any account has a sign-in, even one the
 * server is checking again, so it does not come and go with each check.
 */
export function QuickCreateMenu({
  accounts,
  onCreateWorkspace,
  onJoinWithCode,
  onCreateChannel,
  onBrowseChannels,
}: {
  accounts: AccountsController;
  /** Create a workspace, once the menu has closed. */
  onCreateWorkspace: () => void;
  /** Join with a code, once the menu has closed. */
  onJoinWithCode: () => void;
  /** Create a channel in the workspace on screen; left out for who may not, or with none on screen. */
  onCreateChannel?: (() => void) | undefined;
  /** Browse the workspace's channels; left out for who may not, or with none on screen. */
  onBrowseChannels?: (() => void) | undefined;
}) {
  const afterMenu = useAfterMenuClose();
  if (!hasUsableAccount(accounts.view)) {
    return null;
  }
  return (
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
                  variant="outline"
                  size="icon"
                  aria-label="Create or join"
                  className="size-[30px] shrink-0 rounded-full bg-background text-muted-foreground"
                />
              }
            />
          }
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent side="right">Create or join</TooltipContent>
      </Tooltip>
      <DropdownMenuContent side="right" align="end" className="w-56">
        {onCreateChannel === undefined && onBrowseChannels === undefined ? null : (
          <>
            {onCreateChannel === undefined ? null : (
              <DropdownMenuItem onSelect={() => afterMenu.afterClose(onCreateChannel)}>
                <HashIcon aria-hidden="true" className="text-muted-foreground" />
                Create a channel
              </DropdownMenuItem>
            )}
            {onBrowseChannels === undefined ? null : (
              <DropdownMenuItem onSelect={() => afterMenu.afterClose(onBrowseChannels)}>
                <CompassIcon aria-hidden="true" className="text-muted-foreground" />
                Browse channels
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
          </>
        )}
        <CreateAndJoinItems
          onCreateWorkspace={() => afterMenu.afterClose(onCreateWorkspace)}
          onJoinWithCode={() => afterMenu.afterClose(onJoinWithCode)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
