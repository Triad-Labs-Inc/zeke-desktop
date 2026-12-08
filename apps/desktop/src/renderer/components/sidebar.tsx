import type { FollowedThreadsViewEncoded, LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import {
  canBrowseChannels,
  canCreateChannels,
  canHideConversation,
} from "@zeke/shared/workspacePermissions";
import {
  ChevronRightIcon,
  EllipsisIcon,
  ListFilterIcon,
  UsersRoundIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, type RefObject, useId, useRef } from "react";
import { followedThreadsOf } from "../lib/useFollowedThreads.ts";
import type { MainProcessView } from "../lib/useMainProcessView.ts";
import { isConversation } from "../lib/conversations.ts";
import { useSidebarPreferences, type SidebarPreferences } from "../lib/sidebarPreferences.ts";
import {
  type RowUnread,
  type SidebarFilter,
  type SidebarSection,
  type SidebarSectionKey,
  sidebarSections,
} from "../lib/sidebarSections.ts";
import {
  type ChannelEntry,
  type ChannelsController,
  channelsOf,
  type WorkspaceChannels,
} from "../lib/useChannels.ts";
import { liveOf, type Presence, presenceOf } from "../lib/useLive.ts";
import { canCreateSharedChannelIn, type SlackController, slackOf } from "../lib/useSlack.ts";
import { rowUnreadsIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { type AccountWorkspace, findSelectedEntry } from "../lib/workspaces.ts";
import { BrowseChannelsButton } from "./channel-browse.tsx";
import { DmsDirectory } from "./dms-directory.tsx";
import { InboxDirectory } from "./inbox-directory.tsx";
import type { InboxController } from "../lib/useInbox.ts";
import type { NotificationSettingsController } from "../lib/useNotificationSettings.ts";
import { ChannelLabel, CreateChannelButton } from "./channels.tsx";
import {
  ConversationLabel,
  HideConversationRowButton,
  NewMessageButton,
} from "./conversations.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { HomeViewSwitch, ThreadsDirectory } from "./threads-directory.tsx";
import { RenameWorkspaceButton } from "./workspaces.tsx";

/**
 * The look of a page in the sidebar: Members, each channel, and the
 * sections of Settings, each 28 high with 2 between them. Hover is lighter
 * than the page on screen, which keeps its own colour while hovered.
 */
export const pageButtonClass = cn(
  "flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-sidebar-foreground hover:not-aria-[current=page]:bg-accent",
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  "aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium",
  "[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
);

/**
 * The sidebar column (`app-shell.tsx`): the workspace's sidebar, or
 * Settings' in its place, then what shows at its foot on every page. Its
 * width is the app shell's (`useSidebarWidth`), which its right edge
 * changes (`SidebarResizer`).
 */
export const sidebarColumnClass =
  "relative flex shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar px-2 py-3.5";

/**
 * The column in the DMs place, where the list of direct messages
 * (`DmsDirectory`) takes the sidebar's place, in Home's Threads view,
 * where the followed threads (`ThreadsDirectory`) do, and in the Inbox
 * (`InboxDirectory`): 320 wide, with no resize and its own padding.
 */
export const directoryColumnClass =
  "relative flex w-80 shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar pb-3.5";

/** The sidebar itself, the workspace's or Settings', filling the column above its foot. */
export const sidebarBodyClass =
  "flex min-h-0 flex-1 flex-col gap-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/** The look of a sidebar section's heading, and of a Settings group's label. */
export const sectionHeadingClass =
  "text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase";

/** What each section of Home is called. */
const sectionTitles: Readonly<Record<SidebarSectionKey, string>> = {
  shared: "Shared channels",
  favorites: "Favorites",
  channels: "Channels",
  directMessages: "Direct messages",
};

/**
 * The workspace's sidebar: the selected workspace's name, with Rename for
 * its owner, then the rail's place. In Home: Chats | Threads, the view
 * menu ("View options") and New message, then Members and four sections
 * that collapse (Shared channels, Favorites, Channels, Direct messages;
 * see `sidebarSections.ts` for what goes where). In DMs, the list of
 * direct messages (`DmsDirectory`) in place of all of it, in the Inbox
 * its items (`InboxDirectory`), and in Home's Threads view, the followed
 * threads (`ThreadsDirectory`). An unread row's name is semibold, and a count shows beside it
 * as `ChannelLabel` and `ConversationLabel` say; a muted one is grey.
 * "Reconnecting…" shows under it, at the column's foot (`SidebarFoot`).
 * When Rename's dialog closes after its button has gone, the sidebar
 * itself takes focus; see
 * `RenameWorkspaceButton` for the rest. `ref` is the sidebar, which also
 * takes the focus when Settings closes and what had it is gone. While
 * Settings is open it stays mounted, `hidden`, so nothing in it is lost.
 */
export function Sidebar({
  ref: sidebar,
  hidden,
  workspaces,
  channels,
  pages,
  live,
  unread,
  slack,
  threads,
  inbox,
  notificationSettings,
}: {
  ref: RefObject<HTMLElement | null>;
  hidden: boolean;
  workspaces: WorkspacesController;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  /** What is unread; `undefined` until the main process answers. */
  unread: UnreadViewEncoded | undefined;
  slack: SlackController;
  /** The followed threads: Home's Threads view, and the dot on its switch. */
  threads: MainProcessView<FollowedThreadsViewEncoded>;
  /** The Inbox, listed in the Inbox place. */
  inbox: InboxController;
  /** The account's notification settings: the Inbox says while they are paused. */
  notificationSettings: NotificationSettingsController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const slackWorkspace =
    selected === undefined
      ? undefined
      : slackOf(slack.view, selected.accountId, selected.workspace.id)?.connection?.workspace;
  const slackConnected = slackWorkspace?.status === "connected";
  const canCreateSharedChannel =
    selected !== undefined && canCreateSharedChannelIn(selected.workspace.role, slackWorkspace);
  const ownedSelection = selected?.workspace.role === "owner" ? selected : undefined;
  if (selected !== undefined && pages.directory === "dms") {
    return (
      <aside
        ref={sidebar}
        hidden={hidden}
        aria-label="Workspace"
        tabIndex={-1}
        className={cn(sidebarBodyClass, "gap-2")}
      >
        <DmsDirectory
          entry={selected}
          channels={channels}
          pages={pages}
          live={live}
          unread={unread}
        />
      </aside>
    );
  }
  if (selected !== undefined && pages.directory === "inbox") {
    return (
      <aside
        ref={sidebar}
        hidden={hidden}
        aria-label="Workspace"
        tabIndex={-1}
        className={cn(sidebarBodyClass, "gap-0")}
      >
        <InboxDirectory
          entry={selected}
          pages={pages}
          inbox={inbox}
          notificationSettings={notificationSettings}
        />
      </aside>
    );
  }
  // Home and its Threads view share one tree, so Chats | Threads stays
  // mounted where it is and keeps the focus as arrow keys switch it.
  const inThreads = selected !== undefined && pages.directory === "threads";
  return (
    <aside
      ref={sidebar}
      hidden={hidden}
      aria-label="Workspace"
      tabIndex={-1}
      className={inThreads ? cn(sidebarBodyClass, "gap-0") : sidebarBodyClass}
    >
      {inThreads ? null : (
        <div className="flex items-center gap-1 px-2">
          {selected === undefined ? (
            <p className="min-w-0 flex-1 text-sidebar-foreground">No workspace yet</p>
          ) : (
            <h2
              title={selected.workspace.name}
              className="min-w-0 flex-1 truncate font-display text-[15px]/5 font-bold text-sidebar-foreground"
            >
              {selected.workspace.name}
            </h2>
          )}
          <RenameWorkspaceButton
            entry={ownedSelection}
            workspaces={workspaces}
            focusWhenGone={() => sidebar.current}
          />
        </div>
      )}
      {selected === undefined ? null : (
        <HomeSidebar
          entry={selected}
          channels={channels}
          pages={pages}
          live={live}
          unread={unread}
          slackConnected={slackConnected}
          canCreateSharedChannel={canCreateSharedChannel}
          threads={threads}
          inThreads={inThreads}
        />
      )}
    </aside>
  );
}

/** What each row of the lists needs besides itself. */
interface RowContext {
  readonly entry: AccountWorkspace;
  readonly channels: ChannelsController;
  readonly pages: WorkspacePageController;
  readonly shown: WorkspaceChannels | undefined;
  readonly unreadOf: (channelId: string) => RowUnread;
  readonly presenceOf: (userId: string) => Presence | undefined;
}

/**
 * One row: a channel or a conversation. Picking it shows it and asks the
 * main process to remember it. A conversation that may be hidden has the
 * hover × beside it (`HideConversationRowButton`).
 */
function SidebarRow({ channel, context }: { channel: ChannelEntry; context: RowContext }) {
  const { entry, pages, shown, unreadOf } = context;
  const unread = unreadOf(channel.id);
  const hideable =
    isConversation(channel) && canHideConversation({ isNotes: channel.conversation.isNotes });
  return (
    <li className="group/row relative">
      <button
        type="button"
        aria-current={
          pages.page === "channel" && shown?.selectedChannelId === channel.id ? "page" : undefined
        }
        onClick={() => pages.openChannel(channel.id)}
        className={cn(
          pageButtonClass,
          // Reserve space for the hover/focus hide button so unread counts stay visible beside it.
          hideable &&
            "group-hover/row:pr-7 group-hover/row:not-aria-[current=page]:bg-accent group-focus-within/row:pr-7",
        )}
      >
        {isConversation(channel) ? (
          <ConversationLabel
            conversation={channel}
            viewerId={entry.accountId}
            presenceOf={context.presenceOf}
            unreadCount={unread.unreadCount}
            mentionCount={unread.mentionCount}
            muted={unread.muted}
          />
        ) : (
          <ChannelLabel
            channel={channel}
            unread={unread.unreadCount > 0}
            mentionCount={unread.mentionCount}
            muted={unread.muted}
          />
        )}
      </button>
      {hideable ? (
        <HideConversationRowButton
          entry={entry}
          conversation={channel}
          channels={context.channels}
        />
      ) : null}
    </li>
  );
}

/**
 * Home's sidebar under the workspace's name: Chats | Threads, the view
 * menu and New message; under them, while "Unreads only" is on, a chip
 * that turns it off and how many rows show. Then Members and the four
 * sections. In the Threads view (`inThreads`), Chats | Threads alone at
 * the top, in the very same place in the tree, then the followed threads
 * (`ThreadsDirectory`).
 */
function HomeSidebar({
  entry,
  channels,
  pages,
  live,
  unread,
  slackConnected,
  canCreateSharedChannel,
  threads,
  inThreads,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
  slackConnected: boolean;
  canCreateSharedChannel: boolean;
  /** The followed threads: the Threads view, and the dot on its switch. */
  threads: MainProcessView<FollowedThreadsViewEncoded>;
  inThreads: boolean;
}) {
  const threadsUnread = followedThreadsOf(threads.view, entry)?.hasUnread ?? false;
  const [preferences, setPreferences] = useSidebarPreferences(entry.accountId, entry.workspace.id);
  const shown = channelsOf(channels, entry);
  const shownLive = liveOf(live, entry);
  const unreadOf = rowUnreadsIn(unread, {
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
  });
  const sections = sidebarSections({
    channels: shown?.channels ?? [],
    viewerId: entry.accountId,
    selectedId: pages.page === "channel" ? (shown?.selectedChannelId ?? null) : null,
    filter: preferences.filter,
    unreadOf,
  });
  const context: RowContext = {
    entry,
    channels,
    pages,
    shown,
    unreadOf,
    presenceOf: (userId) => presenceOf(shownLive, userId),
  };
  const setFilter = (filter: SidebarFilter) => setPreferences({ ...preferences, filter });
  const rowCount = sections.reduce((total, section) => total + section.items.length, 0);
  const loading =
    shown === undefined || (shown.status === "loading" && shown.channels.length === 0);
  const role = entry.workspace.role;
  // Turning off "Unreads only" from its chip removes the chip: the focus
  // goes to the menu that turns it back on, never to the page's body.
  const viewMenuButton = useRef<HTMLButtonElement>(null);

  return (
    <>
      <div className={inThreads ? "flex flex-col px-4 pt-3.5" : "-mt-2 flex flex-col gap-2"}>
        <div className="flex items-center gap-1">
          <HomeViewSwitch pages={pages} hasUnread={threadsUnread} className="min-w-0 flex-1" />
          {inThreads ? null : (
            <SidebarViewMenu
              ref={viewMenuButton}
              preferences={preferences}
              onChange={setPreferences}
            />
          )}
          {inThreads ? null : <NewMessageButton entry={entry} channels={channels} pages={pages} />}
        </div>
        {!inThreads && preferences.filter.unreadsOnly ? (
          <div className="flex items-center gap-2 px-1">
            <button
              type="button"
              aria-label="Turn off Unreads only"
              onClick={() => {
                setFilter({ ...preferences.filter, unreadsOnly: false });
                viewMenuButton.current?.focus();
              }}
              className={cn(
                "flex h-6 items-center gap-1 rounded-full border border-clay/40 bg-clay/10 px-2 text-[12px]/4 font-medium text-foreground",
                "hover:bg-clay/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                "[&_svg]:size-3 [&_svg]:shrink-0",
              )}
            >
              <ListFilterIcon aria-hidden="true" />
              Unreads only
              <XIcon aria-hidden="true" />
            </button>
            <p className="ml-auto font-mono text-[11px]/4 text-muted-foreground">
              {rowCount === 1 ? "1 chat" : `${rowCount} chats`}
            </p>
          </div>
        ) : null}
      </div>
      {inThreads ? (
        <ThreadsDirectory entry={entry} pages={pages} threads={threads} />
      ) : (
        <nav aria-label="Workspace pages" className="flex min-h-0 flex-col overflow-y-auto">
          <ul className="flex flex-col gap-0.5">
            <li>
              <button
                type="button"
                aria-current={pages.page === "members" ? "page" : undefined}
                onClick={() => pages.show("members")}
                className={pageButtonClass}
              >
                <UsersRoundIcon aria-hidden="true" />
                Members
              </button>
            </li>
          </ul>
          {sections.map((section) => {
            const hasActions = section.key === "channels" || section.key === "directMessages";
            // Shared channels and Favorites show only with something in
            // them; while "Unreads only" is on, so does every section.
            if (
              section.items.length === 0 &&
              !(section.key === "channels" && loading) &&
              (!hasActions || preferences.filter.unreadsOnly)
            ) {
              return null;
            }
            return (
              <SidebarSectionView
                key={section.key}
                section={section}
                collapsed={preferences.collapsed.includes(section.key)}
                onCollapsedChange={(collapsed) =>
                  setPreferences({
                    ...preferences,
                    collapsed: collapsed
                      ? [...preferences.collapsed, section.key]
                      : preferences.collapsed.filter((key) => key !== section.key),
                  })
                }
                actions={
                  section.key === "channels" ? (
                    <>
                      {canCreateChannels(role) ? (
                        <CreateChannelButton
                          key={`${entry.accountId} ${entry.workspace.id}`}
                          entry={entry}
                          channels={channels}
                          pages={pages}
                          slackConnected={slackConnected}
                          canCreateSharedChannel={canCreateSharedChannel}
                        />
                      ) : null}
                      {canBrowseChannels(role) ? (
                        <BrowseChannelsButton entry={entry} channels={channels} pages={pages} />
                      ) : null}
                    </>
                  ) : null
                }
              >
                {(headingId) => (
                  <>
                    {section.key === "channels" && loading ? (
                      <p role="status" className="px-2 py-1.5 text-[13px]/4 text-muted-foreground">
                        Loading channels…
                      </p>
                    ) : (
                      <SectionRows section={section} headingId={headingId} context={context} />
                    )}
                    {section.key === "channels" && shown?.status === "unreachable" ? (
                      <div className="flex flex-wrap items-center gap-x-2 px-2 py-1.5 text-[13px]/4">
                        <p className="text-muted-foreground">Zeke could not load the channels.</p>
                        <Button
                          variant="link"
                          className="h-auto p-0"
                          pendingAnnouncement="Loading"
                          onClick={() => channels.act(() => window.zeke.refreshChannels())}
                        >
                          Try again
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </SidebarSectionView>
            );
          })}
          {preferences.filter.unreadsOnly && rowCount === 0 && !loading ? (
            <p role="status" className="px-2 pt-3 text-[13px]/4 text-muted-foreground">
              Nothing unread.
            </p>
          ) : null}
        </nav>
      )}
    </>
  );
}

/** A section's rows, labelled by its heading; nothing for an empty one. */
function SectionRows({
  section,
  headingId,
  context,
}: {
  section: SidebarSection;
  headingId: string;
  context: RowContext;
}) {
  if (section.items.length === 0) {
    return null;
  }
  return (
    <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
      {section.items.map((channel) => (
        <SidebarRow key={channel.id} channel={channel} context={context} />
      ))}
    </ul>
  );
}

/**
 * One section that collapses: its heading is the button that folds it,
 * and while folded a clay pill beside it sums its rows' badges (the Dock's
 * count: a conversation's unread messages, a channel's mentions, only the
 * mentions of a muted one). Folded with unread rows but nothing to count,
 * the heading reads semibold. What is folded is remembered per workspace.
 */
function SidebarSectionView({
  section,
  collapsed,
  onCollapsedChange,
  actions,
  children,
}: {
  section: SidebarSection;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  actions: ReactNode;
  /** What the section folds away, given its heading's id to label a list by. */
  children: (headingId: string) => ReactNode;
}) {
  const headingId = useId();
  const title = sectionTitles[section.key];
  return (
    <section aria-labelledby={headingId} className="flex flex-col">
      <Collapsible
        open={!collapsed}
        onOpenChange={(open) => onCollapsedChange(!open)}
        className="gap-0"
      >
        <div className="flex items-center gap-0.5 px-2 pt-3 pb-1.5">
          <h3 id={headingId} className="flex min-w-0 flex-1">
            <CollapsibleTrigger
              className={cn(
                "group/heading -ml-1 flex min-w-0 items-center gap-1 rounded-xs pl-1",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                sectionHeadingClass,
                collapsed && section.hasUnread && "font-semibold text-foreground",
              )}
            >
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3 shrink-0 transition-transform group-data-open/heading:rotate-90"
              />
              <span className="truncate">{title}</span>
            </CollapsibleTrigger>
          </h3>
          {collapsed && section.rolledUpCount > 0 ? (
            <>
              <Badge variant="count" aria-hidden="true" data-rolled-up="">
                {unreadCountLabel(section.rolledUpCount)}
              </Badge>
              <span className="sr-only">
                , {unreadCountWords(section.rolledUpCount, "unread", "unread")}
              </span>
            </>
          ) : null}
          {actions}
        </div>
        <CollapsiblePanel>{children(headingId)}</CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

/**
 * The view menu, "View options": what shows (everything, or unread rows
 * only), whether muted rows show, how direct messages sort, and Expand
 * all sections. Each choice is saved for the workspace at once and keeps
 * the menu open, but Expand all, which closes it.
 */
function SidebarViewMenu({
  ref,
  preferences,
  onChange,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  preferences: SidebarPreferences;
  onChange: (next: SidebarPreferences) => void;
}) {
  const label = "View options";
  const { filter } = preferences;
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  ref={ref}
                  variant="ghost"
                  size="icon"
                  aria-label={label}
                  className="size-6 shrink-0 text-muted-foreground [&_svg]:size-3.5"
                />
              }
            />
          }
        >
          <EllipsisIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent>
        <DropdownMenuRadioGroup<"all" | "unreads">
          value={filter.unreadsOnly ? "unreads" : "all"}
          onValueChange={(choice) =>
            onChange({ ...preferences, filter: { ...filter, unreadsOnly: choice === "unreads" } })
          }
        >
          <DropdownMenuLabel>Show</DropdownMenuLabel>
          <DropdownMenuRadioItem value="all">All conversations</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="unreads">Unreads only</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuCheckboxItem
          value="show-muted"
          checked={filter.showMuted}
          onCheckedChange={(checked) =>
            onChange({ ...preferences, filter: { ...filter, showMuted: checked } })
          }
        >
          Show muted
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup<SidebarFilter["sort"]>
          value={filter.sort}
          onValueChange={(sort) => onChange({ ...preferences, filter: { ...filter, sort } })}
        >
          <DropdownMenuLabel>Sort direct messages</DropdownMenuLabel>
          <DropdownMenuRadioItem value="recent">Recent activity</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="alphabetical">Alphabetical</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onChange({ ...preferences, collapsed: [] })}>
          Expand all sections
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
