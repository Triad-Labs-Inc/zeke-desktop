import type { FollowedThreadsViewEncoded, LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { canBrowseChannels, canHideConversation } from "@zeke/shared/workspacePermissions";
import {
  BookmarkIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FilePenLineIcon,
  ListFilterIcon,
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
import { rowUnreadsIn } from "../lib/useUnread.ts";
import type { WorkspaceDirectory, WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { type AccountWorkspace, entryKey, findSelectedEntry } from "../lib/workspaces.ts";
import { joinedChannelCount } from "../lib/channelDirectory.ts";
import { BrowseChannelsRow, ChannelsAddMenu } from "./channel-menus.tsx";
import { DmsDirectory } from "./dms-directory.tsx";
import { DocsSidebar } from "./docs-sidebar.tsx";
import type { DocsController } from "../lib/useDocs.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import { StudioSidebar } from "./studio/studio-sidebar.tsx";
import { InboxDirectory } from "./inbox-directory.tsx";
import { useDrafts } from "../lib/useDrafts.ts";
import { type SavedItemsController, savedItemsOf } from "../lib/useSavedItems.ts";
import type { WindowDrafts } from "../lib/windowDrafts.ts";
import type { InboxController } from "../lib/useInbox.ts";
import type { NotificationSettingsController } from "../lib/useNotificationSettings.ts";
import { ChannelRow, HomeRow, RowMark, sidebarRowClass } from "./sidebar-row.tsx";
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

/**
 * The look of a section of Settings in the sidebar, each with 2 between
 * them; Home's rows are `HomeRow`. Hover is lighter than the page on
 * screen, which keeps its own colour while hovered.
 */
export const pageButtonClass = cn(
  sidebarRowClass,
  "text-sidebar-foreground hover:not-aria-[current=page]:bg-accent",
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
 * The column in the DMs place (`DmsDirectory`) and the Inbox
 * (`InboxDirectory`): shares the same user-resizable width as Home and
 * Settings (`useSidebarWidth`), with its own horizontal padding.
 */
export const directoryColumnClass =
  "relative flex shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar pb-3.5";

/**
 * Whether `directory` takes the directory column (DMs and the Inbox pad
 * themselves); Docs, like Home, sits in the padded sidebar column.
 */
export const usesDirectoryColumn = (directory: WorkspaceDirectory | null) =>
  directory === "dms" || directory === "inbox";

/** The gap between a directory's own parts. */
const directoryGapClass: Readonly<Record<WorkspaceDirectory, string | undefined>> = {
  dms: "gap-2",
  inbox: "gap-0",
  docs: undefined,
  studio: undefined,
};

/** The sidebar itself, the workspace's or Settings', filling the column above its foot. */
export const sidebarBodyClass = "flex min-h-0 flex-1 flex-col gap-4 outline-hidden";

/** The look of a sidebar section's heading, and of a Settings group's label. */
export const sectionHeadingClass = "text-xs font-medium text-muted-foreground";

/** Shows with the pointer on a section's title or the keyboard's focus in it, and always on a touch screen. */
const onTitleClass =
  "opacity-0 group-hover/title:opacity-100 group-has-focus-visible/title:opacity-100 [@media(hover:none)]:opacity-100";

/** What each section of Home is called. */
const sectionTitles: Readonly<Record<SidebarSectionKey, string>> = {
  shared: "Shared channels",
  favorites: "Favorites",
  channels: "Channels",
  directMessages: "Direct messages",
};

/**
 * The workspace's sidebar: the selected workspace's name, then the rail's
 * place. In Home: Chats | Threads, the view menu ("View options") and New
 * message, then Saved and four sections that collapse (Shared channels, Favorites,
 * Channels, Direct messages; see `sidebarSections.ts` for what
 * goes where). In DMs, the list of direct messages (`DmsDirectory`) in
 * place of all of it, in the Inbox its items (`InboxDirectory`), in Docs
 * the workspace's docs and folders (`DocsSidebar`), and in
 * Home's Threads view, the followed threads (`ThreadsDirectory`). Home's
 * rows are bright only when unread (`sidebar-row.tsx`). "Reconnecting…" shows under
 * it, at the column's foot (`SidebarFoot`). `ref` is the sidebar, which
 * takes focus when Settings closes and what had it is gone. While Settings
 * is open it stays mounted, `hidden`, so nothing in it is lost.
 */
export function Sidebar({
  ref: sidebar,
  hidden,
  workspaces,
  channels,
  pages,
  live,
  unread,
  threads,
  inbox,
  savedItems,
  drafts,
  docs,
  viewerName,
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
  /** The followed threads: Home's Threads view, and the dot on its switch. */
  threads: MainProcessView<FollowedThreadsViewEncoded>;
  /** The Inbox, listed in the Inbox place. */
  inbox: InboxController;
  /** The saved messages, for the count on Home's Saved. */
  savedItems: SavedItemsController;
  /** What the person typed and has not sent, counted on Home's Drafts. */
  drafts: WindowDrafts;
  /** The workspace's docs, listed in the Docs place. */
  docs: DocsController;
  /** The selected account's name, for its face on Personal. */
  viewerName: string;
  /** The account's notification settings: the Inbox says while they are paused. */
  notificationSettings: NotificationSettingsController;
}) {
  const studioEnabled = useStudioStore((s) => s.enabled);
  const selected = findSelectedEntry(workspaces.view);
  const directory =
    selected === undefined || (pages.place === "studio" && !studioEnabled) ? null : pages.directory;
  const directoryBody = (entry: AccountWorkspace, shown: WorkspaceDirectory) => {
    switch (shown) {
      case "dms":
        return (
          <DmsDirectory
            entry={entry}
            channels={channels}
            pages={pages}
            live={live}
            unread={unread}
          />
        );
      case "inbox":
        return (
          <InboxDirectory
            entry={entry}
            pages={pages}
            inbox={inbox}
            docs={docs}
            notificationSettings={notificationSettings}
          />
        );
      case "studio":
        return <StudioSidebar key={entryKey(entry)} pages={pages} />;
    }
    return (
      <DocsSidebar
        // Afresh for each workspace: its "N more" and dialogs start over.
        key={entryKey(entry)}
        entry={entry}
        viewerName={viewerName}
        docs={docs}
        pages={pages}
      />
    );
  };
  // Every place shares one column; Home and its Threads view also share
  // the header and Chats | Threads bar, so switching views keeps every
  // control in place and preserves focus.
  return (
    <aside
      ref={sidebar}
      hidden={hidden}
      aria-label="Workspace"
      tabIndex={-1}
      className={cn(sidebarBodyClass, directory !== null && directoryGapClass[directory])}
    >
      {selected !== undefined && directory !== null ? (
        directoryBody(selected, directory)
      ) : (
        <>
          <div className="flex items-center gap-1 px-2">
            {selected === undefined ? (
              <p className="min-w-0 flex-1 text-sidebar-foreground">No workspace yet</p>
            ) : (
              <h2
                title={selected.workspace.name}
                className="min-w-0 flex-1 truncate text-heading font-semibold text-sidebar-foreground"
              >
                {selected.workspace.name}
              </h2>
            )}
          </div>
          {selected === undefined ? null : (
            <HomeSidebar
              entry={selected}
              channels={channels}
              pages={pages}
              live={live}
              unread={unread}
              threads={threads}
              savedCount={savedItemsOf(savedItems.view, selected)?.counts.inProgress ?? 0}
              drafts={drafts}
            />
          )}
        </>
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
  const current = pages.page === "channel" && shown?.selectedChannelId === channel.id;
  const onClick = () => pages.openChannel(channel.id);
  if (!isConversation(channel)) {
    return (
      <ChannelRow
        channel={channel}
        isCurrent={current}
        isUnread={unread.unreadCount > 0}
        mentionCount={unread.mentionCount}
        isMuted={unread.muted}
        onClick={onClick}
      />
    );
  }
  const isHideable = canHideConversation({ isNotes: channel.conversation.isNotes });
  return (
    <HomeRow
      isCurrent={current}
      isUnread={unread.unreadCount > 0 && !unread.muted}
      onClick={onClick}
      beside={
        isHideable ? (
          <HideConversationRowButton
            entry={entry}
            conversation={channel}
            channels={context.channels}
          />
        ) : null
      }
    >
      <ConversationLabel
        conversation={channel}
        viewerId={entry.accountId}
        presenceOf={context.presenceOf}
        unreadCount={unread.unreadCount}
        mentionCount={unread.mentionCount}
        muted={unread.muted}
        isHideable={isHideable}
      />
    </HomeRow>
  );
}

/**
 * Home's sidebar under the workspace's name: Chats | Threads, View options
 * (in Chats, with an equal spacer in Threads so Chats | Threads and New
 * message never shift), and New message; then either the followed threads
 * (`ThreadsDirectory`) or Chats (`HomeChatsNav`).
 */
function HomeSidebar({
  entry,
  channels,
  pages,
  live,
  unread,
  threads,
  savedCount,
  drafts,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
  /** The followed threads: the Threads view, and the dot on its switch. */
  threads: MainProcessView<FollowedThreadsViewEncoded>;
  /** How many saved messages are in progress. */
  savedCount: number;
  drafts: WindowDrafts;
}) {
  const inThreads = pages.homeView === "threads";
  const threadsUnread = followedThreadsOf(threads.view, entry)?.hasUnread ?? false;
  const [preferences, setPreferences] = useSidebarPreferences(entry.accountId, entry.workspace.id);
  // Turning off "Unreads only" from its chip removes the chip: the focus
  // goes to the menu that turns it back on, never to the page's body.
  const viewMenuButton = useRef<HTMLButtonElement>(null);

  return (
    <>
      <div className="-mt-2 flex flex-col gap-2">
        <div className="flex items-center gap-1">
          <HomeViewSwitch pages={pages} hasUnread={threadsUnread} className="min-w-0 flex-1" />
          {inThreads ? (
            <span aria-hidden="true" className="size-6 shrink-0" />
          ) : (
            <SidebarViewMenu
              ref={viewMenuButton}
              preferences={preferences}
              onChange={setPreferences}
            />
          )}
          <NewMessageButton entry={entry} channels={channels} pages={pages} />
        </div>
      </div>
      {inThreads ? (
        <ThreadsDirectory entry={entry} pages={pages} threads={threads} />
      ) : (
        <HomeChatsNav
          entry={entry}
          channels={channels}
          pages={pages}
          live={live}
          unread={unread}
          preferences={preferences}
          setPreferences={setPreferences}
          viewMenuButton={viewMenuButton}
          savedCount={savedCount}
          drafts={drafts}
        />
      )}
    </>
  );
}

/** Drafts and its number, there only while the person has some. */
function DraftsRow({
  entry,
  shown,
  pages,
  drafts,
}: {
  entry: AccountWorkspace;
  shown: ReturnType<typeof channelsOf>;
  pages: WorkspacePageController;
  drafts: WindowDrafts;
}) {
  const count = useDrafts(drafts, entry, shown).length;
  return count === 0 ? null : (
    <HomeRow isCurrent={pages.page === "drafts"} onClick={() => pages.go("drafts")}>
      <RowMark>
        <FilePenLineIcon />
      </RowMark>
      Drafts
      <span aria-hidden="true" data-drafts-count="" className="ml-auto text-xs tabular-nums">
        {count}
      </span>
      <span className="sr-only">, {count}</span>
    </HomeRow>
  );
}

/**
 * Chats view under the Home switcher: the "Unreads only" chip while that
 * filter is on, Drafts, Saved, then the four collapsible channel/DM sections.
 */
function HomeChatsNav({
  entry,
  channels,
  pages,
  live,
  unread,
  preferences,
  setPreferences,
  viewMenuButton,
  savedCount,
  drafts,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
  preferences: SidebarPreferences;
  setPreferences: (next: SidebarPreferences) => void;
  viewMenuButton: RefObject<HTMLButtonElement | null>;
  savedCount: number;
  drafts: WindowDrafts;
}) {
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

  return (
    <>
      {preferences.filter.unreadsOnly ? (
        <div className="-mt-2 flex items-center gap-2 px-1">
          <button
            type="button"
            aria-label="Turn off Unreads only"
            onClick={() => {
              setFilter({ ...preferences.filter, unreadsOnly: false });
              viewMenuButton.current?.focus();
            }}
            className={cn(
              "flex h-6 items-center gap-1 rounded-full border border-input bg-sidebar-accent px-2 text-xs font-medium text-foreground",
              "hover:border-control-border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              "[&_svg]:size-3 [&_svg]:shrink-0",
            )}
          >
            <ListFilterIcon aria-hidden="true" />
            Unreads only
            <XIcon aria-hidden="true" />
          </button>
          <p className="ml-auto tabular-nums text-xs text-muted-foreground">
            {rowCount === 1 ? "1 chat" : `${rowCount} chats`}
          </p>
        </div>
      ) : null}
      <nav
        aria-label="Workspace pages"
        // `relative` contains `sr-only` spans inside scrolled rows within this scroller.
        className="relative flex min-h-0 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        <ul className="flex flex-col gap-0.5">
          <DraftsRow entry={entry} shown={shown} pages={pages} drafts={drafts} />
          <HomeRow isCurrent={pages.page === "saved"} onClick={() => pages.go("saved")}>
            <RowMark>
              <BookmarkIcon />
            </RowMark>
            Saved
            {savedCount === 0 ? null : (
              <>
                <span
                  aria-hidden="true"
                  data-saved-count=""
                  className="ml-auto text-xs tabular-nums"
                >
                  {savedCount}
                </span>
                <span className="sr-only">, {savedCount} in progress</span>
              </>
            )}
          </HomeRow>
        </ul>
        <div aria-hidden="true" className="mx-2 mt-1.5 h-px shrink-0 bg-sidebar-border" />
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
                section.key === "channels" ? <ChannelsAddMenu role={role} pages={pages} /> : null
              }
            >
              {(headingId) => (
                <>
                  {section.key === "channels" && loading ? (
                    <p role="status" className="px-2 py-1.5 text-detail text-muted-foreground">
                      Loading channels…
                    </p>
                  ) : (
                    <SectionRows section={section} headingId={headingId} context={context} />
                  )}
                  {section.key === "channels" && shown?.status === "unreachable" ? (
                    <div className="flex flex-wrap items-center gap-x-2 px-2 py-1.5 text-detail">
                      <p className="text-muted-foreground">Zeke could not load the channels.</p>
                      <Button
                        variant="link"
                        size="inline"
                        pendingAnnouncement="Loading"
                        onClick={() => channels.act(() => window.zeke.refreshChannels())}
                      >
                        Try again
                      </Button>
                    </div>
                  ) : null}
                  {section.key === "channels" && canBrowseChannels(role) ? (
                    <ul className="mt-0.5 flex flex-col">
                      <BrowseChannelsRow
                        pages={pages}
                        joinedCount={joinedChannelCount(shown?.channels ?? [])}
                      />
                    </ul>
                  ) : null}
                </>
              )}
            </SidebarSectionView>
          );
        })}
        {preferences.filter.unreadsOnly && rowCount === 0 && !loading ? (
          <p role="status" className="px-2 pt-3 text-detail text-muted-foreground">
            Nothing unread.
          </p>
        ) : null}
      </nav>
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
 * and while folded a pill beside it sums its rows' badges (the Dock's
 * count: a conversation's unread messages, a channel's mentions, only the
 * mentions of a muted one). Folded with unread rows but nothing to count,
 * the heading reads semibold. What is folded is remembered per workspace.
 * Its arrow and `actions` show with the pointer on the heading or the
 * keyboard's focus in it; a folded section keeps its arrow.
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
        <div className="group/title flex h-9 shrink-0 items-center gap-0.5 px-2 pt-2">
          <h3 id={headingId} className="flex min-w-0 flex-1">
            <CollapsibleTrigger
              className={cn(
                "-mx-1 flex min-w-0 items-center gap-1 rounded-xs px-1",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                sectionHeadingClass,
                collapsed && section.hasUnread && "font-semibold text-foreground",
              )}
            >
              <span className="truncate">{title}</span>
              {/* After the title, so that nothing moves when it shows. */}
              <ChevronRightIcon
                aria-hidden="true"
                className={cn("size-3 shrink-0", collapsed ? null : ["rotate-90", onTitleClass])}
              />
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
          {actions === null ? null : (
            // Also while its menu is open, which takes the pointer and the focus.
            <span className={cn("flex has-aria-expanded:opacity-100", onTitleClass)}>
              {actions}
            </span>
          )}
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
                  size="icon-xs"
                  aria-label={label}
                  className="shrink-0 text-muted-foreground"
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
