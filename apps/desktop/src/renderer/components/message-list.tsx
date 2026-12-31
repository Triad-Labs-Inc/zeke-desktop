import type {
  ChannelMessagesViewEncoded,
  MessageViewEncoded,
  RevealMessageView,
} from "@zeke/shared";
import { editOffIn } from "../lib/messageEdits.ts";
import { type ReactNode, useCallback, useMemo } from "react";
import {
  isConversation,
  isSyncedSlackDm,
  namesInWords,
  othersIn,
  placeName,
  slackPeopleIn,
} from "../lib/conversations.ts";
import { channelKeepOf, keptForLineOf } from "../lib/messageRetention.ts";
import { repliersKeyOf, threadExcerpt, unsentRepliesByThread } from "../lib/threads.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { type FindHighlight, useFindHighlights } from "../lib/useFindHighlights.ts";
import { useListScroll } from "../lib/useListScroll.ts";
import { MessageBarContext, useMessageBarStore } from "../lib/messageBar.ts";
import type { MessageEditing } from "../lib/useMessageEditing.ts";
import { DownloadAnnouncements } from "./message-files.tsx";
import { MessagePlaceContext, useMessagePlace } from "../lib/useMessageFiles.ts";
import { type MessagesController, messagesOf, useMessageActions } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { ComposerMentions } from "./mention-picker.tsx";
import { DeleteMessageDialog, useListDeleting } from "./message-delete.tsx";
import { EditBoxContext, useListEditing } from "./message-edit.tsx";
import { useListMarking } from "./message-marking.tsx";
import { pinningOf } from "../lib/pinning.ts";
import { ListReactionPicker, ListReactionTooltip, useListReacting } from "./message-reactions.tsx";
import { useListPreviewing } from "./link-preview.tsx";
import { SlackDmHistoryLine } from "./slack-dm-history.tsx";
import { SlackHistoryContext } from "./slack-history.tsx";
import { SlackProfiles } from "./slack-profile.tsx";
import {
  CouldNotLoadMessages,
  messageListClass,
  MessageRows,
  noThread,
  OlderMessages,
  type RowThread,
  UnsentRows,
} from "./message-rows.tsx";

/**
 * The messages of the channel on screen, between the page's header and the
 * text box: a quiet line while they load, when they could not load, or
 * when there are none yet, else the list. Messages the main process has,
 * from this run or from the local cache, are always shown; when the
 * server could not be asked for newer ones, a quiet line under them says
 * they may be out of date, never an error in their place.
 *
 * A conversation's history lines ("Ada added Linus and shared the
 * history") show as a quiet centred line between the messages, never as a
 * message from a person.
 *
 * The person's messages the server has not saved yet follow the loaded
 * ones, marked "Waiting to send", "Sending…" or "Not sent" (with Try
 * again and Delete); they show even before anything else has loaded.
 *
 * When the channel came on screen with unread messages, a "NEW"
 * line sits above the first of them someone else wrote
 * (`newAfterSequence`, from the main process's unread view), and stays
 * there while the channel is on screen.
 *
 * Search (⌘F, `channel-search-drawer.tsx`) and the pins mark the message
 * a result brought into view, on a grey tint inside a hairline, in
 * the middle of the list (`find`, `useFindHighlights`).
 *
 * A notification's click brings its message into view once
 * (`view.reveal`, through `useListScroll`). The Inbox asks the same of
 * its pick's message from the window (`reveal`), which stands in for the
 * main process's while it is given, and is not reported back.
 *
 * Every written message offers "Reply in thread" in the bar over it
 * (with More beside it), and one with replies the line under it; a reply sent with "Also send to" carries its
 * "replied to a thread" mark. Each opens the thread in the panel beside
 * the list (`thread-panel.tsx`); the rows are in `message-rows.tsx`.
 *
 * Every written message offers "Copy link" in More, and one someone else
 * wrote "Mark unread" and U, in a channel the person is in
 * (`message-marking.tsx`): the "NEW" line then moves above it.
 *
 * The person's own messages offer "Edit message" in More, and E: the edit
 * box opens in the message's place (`editing`, which the page shares with
 * the text box's Up arrow; `message-edit.tsx`). A message the person may
 * delete offers "Delete message…" in More, and Backspace: the list's one
 * confirmation opens (`message-delete.tsx`). Whoever may post here
 * reacts to a message from the bar over it, and with the pills under a
 * message that has reactions (`message-reactions.tsx`).
 *
 * A view about another channel (the main process has not replaced it yet)
 * counts as loading, so it never shows another channel's messages.
 */
