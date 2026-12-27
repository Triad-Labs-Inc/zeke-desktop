import type {
  LiveViewEncoded,
  MessageViewEncoded,
  RevealMessageView,
  UnreadViewEncoded,
} from "@zeke/shared";
import {
  canBrowseChannels,
  canInvitePeople,
  canManageSlack,
} from "@zeke/shared/workspacePermissions";
import { PinIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ChannelDetailsTab } from "../lib/channelDetails.ts";
import { channelPageRules } from "../lib/channelPageRules.ts";
import { useChannelDetails } from "../lib/useChannelDetails.ts";
import {
  type ChannelEntry,
  type ChannelsController,
  channelsOf,
  selectedChannelOf,
  type WorkspaceChannels,
} from "../lib/useChannels.ts";
import {
  isConversation,
  isSyncedSlackDm,
  messageBoxLabel,
  placeName,
} from "../lib/conversations.ts";
import { slackOf, type SlackController } from "../lib/useSlack.ts";
import { MentionPeopleContext } from "../lib/mentionPeople.ts";
import { editBlockedReason, editLastOf } from "../lib/messageEdits.ts";
import { useMentionSources } from "../lib/useMentionSources.ts";
import { threadTypers } from "../lib/threads.ts";
import { namesOf, typingLine } from "../lib/typing.ts";
import { liveOf, presenceOf, type WorkspaceLive } from "../lib/useLive.ts";
import { sendQueueLine } from "../lib/sendQueueLine.ts";
import {
  type MembersController,
  membersOf,
  type MembersPageController,
} from "../lib/useMembers.ts";
import { useChannelDrawer } from "../lib/useChannelDrawer.ts";
import type { ChannelSearchHit } from "../lib/channelSearch.ts";
import { useChannelSearch } from "../lib/useChannelSearch.ts";
import { workspaceSearchOf } from "../lib/inChannelFind.ts";
import { canSearchWorkspace } from "../lib/quickSwitcher.ts";
import { recordRecentSearch } from "../lib/quickSwitcherRecents.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import { pinningOf } from "../lib/pinning.ts";
import { cn } from "../lib/utils.ts";
import type { PinnedMessageEncoded } from "../../pinsIpc.ts";
import { useMessageEditing } from "../lib/useMessageEditing.ts";
import { isMutedIn, newLineIn } from "../lib/useUnread.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { rowNameOf } from "../lib/quickSwitcher.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { isSyncedWithSlack } from "../lib/slackSync.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import {
  isSlackLocked,
  postsThroughSlackBot,
  SlackBotHint,
  slackBotReactionNote,
  SlackConnectBar,
  slackLockedReason,
} from "./slack-connect-bar.tsx";
import {
  SlackDmComposerHint,
  SlackDmHeaderMark,
  type SlackDmHeaderMode,
} from "./slack-dm-history.tsx";
import { SharedChannelMark, SlackSharedInviteBanner } from "./slack-shared-channels.tsx";
import { SlackNotDeletedList } from "./slack-not-sent.tsx";
import { SendingPausedNotice } from "./sending-paused.tsx";
import { ArchiveChannelDialog, type ArchiveChannelOpener } from "./archive-channel-dialog.tsx";
import { ChannelActions, FavoriteButton } from "./channel-actions.tsx";
import { ChannelNotifyButton, MutedPill } from "./channel-notify-popover.tsx";
import { ChannelDetailsDrawer } from "./channel-details-drawer.tsx";
import { ChannelPeopleButton, loadChannelDetails } from "./channel-people.tsx";
import { BrowseChannelsButton } from "./channel-browse.tsx";
import { ChannelLabel, SlackSyncedMark } from "./channels.tsx";
import { GeneralSlackStrip, GeneralWelcome } from "./general-welcome.tsx";
import { SlackHistoryPill } from "./slack-history.tsx";
import {
  AddConversationPeopleButton,
  ConversationHeading,
  ConversationPeopleCount,
  HideConversationButton,
} from "./conversations.tsx";
import { MessageComposer } from "./message-composer.tsx";
import { MessagePane } from "./message-list.tsx";
import { FileDropOverlay, useFileDrop } from "./file-drop.tsx";
import { draftPlaceOf } from "../lib/useAttachments.ts";
import { type ThreadBeside, ThreadPanel, type ThreadPaneHeader } from "./thread-panel.tsx";
import { type PickedPaneParts, ThreadsPane, type ThreadsViewPane } from "./threads-pane.tsx";
import { ArchivedBar, CouldNotLoad, LeftWorkspaceBar, ReadingBar } from "./channel-bars.tsx";
import { InboxPane, type InboxViewPane } from "./inbox-pane.tsx";
import { savedMessageIdOf } from "../lib/useSavedItems.ts";
import { SavedPage, type SavedViewPane } from "./saved-page.tsx";
import { ChannelSearchDrawer } from "./channel-search-drawer.tsx";
import { ChannelPinsDrawer } from "./channel-pins-drawer.tsx";
import { Button } from "./ui/button.tsx";
import { useShortcut } from "./ui/shortcuts.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { ConversationDocsPanel, ConversationTabs } from "./conversation-docs-tab.tsx";
import type { ConversationDocsTab } from "../lib/useConversationDocsTab.ts";

