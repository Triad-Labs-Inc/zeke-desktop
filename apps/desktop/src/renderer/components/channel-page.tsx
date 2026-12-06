import type { ChannelNotify, LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { channelNotifyLabels, channelNotifyValues } from "@zeke/shared/notifySettings";
import {
  canAddPeopleToConversation,
  canBrowseChannels,
  canChangeMessageRetention,
  canCreateChannels,
  canCreateInvite,
  canHideConversation,
  canJoinChannel,
  canLeaveChannel,
  canPostInChannel,
  canPostInConversation,
  canRenameChannel,
} from "@zeke/shared/workspacePermissions";
import { EllipsisIcon } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ChannelEntry,
  type ChannelsController,
  channelsOf,
  selectedChannelOf,
  type WorkspaceChannels,
} from "../lib/useChannels.ts";
import {
  type ConversationEntry,
  isConversation,
  isSyncedSlackDm,
  messageBoxLabel,
  otherOfOneToOne,
  placeName,
} from "../lib/conversations.ts";
import { canCreateSharedChannelIn, slackOf, type SlackController } from "../lib/useSlack.ts";
import { type MentionPeople, MentionPeopleContext } from "../lib/mentionPeople.ts";
import { editBlockedReason, editLastOf } from "../lib/messageEdits.ts";
import { mentionCandidates, type NamedPerson } from "../lib/mentions.ts";
import { threadTypers } from "../lib/threads.ts";
import { namesOf, typingLine } from "../lib/typing.ts";
import { liveOf, presenceOf, type WorkspaceLive } from "../lib/useLive.ts";
import { leaveUnsentWarning, sendQueueLine, unsentCountOf } from "../lib/sendQueueLine.ts";
import type { MembersController, MembersPageController } from "../lib/useMembers.ts";
import { useMessageEditing } from "../lib/useMessageEditing.ts";
import { newLineIn, notifySettingIn, setChannelNotify } from "../lib/useUnread.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { isSyncedWithSlack } from "../lib/slackSync.ts";
import {
  isSlackLocked,
  postsThroughSlackBot,
  SlackBotHint,
  slackBotReactionNote,
  SlackConnectBar,
  slackLockedReason,
} from "./slack-connect-bar.tsx";
import { SlackDmComposerHint, SlackDmSyncedMark } from "./slack-dm-history.tsx";
import { SlackSharedInviteBanner } from "./slack-shared-channels.tsx";
import { SlackNotDeletedList } from "./slack-not-sent.tsx";
import { SendingPausedNotice } from "./sending-paused.tsx";
import { ChannelPeopleButton } from "./channel-people.tsx";
import { BrowseChannelsButton } from "./channel-browse.tsx";
import {
  ChannelLabel,
  CreateChannelDialog,
  type DialogOpener,
  RenameChannelDialog,
  SlackSyncedMark,
} from "./channels.tsx";
import { GeneralSlackStrip, GeneralWelcome } from "./general-welcome.tsx";
import { SlackHistoryPill } from "./slack-history.tsx";
import {
  AddConversationPeopleButton,
  candidatesOf,
  ConversationHeading,
  ConversationPeopleCount,
  HideConversationButton,
  loadCandidates,
} from "./conversations.tsx";
import { MessageComposer } from "./message-composer.tsx";
import type { ComposerMentions } from "./mention-picker.tsx";
import { MessagePane } from "./message-list.tsx";
import { FileDropOverlay, useFileDrop } from "./file-drop.tsx";
import { draftPlaceOf } from "../lib/useAttachments.ts";
import { ThreadPanel } from "./thread-panel.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { KeepMessagesDialog, type KeepMessagesRequest } from "./keep-messages-dialog.tsx";
import { KeepMessagesMenu } from "./keep-messages-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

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
 * "Conversation actions" menu holds only its notification setting, never
 * in the notes, where nobody else writes. In a
 * one-to-one whose other person left the workspace, a line saying so
 * replaces the text box.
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
  notices,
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
  /** The notices to show above the page. */
  notices: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = () => heading.current;
  const createChannel = useRef<DialogOpener>(null);
  const createChannelFrom = useRef<HTMLElement | null>(null);
  const shown = channelsOf(channels, entry);
  const channel = selectedChannelOf(shown);
  const conversation = channel !== undefined && isConversation(channel) ? channel : undefined;
  const kind = conversation === undefined ? "channel" : "conversation";
  const shownLive = liveOf(live, entry);
  const { composerMentions, mentionPeople } = useMentionSources(entry, channel, {
    channels,
    members,
    live: shownLive,
  });
  const actor = {
    role: entry.workspace.role,
    isInChannel: channel?.isInChannel ?? false,
    isCreator: channel?.isCreator ?? false,
  };
  const renamable =
    channel !== undefined && canRenameChannel({ kind, actor, isGeneral: channel.isGeneral })
      ? channel
      : undefined;
  const leavable =
    channel !== undefined &&
    channel.isInChannel &&
    canLeaveChannel({ kind, isGeneral: channel.isGeneral })
      ? channel
      : undefined;
  // Only someone in the channel has a setting there: not someone reading a
  // public channel they have not joined. Nobody else writes in the notes.
  // "Keep messages" is a channel's own, for owners and admins, once the
  // server said what it keeps (a conversation follows the workspace).
  const retainable =
    channel !== undefined &&
    conversation === undefined &&
    channel.messageRetention !== undefined &&
    canChangeMessageRetention(entry.workspace.role)
      ? channel
      : undefined;
  const notifiable =
    channel !== undefined &&
    channel.isInChannel &&
    (conversation === undefined || !conversation.conversation.isNotes)
      ? channel
      : undefined;
  const addable =
    conversation !== undefined &&
    canAddPeopleToConversation({
      isNotes: conversation.conversation.isNotes,
      slackPeople: conversation.conversation.slackPeople,
    })
      ? conversation
      : undefined;
  const hideable =
    conversation !== undefined &&
    canHideConversation({ isNotes: conversation.conversation.isNotes })
      ? conversation
      : undefined;
  const canPost =
    channel !== undefined &&
    canPostInChannel(channel) &&
    (conversation === undefined || canPostInConversation(conversation.conversation));
  const shownMessages = channel === undefined ? undefined : messagesOf(messages, entry, channel);
  const retryActions = useRetryActions(messages, entry, channel);
  const thread = shownMessages?.thread ?? null;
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
  const composerHint =
    canPost && syncedDm !== undefined ? (
      <SlackDmComposerHint
        conversation={syncedDm}
        viewerId={entry.accountId}
        slackView={slackView}
        onOpenSlackSettings={onOpenSlackSettings}
      />
    ) : throughSlackBot && slackView !== undefined ? (
      <SlackBotHint slack={slack} view={slackView} />
    ) : null;
  const reactionNote = throughSlackBot ? slackBotReactionNote : null;
  const slackConnection = slackView?.connection?.workspace;
  const slackConnected = slackConnection?.status === "connected";
  const role = entry.workspace.role;
  const inGeneral = channel !== undefined && conversation === undefined && channel.isGeneral;
  const linkedCount =
    shown?.channels.filter((each) => each.conversation === null && isSyncedWithSlack(each))
      .length ?? 0;
  const slackStripShown =
    inGeneral && slackConnected && linkedCount > 0 && canCreateInvite(role, "member");
  const generalWelcome = inGeneral ? (
    <GeneralWelcome
      entry={entry}
      channel={channel}
      members={members}
      canPost={canPost}
      slackConnected={slackConnected}
      onInviteTeammates={() => pages.show("members")}
      onCreateChannel={(from) => {
        createChannelFrom.current = from;
        createChannel.current?.open();
      }}
      onOpenSlackSettings={onOpenSlackSettings}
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
    slackLocked && slackView !== undefined ? (
      <SlackConnectBar slack={slack} view={slackView} />
    ) : channel === undefined || canPost ? null : conversation !== undefined ? (
      <LeftWorkspaceBar entry={entry} conversation={conversation} />
    ) : (
      <ReadingBar entry={entry} channel={channel} channels={channels} />
    );

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="window-drag flex h-12 shrink-0 items-center gap-1 border-b px-6">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <h1
            ref={heading}
            tabIndex={-1}
            className="flex min-w-0 items-center gap-1.5 font-display text-base/5 font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {channel === undefined ? (
              <span title={entry.workspace.name} className="truncate">
                {entry.workspace.name}
              </span>
            ) : conversation === undefined ? (
              <ChannelLabel channel={channel} inHeading />
            ) : (
              <ConversationHeading
                conversation={conversation}
                viewerId={entry.accountId}
                presenceOf={(userId) => presenceOf(shownLive, userId)}
              />
            )}
          </h1>
          {/* After the heading, not in it: its name stays the channel's. */}
          {conversation === undefined && channel?.slack?.channelName !== undefined ? (
            <SlackSyncedMark slackName={channel.slack.channelName} />
          ) : null}
          {syncedDm !== undefined ? (
            <SlackDmSyncedMark external={syncedDm.conversation.slack.external} />
          ) : null}
          {conversation === undefined ? (
            <SlackHistoryPill history={channel?.slack?.history} />
          ) : null}
        </div>
        {conversation === undefined ? null : (
          <ConversationPeopleCount conversation={conversation} viewerId={entry.accountId} />
        )}
        {channel === undefined || conversation !== undefined ? null : (
          <ChannelPeopleButton
            // A new channel on screen (the open one was found to be gone,
            // say) closes the dialog instead of showing the new channel's
            // name over people it has not loaded.
            key={`people ${channelKey(entry, channel)}`}
            entry={entry}
            channel={channel}
            channels={channels}
            members={members}
            live={live}
            pages={pages}
          />
        )}
        <ChannelActions
          entry={entry}
          kind={kind}
          notifiable={notifiable}
          unread={unread}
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
      {channel !== undefined && conversation === undefined ? (
        <SlackSharedInviteBanner sharedInvite={channel.slack?.sharedInvite} />
      ) : null}
      {slackStripShown ? (
        <GeneralSlackStrip
          key={`slack strip ${entry.accountId} ${entry.workspace.id}`}
          entry={entry}
          linkedCount={linkedCount}
          members={members}
          slack={slack}
          pages={pages}
        />
      ) : null}
      {canCreateChannels(role) ? (
        <CreateChannelDialog
          key={`create channel ${entry.accountId} ${entry.workspace.id}`}
          ref={createChannel}
          entry={entry}
          channels={channels}
          pages={pages}
          slackConnected={slackConnected}
          canCreateSharedChannel={canCreateSharedChannelIn(role, slackConnection)}
          finalFocus={() =>
            createChannelFrom.current?.isConnected === true
              ? createChannelFrom.current
              : focusHeading()
          }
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
            {/* At least 360 wide, so an open thread's panel shrinks before the
              list does when the window is narrower than its minimum
              (`createWindow`; macOS split view can ignore it). */}
            {/* A list of messages and its text box (`listTextBox`). */}
            {/* Files dropped anywhere on it go to its text box (`useFileDrop`). */}
            <div
              data-message-column=""
              className="flex min-w-[360px] flex-1 flex-col"
              {...fileDrop}
            >
              {/* A list that could not load still shows its channels, and says so
                in the sidebar; the messages say for themselves if they may be
                out of date, so nothing here stands in front of them. */}
              <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">{notices}</div>
              {/* While files are dragged over the window, the drop area covers the list. */}
              <div className="relative flex min-h-0 flex-1 flex-col">
                {canPost ? (
                  <FileDropOverlay
                    title={`Drop to add to ${placeName(channel, entry.accountId)}`}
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
                />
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
            {thread === null ? null : (
              <ThreadPanel
                key={`thread ${channelKey(entry, channel)} ${thread.parentMessageId}`}
                entry={entry}
                channel={channel}
                messages={messages}
                thread={thread}
                postingBar={postingBar}
                queueLine={queueLine}
                composerHint={composerHint}
                reactionNote={reactionNote}
                typing={whoIsTyping(
                  entry,
                  channel,
                  { channels, members, messages, live },
                  (typing) => threadTypers(typing, thread.parentMessageId),
                )}
                focusWhenClosed={focusHeading}
                mentions={composerMentions}
                editBlocked={editBlocked}
                canPost={canPost}
              />
            )}
          </div>
        </MentionPeopleContext>
      )}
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
  const membersView = sources.members.view?.workspace;
  const workspaceMembers =
    membersView?.accountId === entry.accountId && membersView.workspaceId === entry.workspace.id
      ? membersView.members
      : [];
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
 * What mentions need on this page, from what the window already has: the
 * picker's people (`mentionCandidates`: the channel's people, from its
 * loaded people or a conversation's, then the workspace's members, or for
 * a guest only the people they may message), the words and the count for
 * the warning, presence, and the people at hand for what the server has
 * not named yet (`MentionPeople`). Built once per change of its sources,
 * so the rows that read the people at hand do not render again for
 * nothing.
 */
function useMentionSources(
  entry: AccountWorkspace,
  channel: ChannelEntry | undefined,
  sources: {
    channels: ChannelsController;
    members: MembersController;
    live: WorkspaceLive | undefined;
  },
): { composerMentions: ComposerMentions; mentionPeople: MentionPeople } {
  const { channels, members, live } = sources;
  const membersView = members.view?.workspace;
  const workspaceMembers =
    membersView?.accountId === entry.accountId && membersView.workspaceId === entry.workspace.id
      ? membersView.members
      : undefined;
  const peopleView = channelsOf(channels, entry)?.people;
  const conversationPeople = channel?.conversation?.people;
  const loadedPeople =
    channel !== undefined &&
    peopleView?.channelId === channel.id &&
    (peopleView.status === "loaded" || peopleView.people.length > 0)
      ? peopleView.people
      : undefined;
  const messageable = candidatesOf(channels, entry)?.people;
  const isGuest = entry.workspace.role === "guest";
  const inChannel = channel !== undefined && channel.conversation === null;
  const readerId = entry.accountId;

  const candidates = useMemo(
    () =>
      mentionCandidates({
        readerId,
        isGuest,
        workspaceMembers: (workspaceMembers ?? []).filter((member) => !member.accessEnded),
        messageable: messageable ?? [],
        channelPeople: conversationPeople?.filter((person) => person.isInWorkspace) ?? loadedPeople,
      }),
    [readerId, isGuest, workspaceMembers, messageable, conversationPeople, loadedPeople],
  );

  const mentionPeople = useMemo((): MentionPeople => {
    const people = new Map<string, NamedPerson>();
    for (const list of [workspaceMembers, messageable, loadedPeople, conversationPeople]) {
      for (const person of list ?? []) {
        people.set(person.userId, person);
      }
    }
    return { people: [...people.values()], inChannel };
  }, [workspaceMembers, messageable, loadedPeople, conversationPeople, inChannel]);

  const composerMentions: ComposerMentions = {
    candidates,
    inChannel,
    channelName: channel?.name ?? "",
    peopleInChannel: channel?.memberCount ?? 0,
    presenceOf: (userId) => presenceOf(live, userId),
    onPickerOpen: () => {
      // A guest's picker lists the people they may message, loaded once.
      if (isGuest && messageable === undefined) {
        void loadCandidates(channels, entry);
      }
    },
  };
  return { composerMentions, mentionPeople };
}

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
      <BrowseChannelsButton entry={entry} channels={channels} pages={pages} look="button" />
    </section>
  );
}