export function MessagePane({
  entry,
  channel,
  messages,
  canPost,
  offlineLineShown = false,
  newAfterSequence = null,
  editing,
  editBlocked,
  reactionNote = null,
  mentions,
  emptyState,
  canMarkUnread = false,
  activeThreadParentId = null,
  reveal,
  find,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  canPost: boolean;
  /**
   * The text box's line says the app is offline: it stands in for the
   * quiet "some may be missing" line under the messages.
   */
  offlineLineShown?: boolean;
  /** The read position the "NEW" line follows, or `null` for none. */
  newAfterSequence?: number | null;
  /** The main list's edit box. */
  editing: MessageEditing;
  /** Why editing is off now, or `null` (`editBlockedReason`). */
  editBlocked: string | null;
  /** What the reactions say while they work, or `null` (`ListReacting.note`). */
  reactionNote?: string | null;
  /** Who the edit box's picker offers. */
  mentions: ComposerMentions;
  /** What stands in for "No messages yet." (#general's welcome, `general-welcome.tsx`). */
  emptyState?: ReactNode;
  /** Whether "Mark unread" is offered: the person is in the channel, and it is listed. */
  canMarkUnread?: boolean;
  /**
   * The message whose thread is open in the panel beside the list: its
   * row sits on the band and says "Viewing". `null` with none.
   */
  activeThreadParentId?: string | null;
  /** A message to bring into view once per `id`, asked by the window (the Inbox's pick). */
  reveal?: RevealMessageView | undefined;
  /** What find matched in the loaded messages, while it is open. */
  find?: FindHighlight | undefined;
}) {
  const view = messagesOf(messages, entry, channel);
  // The person's unsent messages show even before anything else has loaded.
  const hasUnsent = view !== undefined && view.unsent.length > 0;
  if (
    !hasUnsent &&
    (view === undefined || (view.status === "loading" && view.messages.length === 0))
  ) {
    return (
      <Centered>
        <p role="status" className="text-muted-foreground">
          Loading the messages…
        </p>
      </Centered>
    );
  }
  if (!hasUnsent && view.messages.length === 0 && view.status === "unreachable") {
    return (
      <Centered>
        <CouldNotLoadMessages messages={messages} inConversation={isConversation(channel)} />
      </Centered>
    );
  }
  // Older messages may exist even when none is loaded (the newest are
  // replies in threads): the list then offers them, never "No messages yet".
  if (!hasUnsent && view.messages.length === 0 && !view.hasOlder) {
    if (emptyState !== undefined && emptyState !== null) {
      return <Centered>{emptyState}</Centered>;
    }
    return (
      <Centered>
        <p className="font-medium">No messages yet.</p>
        {canPost ? <p className="text-muted-foreground">Write the first one below.</p> : null}
      </Centered>
    );
  }
  return (
    <MessageList
      entry={entry}
      channel={channel}
      view={view}
      messages={messages}
      canPost={canPost}
      offlineLineShown={offlineLineShown}
      newAfterSequence={newAfterSequence}
      editing={editing}
      editBlocked={editBlocked}
      reactionNote={reactionNote}
      mentions={mentions}
      canMarkUnread={canMarkUnread}
      activeThreadParentId={activeThreadParentId}
      reveal={reveal}
      find={find}
    />
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 overflow-y-auto px-6 text-center">
      {children}
    </div>
  );
}

/**
 * The loaded messages, oldest first, in a scrolling region that scrolls
 * as `useListScroll` says. The page that shows it keys it by channel, so
 * each channel starts with a fresh one. "Load older messages" at the top
 * loads them for the keyboard and screen readers, as scrolling near the
 * top does.
 *
 * A long history stays responsive without a virtual list or
 * `content-visibility: auto`: each row is laid out at its true height so
 * scrolling up past multi-line messages never triggers lazy height
 * expansion above the viewport, and each row is memoised on the plain
 * values it draws because every push from the main process carries fresh
 * objects.
 */