/**
 * What the channel page shows: the channel's own page, or, beside a list,
 * only what was picked there (Home's Threads view, the Inbox, and Saved,
 * whose list is in the page too).
 */
export type ChannelPageView =
  | { readonly kind: "channel" }
  | { readonly kind: "threads"; readonly pane: ThreadsViewPane }
  | { readonly kind: "inbox"; readonly pane: InboxViewPane }
  | { readonly kind: "saved"; readonly pane: SavedViewPane };

const channelView: ChannelPageView = { kind: "channel" };

const noMessages: ReadonlyArray<MessageViewEncoded> = [];

/**
 * The selected channel's page: a header with its name, its people, and a
 * "Channel actions" menu with the person's own notification setting for
 * the channel (for everyone in it) and Rename and Leave channel for those
 * who may;
 * then its messages
 * (`message-list.tsx`) and, for someone in the channel, the text box
 * (`message-composer.tsx`), with who is typing under it. Someone reading a
 * public channel they have not joined gets "Join to post" in place of the
 * text box. Everything on the
 * page that holds state about one channel is keyed with `channelKey`, so
 * each channel starts afresh.
 *
 * The main list's edit box (`useMessageEditing`, for the channel on
 * screen) is shared by the list and the text box, whose Up arrow edits the
 * person's last message; editing is off while the main process or the
 * live connection says the server cannot be reached (`editBlockedReason`).
 *
 * The thread open in the messages view (`channel.thread`) shows in a
 * panel on the right (`thread-panel.tsx`), keyed by its thread too, with
 * the main list and its text box still usable beside it. The main process
 * closes it when the channel changes; a view about another channel shows
 * none.
 *
 * Buttons are chosen with `workspacePermissions.ts`, the person's role in
 * the workspace and the channel's own fields being the inputs; the server
 * decides, and a refusal comes back as the channels notice. When Rename or
 * Leave's dialog closes after the menu's button has gone (the person left,
 * or the channel moved on), the page's heading takes focus.
 *
 * A conversation (direct messages) is shown on the same page: its heading
 * is its people's names (with the other person's presence dot in a
 * one-to-one, and how many people are in a group), and Add people and
 * Hide stand in for the channel's actions; the notes have neither. Its
 * header's Notifications button holds its notification setting, never in
 * the notes, where nobody else writes. In a one-to-one whose other person
 * left the workspace, a line saying so replaces the text box.
 *
 * ⌘F (Ctrl+F), or the header's Search, opens Search in the right pane
 * while `canFind` (the channel's own page, on screen): it searches the
 * channel's whole history (`channel-search-drawer.tsx`), and a result
 * brings its message into view in the list, marked, with "Jump to latest"
 * to come back. The header's pinned count opens the channel's pins
 * (`channel-pins-drawer.tsx`). Search, Pinned, Channel details and the
 * thread share the right of the page: one at a time.
 *
 * A channel, a one-to-one or the notes with docs (`docsTab`) gets
 * Messages and Docs tabs under the header (`conversation-docs-tab.tsx`);
 * Docs takes the list's place, with the drawer or thread still beside it.
 *
 * Beside a list (`view`), the page hands its thread panel, and its list
 * and text box, to that list's pane, which shows only what was picked:
 * Home's Threads view its thread (`ThreadsPane`), the Inbox its item's
 * thread or its channel's list without the channel's header
 * (`InboxPane`), Saved its list with the thread on the right (`SavedPage`),
 * with the same rules for posting as here.
 */