/**
 * In place of the text box, for a public channel the person reads without
 * having joined it: "Join to post", when they may join. Once they join,
 * the channel is theirs and the text box replaces this.
 */
function ReadingBar({
  entry,
  channel,
  channels,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
}) {
  return (
    <div className="shrink-0 px-6 pb-7">
      {/* As tall as the empty text box (80), with the space the box keeps
          under it for its quiet line (28), so nothing moves when one replaces
          the other (`message-composer.tsx`). */}
      <div className="flex min-h-[80px] flex-wrap items-center gap-3 rounded-lg border bg-muted/40 py-[7px] pr-[7px] pl-3.5">
        <p className="min-w-0 flex-1 text-muted-foreground">
          You are reading <span className="wrap-anywhere">#{channel.name}</span>.
        </p>
        {canJoinChannel({
          kind: "channel",
          role: entry.workspace.role,
          visibility: channel.visibility,
        }) ? (
          <Button
            onClick={() =>
              channels.act(() =>
                window.zeke.joinChannel(entry.accountId, entry.workspace.id, channel.id),
              )
            }
          >
            Join to post
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * In place of the text box, in a one-to-one whose other person is no
 * longer in the workspace: nobody would read a new message there. Messages
 * already waiting to send still show in the list with their state.
 */
function LeftWorkspaceBar({
  entry,
  conversation,
}: {
  entry: AccountWorkspace;
  conversation: ConversationEntry;
}) {
  const other = otherOfOneToOne(conversation, entry.accountId);
  return (
    <div className="shrink-0 px-6 pb-7">
      {/* As tall as the empty text box (80), with the space the box keeps
          under it for its quiet line (28), so nothing moves when one replaces
          the other (`message-composer.tsx`). */}
      <div className="flex min-h-[80px] items-center rounded-lg border bg-muted/40 py-[7px] pr-[7px] pl-3.5">
        <p className="min-w-0 flex-1 text-muted-foreground">
          <span className="wrap-anywhere">{other?.name ?? "This person"}</span> is no longer in this
          workspace.
        </p>
      </div>
    </div>
  );
}

function CouldNotLoad({ channels }: { channels: ChannelsController }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-3">
      <p role="alert">Zeke could not load the channels in this workspace.</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => channels.act(() => window.zeke.refreshChannels())}
      >
        Try again
      </Button>
    </div>
  );
}

/**
 * The header's "Channel actions" button and its menu: the person's own
 * notification setting ("Notify me about") for a channel they are in
 * (`notifiable`), then "Keep messages" for an owner or admin
 * (`retainable`, `KeepMessagesMenu`), then Rename and Leave channel, each only when the page
 * passes its channel (`renamable`, `leavable`), and no button at all when
 * none applies. For a conversation it is "Conversation actions", with the
 * setting alone and without "Mentions only". Choosing a setting keeps the
 * menu open; the main process shows it at once and puts it back, with the
 * channels notice, if the server refuses. Rename and Leave each open their
 * dialog, which is rendered here, outside the menu, so it stays open once
 * the menu closes. Closing a dialog gives focus back to the button, or to
 * `focusWhenGone` when the button has gone meanwhile.
 */
function ChannelActions({
  entry,
  kind,
  notifiable,
  unread,
  renamable,
  retainable,
  leavable,
  channels,
  messages,
  focusWhenGone,
}: {
  entry: AccountWorkspace;
  kind: "channel" | "conversation";
  notifiable: ChannelEntry | undefined;
  unread: UnreadViewEncoded | undefined;
  renamable: ChannelEntry | undefined;
  retainable: ChannelEntry | undefined;
  leavable: ChannelEntry | undefined;
  channels: ChannelsController;
  messages: MessagesController;
  focusWhenGone: () => HTMLElement | null;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const rename = useRef<DialogOpener>(null);
  const leave = useRef<DialogOpener>(null);
  const [asking, setAsking] = useState<KeepMessagesRequest | null>(null);
  const focusAfterDialog = () => (trigger.current?.isConnected ? trigger.current : focusWhenGone());
  const label = kind === "conversation" ? "Conversation actions" : "Channel actions";
  const workspace = { accountId: entry.accountId, workspaceId: entry.workspace.id };
  // A conversation has no mentions to choose apart from its messages.
  const choices = channelNotifyValues.filter(
    (choice) => kind === "channel" || choice !== "mentions",
  );

  // The menu's sections, each only when something in it applies, with a
  // separator between neighbours.
  const sections: Array<{ key: string; items: ReactNode }> = [];
  if (notifiable !== undefined) {
    sections.push({
      key: "notify",
      items: (
        <DropdownMenuRadioGroup<ChannelNotify>
          value={notifySettingIn(unread, workspace, notifiable.id)}
          onValueChange={(setting) => setChannelNotify(workspace, notifiable.id, setting)}
        >
          <DropdownMenuLabel>Notify me about</DropdownMenuLabel>
          {choices.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice}>
              {channelNotifyLabels[choice]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      ),
    });
  }
  if (retainable !== undefined) {
    sections.push({
      key: "keep",
      items: <KeepMessagesMenu entry={entry} channel={retainable} onAsk={setAsking} />,
    });
  }
  if (renamable !== undefined || leavable !== undefined) {
    sections.push({
      key: "channel",
      items: (
        <>
          {renamable === undefined ? null : (
            <DropdownMenuItem onSelect={() => rename.current?.open()}>Rename</DropdownMenuItem>
          )}
          {leavable === undefined ? null : (
            <DropdownMenuItem onSelect={() => leave.current?.open()}>
              Leave channel
            </DropdownMenuItem>
          )}
        </>
      ),
    });
  }

  return (
    <>
      {sections.length === 0 ? null : (
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={<Button ref={trigger} variant="ghost" size="icon" aria-label={label} />}
                />
              }
            >
              <EllipsisIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">{label}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent>
            {sections.map((section, index) => (
              <Fragment key={section.key}>
                {index === 0 ? null : <DropdownMenuSeparator />}
                {section.items}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <RenameChannelDialog
        ref={rename}
        entry={entry}
        channel={renamable}
        channels={channels}
        finalFocus={focusAfterDialog}
      />
      <LeaveChannelDialog
        ref={leave}
        entry={entry}
        channel={leavable}
        channels={channels}
        messages={messages}
        finalFocus={focusAfterDialog}
      />
      <KeepMessagesDialog request={asking} onClose={() => setAsking(null)} />
    </>
  );
}

/**
 * Leave channel's confirmation, opened from the "Channel actions" menu
 * through `ref`, for a channel the person may leave; the page passes no
 * `channel` otherwise, as for `RenameChannelDialog`. The question names
 * the channel it was opened for. After leaving, the selection moves on,
 * usually to "general", which nobody leaves, so the menu's button may go;
 * closing puts focus on `finalFocus`.
 */
function LeaveChannelDialog({
  ref,
  entry,
  channel,
  channels,
  messages,
  finalFocus,
}: {
  ref: Ref<DialogOpener>;
  entry: AccountWorkspace;
  channel: ChannelEntry | undefined;
  channels: ChannelsController;
  messages: MessagesController;
  finalFocus: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ChannelEntry | undefined>(undefined);
  // Leaving deletes what the person wrote there and the server never saved.
  const unsent =
    target === undefined
      ? 0
      : unsentCountOf(messages.view?.unsentCounts, entry.accountId, entry.workspace.id, target.id);
  const warning = leaveUnsentWarning(
    unsent,
    messages.view?.uncheckedAccounts.includes(entry.accountId) ?? false,
  );

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    if (channel === undefined) {
      return;
    }
    setTarget(channel);
    setOpen(true);
  };

  useImperativeHandle(ref, () => ({ open: () => changeOpen(true) }));

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave #{target?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {target !== undefined &&
            canJoinChannel({
              kind: "channel",
              role: entry.workspace.role,
              visibility: target.visibility,
            })
              ? "You can join it again from Browse channels."
              : "You will need someone in it to add you back."}
            {warning === null ? null : ` ${warning}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() =>
              target === undefined
                ? undefined
                : channels.act(() =>
                    window.zeke.leaveChannel(entry.accountId, entry.workspace.id, target.id),
                  )
            }
          >
            {warning === null ? "Leave" : "Leave anyway"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