function MessageList({
  entry,
  channel,
  view,
  messages,
  canPost,
  offlineLineShown,
  newAfterSequence,
  editing,
  editBlocked,
  reactionNote,
  mentions,
  canMarkUnread,
  activeThreadParentId,
  reveal,
  find,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  view: ChannelMessagesViewEncoded;
  messages: MessagesController;
  canPost: boolean;
  offlineLineShown: boolean;
  newAfterSequence: number | null;
  editing: MessageEditing;
  editBlocked: string | null;
  reactionNote: string | null;
  mentions: ComposerMentions;
  canMarkUnread: boolean;
  activeThreadParentId: string | null;
  reveal: RevealMessageView | undefined;
  find: FindHighlight | undefined;
}) {
  const slackName = channel.slack?.channelName;
  const slackCopy = channel.slack?.history ?? null;
  // The line above the oldest copied message reads it; no row does.
  const slackHistory = useMemo(
    () => (slackName === undefined ? null : { channelName: slackName, history: slackCopy }),
    [slackName, slackCopy],
  );
  const actions = useMessageActions(messages, entry, channel);
  const { act } = messages;
  const onRevealed = useCallback(
    (id: number) =>
      void act(() =>
        window.zeke.revealHandled(entry.accountId, entry.workspace.id, channel.id, id),
      ),
    [act, entry.accountId, entry.workspace.id, channel.id],
  );
  const loadOlder = () =>
    messages.act(() =>
      window.zeke.loadOlderMessages(entry.accountId, entry.workspace.id, channel.id),
    );
  // The person's unsent messages come last: a new one counts as their own
  // new message, and so does one that moves into the list once saved.
  const last = view.messages.at(-1);
  const lastUnsent = view.unsent.at(-1);
  const { scroller, content, onScroll } = useListScroll({
    messages: view.messages,
    lastId: lastUnsent?.clientMessageId ?? last?.id,
    lastIsOwn: lastUnsent !== undefined || (last?.isOwn ?? false),
    older: { hasOlder: view.hasOlder, status: view.olderStatus, load: loadOlder },
    // Only the main process's ask is reported back, so it drops it. A
    // reply's is the thread panel's to bring into view and report.
    reveal: reveal ?? (view.reveal?.threadParentId === undefined ? view.reveal : undefined),
    onRevealed: reveal === undefined ? onRevealed : undefined,
  });
  useFindHighlights(content, find);
  const bar = useMessageBarStore();
  const filesPlace = useMessagePlace(entry, channel, null);
  const { listDeleting, ask, dialogRef } = useListDeleting({
    blocked: editBlocked,
    moderates: view.moderates,
    slackModerated: view.slackModerated === true,
    deletes: view.deletes,
    actions,
    content,
    bar,
  });
  const listReacting = useListReacting({
    canReact: canPost,
    blocked: editBlocked,
    note: reactionNote,
    failures: view.reactionFailures,
    actions,
  });
  const listPreviewing = useListPreviewing({
    canPost,
    blocked: editBlocked,
    changes: view.linkPreviewChanges,
    actions,
  });
  const { listEditing, place } = useListEditing({
    entry,
    channel,
    messages,
    mentions,
    editing,
    blocked: editOffIn(channel, editBlocked),
    edits: view.edits,
    rows: view.messages,
    deletes: view.deletes,
    droppedIds: view.droppedIds,
    actions,
    content,
    bar,
    askDelete: ask,
  });
  const listMarking = useListMarking({
    entry,
    channel,
    markUnread: canMarkUnread,
    content,
    bar,
    pinning: pinningOf(entry, channel),
  });

  const unsentReplies = useMemo(
    () => unsentRepliesByThread(view.unsentReplies),
    [view.unsentReplies],
  );
  const threadOf = useCallback(
    (message: MessageViewEncoded): RowThread => {
      if (message.reply !== null) {
        // A reply shown here: its mark and "Reply in thread" open its
        // thread, since a thread is one level deep.
        return {
          ...noThread,
          openThreadId: message.reply.parentMessageId,
          replyExcerpt: threadExcerpt(message.reply),
        };
      }
      const unsent = unsentReplies.get(message.id);
      return {
        openThreadId: message.id,
        replyExcerpt: null,
        replyCount: message.thread?.replyCount ?? 0,
        lastReplyAt: message.thread?.lastReplyAt ?? null,
        repliersKey: repliersKeyOf(message.thread?.recentRepliers ?? []),
        hasNew: message.thread?.hasNew ?? false,
        unsentWaiting: unsent?.waiting ?? 0,
        unsentNotSent: unsent?.notSent ?? 0,
        threadIsOpen: message.id === activeThreadParentId,
      };
    },
    [unsentReplies, activeThreadParentId],
  );

  const syncedDm = isConversation(channel) && isSyncedSlackDm(channel) ? channel : null;
  const hasLoadedOrMessages = view.messages.length > 0 || view.status === "loaded";
  const showDmHistoryLine = syncedDm !== null && !view.hasOlder && hasLoadedOrMessages;
  const oldestSlackSentAt = useMemo(
    () =>
      showDmHistoryLine
        ? (view.messages.find((message) => message.slackHistory === true)?.sentAt ?? null)
        : null,
    [showDmHistoryLine, view.messages],
  );

  return (
    <section
      ref={scroller}
      aria-label={`Messages in ${placeName(channel, entry.accountId)}`}
      onScroll={onScroll}
      // Where the focus goes after a delete when there is no text box (`listScroller`).
      data-list-scroller=""
      tabIndex={-1}
      // `relative` contains `sr-only` descendants within the list scroller.
      className="relative flex min-h-0 flex-1 flex-col overflow-y-auto outline-none [overflow-anchor:none]"
    >
      {/* `mt-auto` keeps a short history at the bottom, next to the text box. */}
      <div
        ref={content}
        className="mt-auto pt-4 pb-4"
        // Dims the pills while reacting is off: no pill renders for it.
        data-reacting-blocked={canPost && editBlocked !== null ? "" : undefined}
        {...bar.handlers}
      >
        {hasLoadedOrMessages || view.hasOlder ? (
          <OlderMessages
            hasOlder={view.hasOlder}
            olderStatus={view.olderStatus}
            noun="messages"
            start={syncedDm !== null ? null : startOf(channel, entry.accountId)}
            onLoad={loadOlder}
          />
        ) : null}
        {showDmHistoryLine ? (
          <SlackDmHistoryLine
            conversation={syncedDm}
            viewerId={entry.accountId}
            oldestSlackSentAt={oldestSlackSentAt}
          />
        ) : null}
        <KeptForLine
          line={keptForLineOf(channelKeepOf(channel, entry.workspace.messageRetention))}
        />
        <MessageBarContext value={bar}>
          <EditBoxContext value={place}>
            <MessagePlaceContext value={filesPlace}>
              <DownloadAnnouncements>
                <SlackProfiles>
                  <SlackHistoryContext value={slackHistory}>
                    <ol className={messageListClass}>
                      <MessageRows
                        messages={view.messages}
                        newAfterSequence={newAfterSequence}
                        olderToLoad={view.hasOlder}
                        slackHistoryLine={syncedDm === null}
                        viewerId={entry.accountId}
                        threadOf={threadOf}
                        editing={listEditing}
                        deleting={listDeleting}
                        reacting={listReacting}
                        previewing={listPreviewing}
                        marking={listMarking}
                        onOpenLink={messages.openLink}
                        onOpenInSlack={actions.openInSlack}
                        onOpenSlackFile={actions.openSlackFile}
                        onRetrySlack={actions.retrySlackSync}
                        slackRetrying={view.slackRetrying}
                        slackSent={view.slackSent}
                        onOpenThread={actions.openThread}
                      />
                      <UnsentRows
                        viewerId={entry.accountId}
                        rows={view.unsent}
                        marksReplies
                        onRetry={actions.retryUnsent}
                        onDelete={actions.deleteUnsent}
                        onOpenLink={messages.openLink}
                        onOpenThread={actions.openThread}
                      />
                    </ol>
                  </SlackHistoryContext>
                </SlackProfiles>
              </DownloadAnnouncements>
            </MessagePlaceContext>
          </EditBoxContext>
        </MessageBarContext>
        {view.status === "unreachable" && !offlineLineShown ? (
          <CouldNotLoadMessages
            messages={messages}
            inConversation={isConversation(channel)}
            quiet
          />
        ) : null}
      </div>
      {listMarking.reminderDialog}
      <DeleteMessageDialog
        ref={dialogRef}
        rows={view.messages}
        moderates={view.moderates}
        slackModerated={view.slackModerated === true}
        droppedIds={view.droppedIds}
        edits={view.edits}
        viewerId={entry.accountId}
        content={content}
        deleteMessage={actions.deleteMessage}
      />
      <ListReactionPicker reacting={listReacting} rows={view.messages} bar={bar} />
      <ListReactionTooltip reacting={listReacting} rows={view.messages} content={content} />
    </section>
  );
}