export function ChannelPage({
  entry,
  channels,
  members,
  messages,
  live,
  unread,
  pages,
  slack,
  onOpenSlackSettings,
  onOpenNotificationSettings,
  notices,
  view = channelView,
  canFind = false,
  docsTab,
  creatingDoc = false,
  onNewDoc,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  /** The workspace's people: #general's welcome names them, and its Slack strip invites. */
  members: MembersPageController;
  messages: MessagesController;
  live: LiveViewEncoded | undefined;
  /** What is unread, for the "NEW" line; `undefined` until the main process answers. */
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  /** The selected workspace's Slack connection, for a channel synced with Slack. */
  slack: SlackController;
  /** Opens Settings › Slack, for a synced DM's composer hint and #general's first-run card. */
  onOpenSlackSettings?: (() => void) | undefined;
  /** Opens Settings › Notifications, from the header's Notifications menu. */
  onOpenNotificationSettings?: (() => void) | undefined;
  /** The notices to show above the page. */
  notices: ReactNode;
  /** The channel's own page, or a list's pane showing only what was picked there. */
  view?: ChannelPageView;
  /** Whether ⌘F searches here: the channel's own page (`view`), on screen (not under Settings). */
  canFind?: boolean;
  /** The Messages and Docs tabs of the place on screen; the channel's own page only. */
  docsTab?: ConversationDocsTab | undefined;
  /** Whether a new doc is on its way: the notes' New doc waits for it. */
  creatingDoc?: boolean;
  /**
   * Creates a Private doc and opens it in Docs, from the notes' Docs tab:
   * why not, or `null` once done.
   */
  onNewDoc?: (() => Promise<string | null>) | undefined;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = () => heading.current;
  const unarchive = useRef<ArchiveChannelOpener>(null);
  const unarchiveOpener = useRef<HTMLElement | null>(null);
  const studioEnabled = useStudioStore((s) =>
    s.snapshotLoaded || s.snapshotError !== null ? s.enabled : undefined,
  );
  const shown = channelsOf(channels, entry);
  const channel = selectedChannelOf(shown);
  const conversation = channel !== undefined && isConversation(channel) ? channel : undefined;
  const kind = conversation === undefined ? "channel" : "conversation";
  const shownLive = liveOf(live, entry);
  const shownMessages = channel === undefined ? undefined : messagesOf(messages, entry, channel);
  const { composerMentions, mentionPeople } = useMentionSources(entry, channel, {
    channels,
    members,
    live: shownLive,
  });
  // A hidden conversation opened from the DMs list is on screen but not in
  // the list: Star and Hide act on the list only, so neither shows until its
  // next message brings it back to Home.
  const isListed =
    channel !== undefined && (shown?.channels.some((each) => each.id === channel.id) ?? false);
  const rules =
    channel === undefined
      ? undefined
      : channelPageRules(entry.workspace.role, channel, { isListed });
  const isArchived = rules?.isArchived ?? false;
  const { renamable, leavable, retainable, notifiable, addable, hideable } = rules ?? {};
  const canPost = rules?.canPost ?? false;
  const retryActions = useRetryActions(messages, entry, channel);
  const thread = shownMessages?.thread ?? null;
  // The drawer is for a channel's own page, never a conversation's.
  const details = useChannelDetails(
    channel === undefined || conversation !== undefined || view.kind !== "channel"
      ? null
      : channelKey(entry, channel),
    thread?.parentMessageId ?? null,
  );
  const drawerId = useId();
  const docsPanelId = useId();
  const tabbedDocs = docsTab?.docs ?? null;
  const docsShown = tabbedDocs !== null && docsTab?.tab === "docs";
  /**
   * Opens the drawer on `tab`, or closes it when it is open there already
   * (the header's buttons toggle it). Opening it closes an open thread,
   * whose panel takes the same place, and loads the channel's people.
   */
  const sideDrawer = useChannelDrawer(
    channel === undefined || view.kind !== "channel" ? null : channelKey(entry, channel),
    thread?.parentMessageId ?? null,
  );
  const sideDrawerId = useId();
  // The message a result or a pin brought into view, marked in the list.
  const [viewed, setViewed] = useState<{
    readonly key: string;
    readonly messageId: string;
    readonly request: number;
  } | null>(null);
  const pageKey = channel === undefined ? null : channelKey(entry, channel);
  const viewedHere =
    sideDrawer.drawer !== null && viewed !== null && viewed.key === pageKey ? viewed : null;
  const findHighlight =
    viewedHere === null
      ? undefined
      : {
          matchIds: [viewedHere.messageId],
          activeId: viewedHere.messageId,
          scrollRequest: viewedHere.request,
        };
  // Cancel any in-flight search/pin jump when closing the drawer, leaving this channel, or unmounting.
  const drawerJumpKey = useRef<string | null>(null);
  const stopJump = useRef(pages.stopSearchJump);
  useEffect(() => {
    stopJump.current = pages.stopSearchJump;
  });
  useEffect(() => {
    return () => {
      if (drawerJumpKey.current !== null && drawerJumpKey.current === pageKey) {
        drawerJumpKey.current = null;
        stopJump.current();
      }
    };
  }, [pageKey]);
  const closeSideDrawer = () => {
    setViewed(null);
    if (drawerJumpKey.current !== null) {
      drawerJumpKey.current = null;
      pages.stopSearchJump();
    }
    sideDrawer.close();
  };
  const toggleDetails = (tab: ChannelDetailsTab) => {
    if (channel === undefined) {
      return;
    }
    if (details.tab === tab) {
      details.close();
      return;
    }
    closeSideDrawer();
    if (details.tab === null) {
      loadChannelDetails(entry, channel, channels, members);
      if (thread !== null) {
        void messages.act(() =>
          window.zeke.closeThread(entry.accountId, entry.workspace.id, channel.id),
        );
      }
    }
    details.show(tab);
  };
  /**
   * Opens Search or Pinned, or closes it when it is open already (the
   * header's buttons toggle it). Opening one closes Channel details and an
   * open thread, which take the same place.
   */
  const toggleDrawer = (next: "search" | "pins") => {
    if (channel === undefined) {
      return;
    }
    if (sideDrawer.drawer === next) {
      closeSideDrawer();
      return;
    }
    details.close();
    if (thread !== null) {
      void messages.act(() =>
        window.zeke.closeThread(entry.accountId, entry.workspace.id, channel.id),
      );
    }
    sideDrawer.show(next);
  };
  const search = useChannelSearch(
    entry,
    sideDrawer.drawer === "search" && channel !== undefined ? channel.id : null,
  );
  // ⌘F opens Search; pressed again it takes the focus back to its box.
  useShortcut(
    "mod+f",
    () => {
      if (sideDrawer.drawer === "search") {
        const box = document.querySelector<HTMLInputElement>(
          "[data-channel-search] input[type=search]",
        );
        box?.focus();
        box?.select();
        return;
      }
      toggleDrawer("search");
    },
    { when: () => canFind && channel !== undefined && !modalDialogIsOpen() },
  );
  /** Brings `messageId` of the main list into view, marked; for a reply, its thread opens. */
  const revealHere = (messageId: string, parentMessageId: string | null) => {
    if (channel === undefined || pageKey === null) {
      return;
    }
    setViewed((previous) => ({
      key: pageKey,
      messageId: parentMessageId === null ? messageId : parentMessageId,
      request: (previous?.request ?? 0) + 1,
    }));
    drawerJumpKey.current = pageKey;
    pages.markSearchJump();
    void window.zeke
      .openSearchResult(entry.accountId, entry.workspace.id, {
        channelId: channel.id,
        parentMessageId,
        messageId,
      })
      .catch((error: unknown) => console.error("Could not show the message", error));
  };
  // A result in a thread brings its thread's message into view in the main
  // list, so Search stays open beside it.
  const jumpToHit = (hit: ChannelSearchHit) =>
    revealHere(hit.parentMessageId ?? hit.messageId, null);
  const jumpToPin = (item: PinnedMessageEncoded) => revealHere(item.id, item.parentMessageId);
  const searchScope =
    channel === undefined
      ? { name: "", isConversation: false }
      : { name: rowNameOf(channel, entry.accountId), isConversation: conversation !== undefined };
  const searchWorkspace = () => {
    const handed = workspaceSearchOf(searchScope, search.query);
    if (canSearchWorkspace(handed)) {
      recordRecentSearch(entry.accountId, entry.workspace.id, handed);
    }
    sideDrawer.close();
    pages.openSearch(handed);
  };
  const workspacePeople = membersOf(members, entry)?.members;
  // Who Search's From lists: a conversation's people, else the workspace's members.
  const searchPeople = (
    conversation !== undefined ? conversation.conversation.people : (workspacePeople ?? [])
  ).map(({ userId, name }) => ({ userId, name }));
  const pinnedCount = channel?.pinnedCount ?? 0;
  const listColumnRef = useRef<HTMLDivElement>(null);
  /** "Jump to latest": cancels any pending jump and returns to the newest message. */
  const jumpToLatest = () => {
    setViewed(null);
    if (drawerJumpKey.current !== null) {
      drawerJumpKey.current = null;
      pages.stopSearchJump();
    }
    const scroller = listColumnRef.current?.querySelector<HTMLElement>("[data-list-scroller]");
    if (scroller !== null && scroller !== undefined) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  };
  const mainEditing = useMessageEditing(channel === undefined ? "" : channelKey(entry, channel));
  // A channel synced with Slack takes writes only from someone whose own
  // Slack account is connected, or for whom Zeke Sync posts there: the text
  // box is the locked one until then, and Edit, Delete and reacting are off
  // with the same reason. Through Zeke Sync the box says so under it, and
  // the reactions say they stay in Zeke.
  const slackView = slackOf(slack.view, entry.accountId, entry.workspace.id);
  const botPosts = channel?.slack?.botPosts;
  const slackLocked =
    canPost &&
    conversation === undefined &&
    isSlackLocked(isSyncedWithSlack(channel), slackView, botPosts);
  const throughSlackBot =
    canPost &&
    conversation === undefined &&
    postsThroughSlackBot(isSyncedWithSlack(channel), slackView, botPosts);
  const syncedDm =
    conversation !== undefined && isSyncedSlackDm(conversation) ? conversation : undefined;
  const stopDmSync =
    syncedDm !== undefined && syncedDm.conversation.slack.canStop === true
      ? async () => {
          const result = await window.zeke.stopChannelSlackDmSync(
            entry.accountId,
            entry.workspace.id,
            syncedDm.id,
          );
          if (result.ok) {
            void channels.act(() => window.zeke.refreshChannels());
          }
          return result;
        }
      : undefined;
  const resumeDmSync =
    conversation !== undefined && conversation.conversation.slackStopped === true
      ? async () => {
          const result = await window.zeke.resumeChannelSlackDmSync(
            entry.accountId,
            entry.workspace.id,
            conversation.id,
          );
          if (result.ok) {
            void channels.act(() => window.zeke.refreshChannels());
          }
          return result;
        }
      : undefined;
  const dmHeaderMark = ((): {
    readonly mode: SlackDmHeaderMode;
    readonly external: boolean;
    readonly onAction: typeof stopDmSync;
  } | null => {
    if (syncedDm !== undefined) {
      const external = syncedDm.conversation.slack.external;
      if (syncedDm.conversation.slackStopped === true && resumeDmSync !== undefined) {
        return { mode: "stopped-shared", external, onAction: resumeDmSync };
      }
      const mode: SlackDmHeaderMode =
        syncedDm.conversation.slack.outbound === false ? "inbound-only" : "synced";
      return { mode, external, onAction: stopDmSync };
    }
    if (resumeDmSync !== undefined && conversation !== undefined) {
      return { mode: "stopped", external: false, onAction: resumeDmSync };
    }
    return null;
  })();
  const composerHint =
    canPost && syncedDm !== undefined ? (
      <SlackDmComposerHint
        key={channelKey(entry, syncedDm)}
        conversation={syncedDm}
        viewerId={entry.accountId}
        slackView={slackView}
        onOpenSlackSettings={onOpenSlackSettings}
        onStopSync={stopDmSync}
        onResumeSync={resumeDmSync}
      />
    ) : throughSlackBot && slackView !== undefined ? (
      <SlackBotHint slack={slack} view={slackView} />
    ) : null;
  const reactionNote = throughSlackBot ? slackBotReactionNote : null;
  const slackConnection = slackView?.connection?.workspace;
  const slackConnected = slackConnection?.status === "connected";
  const role = entry.workspace.role;
  const canConnectSlack =
    slackView?.connection?.available === true && !slackConnected && canManageSlack(role);
  const inGeneral = channel !== undefined && conversation === undefined && channel.isGeneral;
  const linkedCount =
    shown?.channels.filter((each) => !isConversation(each) && isSyncedWithSlack(each)).length ?? 0;
  const slackStripWorkspace =
    inGeneral &&
    slackView !== undefined &&
    slackConnected &&
    linkedCount > 0 &&
    canInvitePeople(role)
      ? slackView
      : undefined;
  const openStudio = studioEnabled === true ? () => pages.go("studio") : null;
  const generalWelcome = inGeneral ? (
    <GeneralWelcome
      entry={entry}
      channel={channel}
      members={members}
      canPost={canPost}
      onTryStudio={studioEnabled === undefined ? undefined : openStudio}
      onInviteTeammates={() => pages.go("invite")}
      onConnectSlack={canConnectSlack ? onOpenSlackSettings : undefined}
    />
  ) : undefined;
  const editBlocked = slackLocked
    ? slackLockedReason
    : editBlockedReason(shownMessages?.editAvailability, shownLive?.connection === "reconnecting");
  // A box open already takes the focus back.
  const editLast = () =>
    mainEditing.focusOpenBox() ||
    editLastOf(
      shownMessages?.messages ?? [],
      shownMessages?.unsent ?? [],
      shownMessages?.deletes ?? [],
      editBlocked,
      mainEditing.start,
    );
  // Worked out once: the text boxes show it, and while it says the app is
  // offline the lists leave out their own "some may be missing" line.
  const queueLine = canPost ? sendQueueLine(shownMessages, messages.view?.unsentCounts) : null;
  // In place of the text boxes, the channel's and the thread's, for
  // someone who cannot post here.
  // Files dropped on the list go to its text box, where there is one.
  const fileDrop = useFileDrop(
    channel !== undefined && canPost ? draftPlaceOf(entry, channel, undefined) : null,
  );
  const postingBar =
    channel !== undefined && isArchived ? (
      <ArchivedBar
        channel={channel}
        onUnarchive={
          rules?.archive === "unarchive"
            ? (trigger) => {
                unarchiveOpener.current = trigger;
                unarchive.current?.openFor(channel, "unarchive");
              }
            : undefined
        }
      />
    ) : slackLocked && slackView !== undefined ? (
      <SlackConnectBar slack={slack} view={slackView} />
    ) : channel === undefined || canPost ? null : conversation !== undefined ? (
      <LeftWorkspaceBar entry={entry} conversation={conversation} />
    ) : (
      <ReadingBar entry={entry} channel={channel} channels={channels} />
    );
  const threadPanel = (
    target: ChannelEntry,
    open: NonNullable<typeof thread>,
    pane: ThreadPaneHeader | undefined,
    beside?: ThreadBeside,
  ) => (
    <ThreadPanel
      key={`thread ${channelKey(entry, target)} ${open.parentMessageId}`}
      entry={entry}
      channel={target}
      messages={messages}
      thread={open}
      postingBar={postingBar}
      queueLine={queueLine}
      composerHint={composerHint}
      reactionNote={reactionNote}
      typing={whoIsTyping(entry, target, { channels, members, messages, live }, (typing) =>
        threadTypers(typing, open.parentMessageId),
      )}
      focusWhenClosed={beside?.focusWhenClosed ?? focusHeading}
      mentions={composerMentions}
      editBlocked={editBlocked}
      canPost={canPost}
      pane={pane}
      beside={beside}
      // A search result's reply, beside the main list only: from the
      // Inbox or Home's Threads, the page shows the channel first.
      reveal={
        pane === undefined && shownMessages?.reveal?.threadParentId === open.parentMessageId
          ? shownMessages.reveal
          : undefined
      }
    />
  );
  // A list of messages and its text box (`listTextBox`), at least 360
  // wide, so an open thread's panel shrinks before the list does when the
  // window is narrower than its minimum (`createWindow`; macOS split view
  // can ignore it). Files dropped anywhere on it go to its text box
  // (`useFileDrop`).
  const listColumn = (reveal: RevealMessageView | undefined) =>
    channel === undefined ? null : (
      <div
        ref={listColumnRef}
        data-message-column=""
        className="flex min-w-[360px] flex-1 flex-col"
        {...fileDrop}
      >
        {/* A list that could not load still shows its channels, and says so
            in the sidebar; the messages say for themselves if they may be
            out of date, so nothing here stands in front of them. */}
        <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">
          {/* Saved shows them over its own list. */}
          {view.kind === "saved" ? null : notices}
        </div>
        {/* While files are dragged over the window, the drop area covers the list. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {canPost ? (
            <FileDropOverlay
              title={`Drop files to attach to ${placeName(channel, entry.accountId)}`}
            />
          ) : null}
          <MessagePane
            key={`messages ${channelKey(entry, channel)}`}
            entry={entry}
            channel={channel}
            messages={messages}
            canPost={canPost}
            offlineLineShown={queueLine?.kind === "offline"}
            newAfterSequence={newLineIn(
              unread,
              { accountId: entry.accountId, workspaceId: entry.workspace.id },
              channel.id,
            )}
            editing={mainEditing}
            editBlocked={editBlocked}
            reactionNote={reactionNote}
            mentions={composerMentions}
            emptyState={generalWelcome}
            // Read state is kept for listed channels the person is in only.
            canMarkUnread={channel.isInChannel && isListed}
            // The panel's thread; the Threads view shows no main list.
            activeThreadParentId={thread?.parentMessageId ?? null}
            reveal={reveal}
            find={reveal === undefined ? findHighlight : undefined}
          />
          {reveal === undefined && viewedHere !== null && sideDrawer.drawer === "search" ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
              <Button
                variant="outline"
                size="sm"
                data-jump-to-latest=""
                className="pointer-events-auto rounded-full shadow-sm"
                onClick={jumpToLatest}
              >
                Jump to latest
                <span aria-hidden="true">↓</span>
              </Button>
            </div>
          ) : null}
        </div>
        <SlackNotDeletedList
          rows={shownMessages?.slackNotDeleted ?? []}
          retrying={shownMessages?.slackRetrying ?? []}
          onRetry={retryActions.retrySlackSync}
        />
        <SendingPausedNotice
          // Per channel, so a Retry all still out shows nowhere else.
          key={`sending paused ${channelKey(entry, channel)}`}
          paused={shownMessages?.sendingPaused === true}
          onRetryAll={retryActions.retryAllUnsent}
        />
        {postingBar ?? (
          <MessageComposer
            key={`text box ${channelKey(entry, channel)}`}
            entry={entry}
            channel={channel}
            messages={messages}
            label={messageBoxLabel(channel, entry.accountId)}
            typing={whoIsTyping(
              entry,
              channel,
              { channels, members, messages, live },
              (typing) => typing.userIds,
            )}
            queueLine={queueLine}
            hint={composerHint}
            mentions={composerMentions}
            onEditLast={editLast}
          />
        )}
      </div>
    );

  const unarchiveDialog = (
    <ArchiveChannelDialog
      ref={unarchive}
      entry={entry}
      channels={channels}
      finalFocus={() =>
        unarchiveOpener.current?.isConnected === true ? unarchiveOpener.current : focusHeading()
      }
    />
  );

  if (view.kind !== "channel") {
    const parts: PickedPaneParts = {
      notices,
      viewerId: entry.accountId,
      channel,
      openThreadParentId: thread?.parentMessageId ?? null,
      threadPanel: (target, header, beside) =>
        thread === null ? null : threadPanel(target, thread, header, beside),
    };
    const savedTarget = view.kind === "saved" ? pages.savedPick?.target : undefined;
    const pickedSavedMessage =
      savedTarget === undefined
        ? undefined
        : [
            ...(shownMessages?.messages ?? noMessages),
            ...(thread === null || thread.parent === null ? [] : [thread.parent]),
            ...(thread?.replies ?? noMessages),
          ].findLast((each) => each.id === savedMessageIdOf(savedTarget));
    const isPickedSaved =
      pickedSavedMessage === undefined ? undefined : pickedSavedMessage.isSaved === true;
    return (
      <MentionPeopleContext value={mentionPeople}>
        {view.kind === "threads" ? (
          <ThreadsPane parts={parts} pane={view.pane} />
        ) : view.kind === "saved" ? (
          <SavedPage
            // Afresh for each workspace, as its list is.
            key={`${entry.accountId} ${entry.workspace.id}`}
            entry={entry}
            pages={pages}
            parts={parts}
            pane={view.pane}
            isPickedSaved={isPickedSaved}
            listColumn={listColumn}
          />
        ) : (
          <InboxPane parts={parts} pane={view.pane} listColumn={listColumn} />
        )}
        {unarchiveDialog}
      </MentionPeopleContext>
    );
  }

  return (
    // `ph-no-capture`: messages and the message box never reach session replay (`lib/analytics.ts`).
    <main className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-pane-border px-6">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <h1
            ref={heading}
            tabIndex={-1}
            className="flex min-w-0 items-center gap-1.5 text-base font-semibold outline-hidden"
          >
            {channel === undefined ? (
              <span title={entry.workspace.name} className="truncate">
                {entry.workspace.name}
              </span>
            ) : conversation === undefined ? (
              // Its text is the heading's name; it opens the channel's About.
              <button
                type="button"
                aria-expanded={details.tab === "about"}
                aria-controls={details.tab === null ? undefined : drawerId}
                onClick={() => toggleDetails("about")}
                className="-mx-1 flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                <ChannelLabel channel={channel} inHeading />
              </button>
            ) : (
              <ConversationHeading
                conversation={conversation}
                viewerId={entry.accountId}
                presenceOf={(userId) => presenceOf(shownLive, userId)}
              />
            )}
          </h1>
          {notifiable !== undefined &&
          isMutedIn(
            unread,
            { accountId: entry.accountId, workspaceId: entry.workspace.id },
            notifiable.id,
          ) ? (
            <MutedPill />
          ) : null}
          {/* After the heading, not in it: its name stays the channel's. */}
          {conversation === undefined && channel?.slack?.channelName !== undefined ? (
            <SlackSyncedMark slackName={channel.slack.channelName} />
          ) : null}
          {conversation === undefined && channel?.slack?.shared === true ? (
            <SharedChannelMark
              messages={shownMessages?.messages ?? noMessages}
              sharedInvite={channel.slack.sharedInvite}
            />
          ) : null}
          {dmHeaderMark !== null && conversation !== undefined ? (
            <SlackDmHeaderMark
              key={channelKey(entry, conversation)}
              mode={dmHeaderMark.mode}
              external={dmHeaderMark.external}
              onAction={dmHeaderMark.onAction}
            />
          ) : null}
          {conversation === undefined ? (
            <SlackHistoryPill history={channel?.slack?.history} />
          ) : null}
          <FavoriteButton
            entry={entry}
            channel={channel?.isInChannel === true && isListed ? channel : undefined}
            channels={channels}
          />
        </div>
        {channel === undefined || pinnedCount === 0 ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  data-pinned-button=""
                  aria-label={
                    pinnedCount === 1 ? "1 pinned message" : `${pinnedCount} pinned messages`
                  }
                  aria-expanded={sideDrawer.drawer === "pins"}
                  aria-controls={sideDrawer.drawer === null ? undefined : sideDrawerId}
                  onClick={() => toggleDrawer("pins")}
                  className={cn(
                    "gap-1 text-muted-foreground",
                    sideDrawer.drawer === "pins" && "bg-sidebar-accent font-medium text-foreground",
                  )}
                />
              }
            >
              <PinIcon aria-hidden="true" />
              {sideDrawer.drawer === "pins" ? `${pinnedCount} pinned` : pinnedCount}
            </TooltipTrigger>
            <TooltipContent side="bottom">Pinned messages</TooltipContent>
          </Tooltip>
        )}
        {channel === undefined || !canFind ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  data-search-button=""
                  aria-label={`Search in ${placeName(channel, entry.accountId)}`}
                  aria-keyshortcuts="Meta+F Control+F"
                  aria-expanded={sideDrawer.drawer === "search"}
                  aria-controls={sideDrawer.drawer === null ? undefined : sideDrawerId}
                  onClick={() => toggleDrawer("search")}
                  className={cn(
                    "gap-1 text-muted-foreground",
                    sideDrawer.drawer === "search" &&
                      "bg-sidebar-accent font-medium text-foreground",
                  )}
                />
              }
            >
              <SearchIcon aria-hidden="true" />
              Search
            </TooltipTrigger>
            <TooltipContent side="bottom">Search · ⌘F</TooltipContent>
          </Tooltip>
        )}
        {conversation === undefined ? null : (
          <ConversationPeopleCount conversation={conversation} viewerId={entry.accountId} />
        )}
        {channel === undefined || conversation !== undefined ? null : (
          <ChannelPeopleButton
            // A new channel on screen loads its own people.
            key={`people ${channelKey(entry, channel)}`}
            entry={entry}
            channel={channel}
            channels={channels}
            expanded={details.tab === "members"}
            controls={details.tab === null ? undefined : drawerId}
            onToggle={() => toggleDetails("members")}
          />
        )}
        {notifiable === undefined ? null : (
          <ChannelNotifyButton
            entry={entry}
            kind={kind}
            channel={notifiable}
            unread={unread}
            onOpenNotificationSettings={onOpenNotificationSettings}
          />
        )}
        <ChannelActions
          entry={entry}
          renamable={renamable}
          retainable={retainable}
          leavable={leavable}
          channels={channels}
          messages={messages}
          focusWhenGone={focusHeading}
        />
        <AddConversationPeopleButton
          entry={entry}
          conversation={addable}
          channels={channels}
          focusWhenGone={focusHeading}
        />
        <HideConversationButton
          entry={entry}
          conversation={hideable}
          channels={channels}
          focusWhenGone={focusHeading}
        />
      </header>
      {docsTab !== undefined && tabbedDocs !== null ? (
        <ConversationTabs tabs={docsTab} docs={tabbedDocs} panelId={docsPanelId} />
      ) : null}
      {channel !== undefined && conversation === undefined ? (
        <SlackSharedInviteBanner sharedInvite={channel.slack?.sharedInvite} />
      ) : null}
      {slackStripWorkspace !== undefined ? (
        <GeneralSlackStrip
          key={`slack strip ${entry.accountId} ${entry.workspace.id}`}
          entry={entry}
          linkedCount={linkedCount}
          members={members}
          slackWorkspace={slackStripWorkspace}
          slack={slack}
          pages={pages}
        />
      ) : null}
      {channel === undefined ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-6 text-center">
          {notices}
          <NoChannel entry={entry} shown={shown} channels={channels} pages={pages} />
        </div>
      ) : (
        <MentionPeopleContext value={mentionPeople}>
          <div className="flex min-h-0 flex-1">
            {docsShown ? (
              <ConversationDocsPanel
                id={docsPanelId}
                entry={entry}
                docs={tabbedDocs}
                notices={notices}
                creating={creatingDoc}
                onNewDoc={() => onNewDoc?.() ?? Promise.resolve(null)}
              />
            ) : (
              listColumn(undefined)
            )}
            {sideDrawer.drawer === "search" ? (
              <ChannelSearchDrawer
                key={`search ${channelKey(entry, channel)}`}
                id={sideDrawerId}
                scope={searchScope}
                search={search}
                people={searchPeople}
                viewedId={viewedHere?.messageId ?? null}
                onJump={jumpToHit}
                onSearchWorkspace={searchWorkspace}
                onClose={closeSideDrawer}
                focusWhenClosed={focusHeading}
              />
            ) : sideDrawer.drawer === "pins" ? (
              <ChannelPinsDrawer
                key={`pins ${channelKey(entry, channel)}`}
                id={sideDrawerId}
                entry={entry}
                channel={channel}
                placeName={placeName(channel, entry.accountId)}
                people={searchPeople}
                canUnpin={pinningOf(entry, channel).canUnpin}
                onJump={jumpToPin}
                onClose={closeSideDrawer}
                focusWhenClosed={focusHeading}
              />
            ) : details.tab !== null ? (
              <ChannelDetailsDrawer
                key={`details ${channelKey(entry, channel)}`}
                id={drawerId}
                entry={entry}
                channel={channel}
                channels={channels}
                members={members}
                messages={messages}
                live={live}
                unread={unread}
                pages={pages}
                tab={details.tab}
                onTabChange={details.show}
                onClose={details.close}
                settingsAllowed={{
                  notify: notifiable !== undefined,
                  retain: retainable !== undefined,
                  rename: renamable !== undefined,
                  archive: rules?.archive ?? null,
                  leave: leavable !== undefined,
                }}
                onOpenNotificationSettings={onOpenNotificationSettings}
                focusWhenClosed={focusHeading}
              />
            ) : thread === null ? null : (
              threadPanel(channel, thread, undefined)
            )}
          </div>
        </MentionPeopleContext>
      )}
      {unarchiveDialog}
    </main>
  );
}

