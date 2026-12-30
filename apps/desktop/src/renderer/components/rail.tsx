import type { UnreadViewEncoded } from "@zeke/shared";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { canBrowseChannels, canInvitePeople } from "@zeke/shared/workspacePermissions";
import {
  CircleHelpIcon,
  HouseIcon,
  InboxIcon,
  type LucideIcon,
  MessagesSquareIcon,
  SettingsIcon,
  ShapesIcon,
  UserPlusIcon,
} from "lucide-react";
import { type ComponentType, useContext, useState } from "react";
import { CreateChannelContext } from "../lib/createChannel.ts";
import { isInHome } from "../lib/navigationHistory.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { AppearanceController } from "../lib/useAppearance.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { NotificationSettingsController } from "../lib/useNotificationSettings.ts";
import {
  type SettingsController,
  settingsShortcutKeys,
  settingsShortcutLabel,
} from "../lib/useSettings.ts";
import type { HelpController } from "../lib/useWindowOverlay.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { StudioSplitIcon } from "./studio/studio-split-icon.tsx";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { AccountMenu } from "./accounts.tsx";
import { Badge } from "./ui/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { QuickCreateMenu, WorkspaceMenu } from "./workspace-menu.tsx";
import { CreateWorkspaceDialog } from "./workspaces.tsx";

/**
 * The 60-pixel place rail on the far left, under the title bar: the
 * workspace on screen with its menu on top, then the places of that
 * workspace (Home, DMs, Inbox, Spaces, and Invite for who may
 * invite), and at the foot the "+" that creates a channel, browses the
 * channels, or creates or joins a workspace, Settings, and the account menu.
 * Inbox carries a count of its unread items, none at 0. A place closes Settings, as every move in
 * the workspace does (`useWorkspacePage`).
 */