/**
 * "Messages here are kept for 30 days", between two hairlines at the top
 * of the loaded history, for everyone, while the channel keeps messages
 * for less than Forever (a conversation follows its workspace). Outside
 * the rows: no row reads it.
 */
function KeptForLine({ line }: { line: string | null }) {
  if (line === null) {
    return null;
  }
  return (
    <p className="flex items-center gap-3 px-6 pt-2 pb-1 text-xs text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      {line}
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </p>
  );
}

/**
 * What the top of the history says once nothing older is left: "This is
 * the start of #design", or of a conversation, named by its people.
 */
function startOf(channel: ChannelEntry, viewerId: string): ReactNode {
  if (!isConversation(channel)) {
    return (
      <>
        This is the start of <span className="wrap-anywhere">#{channel.name}</span>.
      </>
    );
  }
  if (channel.conversation.isNotes) {
    return "This is the start of your notes. Only you can see them.";
  }
  const otherNames = [
    ...othersIn(channel, viewerId).map((person) => person.name),
    ...slackPeopleIn(channel).map((person) => person.name),
  ];
  if (otherNames.length === 0) {
    return "This is the start of your notes. Only you can see them.";
  }
  return (
    <>
      This is the start of your conversation with{" "}
      <span className="wrap-anywhere">{namesInWords(otherNames)}</span>.
    </>
  );
}