/**
 * The line saying who is typing in `channel`, or `null`: in its own text
 * box, or in one thread, as `typistsOf` picks them from what the live view
 * says. Names come from what the window already has: the workspace's
 * members, then the channel's people, a conversation's people, then the
 * authors of its loaded messages and of the open thread's.
 */
function whoIsTyping(
  entry: AccountWorkspace,
  channel: ChannelEntry,
  sources: {
    channels: ChannelsController;
    members: MembersController;
    messages: MessagesController;
    live: LiveViewEncoded | undefined;
  },
  typistsOf: (typing: LiveTyping) => ReadonlyArray<string>,
) {
  const typing = liveOf(sources.live, entry)?.typing;
  if (typing === null || typing === undefined || typing.channelId !== channel.id) {
    return null;
  }
  const workspaceMembers = membersOf(sources.members, entry)?.members ?? [];
  const people = channelsOf(sources.channels, entry)?.people;
  const channelPeople = people?.channelId === channel.id ? people.people : [];
  const conversationPeople = channel.conversation?.people ?? [];
  const shown = messagesOf(sources.messages, entry, channel);
  const authors = [...(shown?.messages ?? []), ...(shown?.thread?.replies ?? [])].map(
    (message) => message.author,
  );
  return typingLine(
    namesOf(typistsOf(typing), [workspaceMembers, channelPeople, conversationPeople, authors]),
  );
}

