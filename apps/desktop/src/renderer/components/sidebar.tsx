import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import {
  canBrowseChannels,
  canCreateChannels,
  canManageSlack,
} from "@zeke/shared/workspacePermissions";
import { UsersRoundIcon } from "lucide-react";
import { type ReactNode, type RefObject, useId } from "react";
import { conversationsIn, ordinaryChannels } from "../lib/conversations.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import { liveOf, presenceOf } from "../lib/useLive.ts";
import { type SlackController, slackOf } from "../lib/useSlack.ts";
import { isMutedIn, mentionCountIn, unreadCountIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { type AccountWorkspace, findSelectedEntry } from "../lib/workspaces.ts";
import { BrowseChannelsButton } from "./channel-browse.tsx";
import { ChannelLabel, CreateChannelButton } from "./channels.tsx";
import { ConversationLabel, NewMessageButton } from "./conversations.tsx";
import { Button } from "./ui/button.tsx";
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

/** The sidebar itself, the workspace's or Settings', filling the column above its foot. */
export const sidebarBodyClass =
  "flex min-h-0 flex-1 flex-col gap-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The workspace's sidebar: the selected workspace's name, with Rename for
 * its owner, and its pages: Members, the channels the person is in, then
 * their direct messages. An unread channel's name is semibold, and one
 * with unread mentions of the person shows how many; a direct message
 * with unread messages also shows how many. A muted one is grey with a
 * bell-off mark, never semibold, and keeps its count.
 * At its foot, a quiet "Reconnecting…" while the workspace's live
 * connection has been down for more than a moment. When Rename's dialog
 * closes after its button has gone, the sidebar itself takes focus; see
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
}) {
  const selected = findSelectedEntry(workspaces.view);
  const slackWorkspace =
    selected === undefined
      ? undefined
      : slackOf(slack.view, selected.accountId, selected.workspace.id)?.connection?.workspace;
  const slackConnected = slackWorkspace?.status === "connected";
  const canCreateSharedChannel =
    selected !== undefined &&
    slackConnected &&
    canManageSlack(selected.workspace.role) &&
    slackWorkspace.sharedChannels?.enabled === true &&
    slackWorkspace.sharedChannels.hasScopes;
  const reconnecting =
    selected !== undefined && liveOf(live, selected)?.connection === "reconnecting";
  const ownedSelection = selected?.workspace.role === "owner" ? selected : undefined;
  return (
    <aside
      ref={sidebar}
      hidden={hidden}
      aria-label="Workspace"
      tabIndex={-1}
      className={sidebarBodyClass}
    >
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
      {selected === undefined ? null : (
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
          <SidebarChannels
            entry={selected}
            channels={channels}
            pages={pages}
            unread={unread}
            slackConnected={slackConnected}
            canCreateSharedChannel={canCreateSharedChannel}
          />
          <SidebarConversations
            entry={selected}
            channels={channels}
            pages={pages}
            live={live}
            unread={unread}
          />
        </nav>
      )}
      {reconnecting ? (
        <p role="status" className="mt-auto px-2 text-[13px]/4 text-muted-foreground">
          Reconnecting…
        </p>
      ) : null}
    </aside>
  );
}

/** The look of a sidebar section's heading, and of a Settings group's label. */
export const sectionHeadingClass =
  "text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase";

/** The heading of a sidebar section, with its buttons. */
function SectionHeading({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-0.5 px-2 pt-3 pb-1.5">
      <h3 id={id} className={cn("min-w-0 flex-1", sectionHeadingClass)}>
        {title}
      </h3>
      {children}
    </div>
  );
}

/**
 * The Channels section: its heading, with Create channel and Browse
 * channels for those who may, then the channels the person is in. Picking
 * one shows it and asks the main process to remember it. While the list
 * loads, or after it failed, a quiet line says so; a failed load keeps the
 * list it had.
 */