export function Rail({
  accounts,
  workspaces,
  messages,
  pages,
  settings,
  help,
  updates,
  appearance,
  notificationSettings,
  unread,
  inboxUnread,
  onJoinWithCode,
  onWorkspaceChosen,
  onDocsAgain,
}: {
  accounts: AccountsController;
  /** For the unsent messages, which signing out deletes, and "Messages not sent". */
  messages: MessagesController;
  workspaces: WorkspacesController;
  pages: WorkspacePageController;
  /** Settings, which the menus open and a place closes. */
  settings: SettingsController;
  /** In-app Help Center & Knowledge Base. */
  help: HelpController;
  /** Whether an update is ready or available, which the account menu shows and can restart into. */
  updates: UpdatesController;
  /** The theme and font choices, which the account menu's Theme and Font change. */
  appearance: AppearanceController;
  /** The accounts' notification settings, for the account menu's Pause and the avatar's moon. */
  notificationSettings: NotificationSettingsController;
  /** Which workspaces have unread messages, for the workspace button's dot. */
  unread: UnreadViewEncoded | undefined;
  /** How many items of the workspace's Inbox are unread, for Inbox's badge. */
  inboxUnread: number;
  onJoinWithCode: () => void;
  /** Ends the fresh-sign-in launcher when a workspace is picked or created from the rail. */
  onWorkspaceChosen?: () => void;
  /** Spaces chosen while Spaces is on screen: back to its own page, out of a doc or a Space. */
  onDocsAgain: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const studioEnabled = useStudioStore((s) => s.enabled);
  const studioPendingApprovals = useStudioStore((s) => s.pendingApprovals.length);
  const selected = findSelectedEntry(workspaces.view);
  const createWorkspace = () => setCreating(true);
  const canInvite = selected !== undefined && canInvitePeople(selected.workspace.role);
  // The channel items are for the workspace on screen, and only for who may.
  const openCreateChannel = useContext(CreateChannelContext);
  return (
    <aside
      aria-label="Zeke"
      className="flex w-[60px] shrink-0 flex-col items-center justify-between gap-3.5 border-r border-sidebar-border bg-rail pt-3 pb-3.5"
    >
      <div className="flex min-h-0 flex-col items-center gap-3.5">
        <WorkspaceMenu
          accounts={accounts}
          workspaces={workspaces}
          pages={pages}
          settings={settings}
          unread={unread}
          onCreateWorkspace={createWorkspace}
          onJoinWithCode={onJoinWithCode}
          onPick={() => onWorkspaceChosen?.()}
        />
        {selected === undefined ? null : (
          <nav aria-label="Places" className="min-h-0 overflow-y-auto">
            <ul className="flex flex-col items-center gap-1.5">
              <RailPlace
                icon={HouseIcon}
                label="Home"
                active={isInHome(pages.place)}
                onClick={() => pages.go("home")}
              />
              <RailPlace
                icon={MessagesSquareIcon}
                label="DMs"
                active={pages.place === "dms"}
                onClick={() => pages.go("dms")}
              />
              <RailPlace
                icon={InboxIcon}
                label="Inbox"
                active={pages.place === "inbox"}
                badge={{
                  count: inboxUnread,
                  words: unreadCountWords(inboxUnread, "unread item", "unread items"),
                }}
                onClick={() => pages.go("inbox")}
              />
              <RailPlace
                icon={ShapesIcon}
                label="Spaces"
                active={pages.place === "docs"}
                onClick={() => {
                  if (pages.page === "docs" && settings.section === undefined && !help.isOpen) {
                    onDocsAgain();
                  }
                  pages.go("docs");
                }}
              />
              {studioEnabled ? (
                <RailPlace
                  icon={StudioSplitIcon}
                  label="Studio"
                  active={pages.place === "studio"}
                  badge={{
                    count: studioPendingApprovals,
                    words: unreadCountWords(
                      studioPendingApprovals,
                      "pending approval",
                      "pending approvals",
                    ),
                  }}
                  onClick={() => pages.go("studio")}
                />
              ) : null}
              {canInvite ? (
                <RailPlace
                  icon={UserPlusIcon}
                  label="Invite"
                  active={pages.page === "invite"}
                  onClick={() => pages.go("invite")}
                />
              ) : null}
            </ul>
          </nav>
        )}
      </div>
      <div className="flex flex-col items-center gap-2.5">
        <QuickCreateMenu
          accounts={accounts}
          onCreateWorkspace={createWorkspace}
          onJoinWithCode={onJoinWithCode}
          onCreateChannel={
            selected === undefined || openCreateChannel === null
              ? undefined
              : () => openCreateChannel()
          }
          onBrowseChannels={
            selected !== undefined && canBrowseChannels(selected.workspace.role)
              ? () => pages.go("browse-channels")
              : undefined
          }
        />
        <RailHelpButton help={help} />
        <RailSettingsButton settings={settings} />
        <AccountMenu
          accounts={accounts}
          workspaces={workspaces}
          messages={messages}
          settings={settings}
          help={help}
          updates={updates}
          appearance={appearance}
          notificationSettings={notificationSettings}
        />
      </div>
      <CreateWorkspaceDialog
        accounts={accounts}
        workspaces={workspaces}
        open={creating}
        onOpenChange={setCreating}
        onCreated={onWorkspaceChosen}
      />
    </aside>
  );
}

const railPlaceClass = (active: boolean) =>
  cn(
    "relative flex w-[52px] flex-col items-center justify-center gap-[3px] rounded-lg py-1.5 text-2xs",
    // Its letters stand far apart: "Settings" would not fit the 52.
    "opendyslexic:tracking-[-0.15em]",
    "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
    active
      ? "bg-sidebar-accent font-semibold text-sidebar-foreground"
      : "font-medium text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
  );

/**
 * One place of the rail: its icon over its short name, 52 wide, with a
 * count on the icon's corner when `badge` counts above 0 (its words for
 * screen readers in `badge.words`).
 */
type RailIcon = ComponentType<{
  readonly className?: string;
  readonly strokeWidth?: number;
  readonly "aria-hidden"?: "true";
}>;

function RailPlace({
  icon: Icon,
  label,
  active,
  badge,
  onClick,
}: {
  icon: LucideIcon | RailIcon;
  label: string;
  active: boolean;
  badge?: { readonly count: number; readonly words: string };
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        aria-current={active ? "page" : undefined}
        onClick={onClick}
        className={railPlaceClass(active)}
      >
        <Icon aria-hidden="true" className="size-[17px]" strokeWidth={1.75} />
        {label}
        {badge !== undefined && badge.count > 0 ? (
          <>
            <Badge
              variant="count"
              aria-hidden="true"
              data-rail-count=""
              className="absolute top-0.5 left-[calc(50%+2px)] ring-2 ring-rail"
            >
              {unreadCountLabel(badge.count)}
            </Badge>
            <span className="sr-only">, {badge.words}</span>
          </>
        ) : null}
      </button>
    </li>
  );
}

function RailHelpButton({ help }: { help: HelpController }) {
  const open = help.isOpen;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-current={open ? "page" : undefined}
            onClick={() => {
              if (!open) {
                help.open();
              }
            }}
            className={railPlaceClass(open)}
          />
        }
      >
        <CircleHelpIcon aria-hidden="true" className="size-[17px]" strokeWidth={1.75} />
        Help
      </TooltipTrigger>
      <TooltipContent side="right">Help &amp; support</TooltipContent>
    </Tooltip>
  );
}

/**
 * Settings at the rail's foot: the gear over its name, shown as the place
 * on screen while Settings is open. It opens General, and never toggles,
 * as ⌘, (Ctrl+, elsewhere) does; while Settings is open it leaves the
 * section on screen. The account menu's avatar below already carries the
 * update dot, so this carries none.
 */
function RailSettingsButton({ settings }: { settings: SettingsController }) {
  const open = settings.section !== undefined;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-current={open ? "page" : undefined}
            aria-keyshortcuts={settingsShortcutKeys()}
            onClick={() => {
              if (!open) {
                settings.open("general");
              }
            }}
            className={railPlaceClass(open)}
          />
        }
      >
        <SettingsIcon aria-hidden="true" className="size-[17px]" strokeWidth={1.75} />
        Settings
      </TooltipTrigger>
      <TooltipContent side="right">{`Settings · ${settingsShortcutLabel()}`}</TooltipContent>
    </Tooltip>
  );
}