type LiveTyping = NonNullable<WorkspaceLive["typing"]>;

/**
 * The key for the parts of the page that hold state about one channel.
 * The same workspace can be on screen through two accounts, with the same
 * channel ids, so the key names the account and the workspace as well:
 * otherwise switching accounts would keep the text box, and Enter would
 * post what was typed as one person as the other.
 */
function channelKey(entry: AccountWorkspace, channel: ChannelEntry) {
  return `${entry.accountId} ${entry.workspace.id} ${channel.id}`;
}

/** The page when no channel is on screen: loading, a failure, or none to show. */
function NoChannel({
  entry,
  shown,
  channels,
  pages,
}: {
  entry: AccountWorkspace;
  /** The channels view, when it is about `entry` (see `channelsOf`). */
  shown: WorkspaceChannels | undefined;
  channels: ChannelsController;
  pages: WorkspacePageController;
}) {
  if (shown === undefined || (shown.status === "loading" && shown.channels.length === 0)) {
    return (
      <p role="status" className="text-muted-foreground">
        Loading the channels…
      </p>
    );
  }
  if (shown.status === "unreachable") {
    return <CouldNotLoad channels={channels} />;
  }
  if (!canBrowseChannels(entry.workspace.role)) {
    return <p className="text-muted-foreground">You have not been added to any channel yet.</p>;
  }
  return (
    <section className="flex flex-col items-center gap-3">
      <p className="text-muted-foreground">You are not in any channel yet.</p>
      <BrowseChannelsButton pages={pages} />
    </section>
  );
}

/**
 * Try again for what did not reach Slack in the channel on screen, and
 * Retry all while sending is paused, each naming the channel, so a press
 * after it changed does nothing to another.
 */
function useRetryActions(
  messages: MessagesController,
  entry: AccountWorkspace,
  channel: ChannelEntry | undefined,
) {
  const { act } = messages;
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const channelId = channel?.id;
  return useMemo(
    () => ({
      retrySlackSync: (messageId: string) =>
        channelId === undefined
          ? Promise.resolve(undefined)
          : act(() => window.zeke.retrySlackSync(accountId, workspaceId, channelId, messageId)),
      // Retry all on the notice that sending is paused in the workspace.
      retryAllUnsent: () =>
        channelId === undefined
          ? Promise.resolve(undefined)
          : act(() => window.zeke.retryAllUnsent(accountId, workspaceId, channelId)),
    }),
    [act, accountId, workspaceId, channelId],
  );
}