function SidebarChannels({
  entry,
  channels,
  pages,
  unread,
  slackConnected,
  canCreateSharedChannel,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  unread: UnreadViewEncoded | undefined;
  /** Whether the workspace is connected to Slack, so Create channel says the channel stays in Zeke. */
  slackConnected: boolean;
  /** Whether the person may create a Slack Connect shared channel from Create channel. */
  canCreateSharedChannel: boolean;
}) {
  const headingId = useId();
  const shown = channelsOf(channels, entry);
  const role = entry.workspace.role;
  return (
    <section aria-labelledby={headingId} className="flex flex-col">
      <SectionHeading id={headingId} title="Channels">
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
      </SectionHeading>
      {shown === undefined || (shown.status === "loading" && shown.channels.length === 0) ? (
        <p role="status" className="px-2 py-1.5 text-[13px]/4 text-muted-foreground">
          Loading channels…
        </p>
      ) : (
        <>
          <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
            {ordinaryChannels(shown.channels).map((channel) => (
              <li key={channel.id}>
                <button
                  type="button"
                  aria-current={
                    pages.page === "channel" && shown.selectedChannelId === channel.id
                      ? "page"
                      : undefined
                  }
                  onClick={() => {
                    pages.show("channel");
                    void channels.act(() =>
                      window.zeke.selectChannel(entry.accountId, entry.workspace.id, channel.id),
                    );
                  }}
                  className={pageButtonClass}
                >
                  <ChannelLabel
                    channel={channel}
                    unread={
                      unreadCountIn(
                        unread,
                        { accountId: entry.accountId, workspaceId: entry.workspace.id },
                        channel.id,
                      ) > 0
                    }
                    mentionCount={mentionCountIn(
                      unread,
                      { accountId: entry.accountId, workspaceId: entry.workspace.id },
                      channel.id,
                    )}
                    muted={isMutedIn(
                      unread,
                      { accountId: entry.accountId, workspaceId: entry.workspace.id },
                      channel.id,
                    )}
                  />
                </button>
              </li>
            ))}
          </ul>
          {shown.status === "unreachable" ? (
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
    </section>
  );
}

/**
 * The Direct messages section: its heading, with New message, then the
 * person's conversations in the list's order, their notes first. A
 * one-to-one shows the other person's presence dot. While the channels
 * load the Channels section says so, and this one lists nothing.
 */
function SidebarConversations({
  entry,
  channels,
  pages,
  live,
  unread,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
}) {
  const headingId = useId();
  const shown = channelsOf(channels, entry);
  const conversations = conversationsIn(shown?.channels ?? []);
  const shownLive = liveOf(live, entry);
  return (
    <section aria-labelledby={headingId} className="flex flex-col">
      <SectionHeading id={headingId} title="Direct messages">
        <NewMessageButton entry={entry} channels={channels} pages={pages} />
      </SectionHeading>
      {conversations.length === 0 ? null : (
        <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
          {conversations.map((conversation) => (
            <li key={conversation.id}>
              <button
                type="button"
                aria-current={
                  pages.page === "channel" && shown?.selectedChannelId === conversation.id
                    ? "page"
                    : undefined
                }
                onClick={() => {
                  pages.show("channel");
                  void channels.act(() =>
                    window.zeke.selectChannel(entry.accountId, entry.workspace.id, conversation.id),
                  );
                }}
                className={pageButtonClass}
              >
                <ConversationLabel
                  conversation={conversation}
                  viewerId={entry.accountId}
                  presenceOf={(userId) => presenceOf(shownLive, userId)}
                  unreadCount={unreadCountIn(
                    unread,
                    { accountId: entry.accountId, workspaceId: entry.workspace.id },
                    conversation.id,
                  )}
                  mentionCount={mentionCountIn(
                    unread,
                    { accountId: entry.accountId, workspaceId: entry.workspace.id },
                    conversation.id,
                  )}
                  muted={isMutedIn(
                    unread,
                    { accountId: entry.accountId, workspaceId: entry.workspace.id },
                    conversation.id,
                  )}
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
