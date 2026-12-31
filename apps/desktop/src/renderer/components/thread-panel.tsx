import type { ChannelMessagesViewEncoded, RevealMessageView } from "@zeke/shared";
import { ArrowUpRightIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { alsoSendLabel, alsoSentLabel, isConversation, placeName } from "../lib/conversations.ts";
import { DownloadAnnouncements } from "./message-files.tsx";
import { MessagePlaceContext, useMessagePlace } from "../lib/useMessageFiles.ts";
import type { SendQueueLine } from "../lib/sendQueueLine.ts";
import {
  barAttribute,
  focusRowActions,
  MessageBarContext,
  useMessageBarStore,
} from "../lib/messageBar.ts";
import { editLastOf, editOffIn } from "../lib/messageEdits.ts";
import { isInsidePopup } from "../lib/modalDialog.ts";
import { repliesCount } from "../lib/threads.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { useListScroll } from "../lib/useListScroll.ts";
import { type MessageEditing, useMessageEditing } from "../lib/useMessageEditing.ts";
import { draftKeyOf, type MessagesController, useMessageActions } from "../lib/useMessages.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { MessageComposer } from "./message-composer.tsx";
import { FileDropOverlay, useFileDrop } from "./file-drop.tsx";
import { draftPlaceOf } from "../lib/useAttachments.ts";
import { cn } from "../lib/utils.ts";
import { type ComposerMentions, noComposerMentions } from "./mention-picker.tsx";
import { ListReactionPicker, ListReactionTooltip, useListReacting } from "./message-reactions.tsx";
import { useListPreviewing } from "./link-preview.tsx";
import { SlackProfiles } from "./slack-profile.tsx";
import { DeleteMessageDialog, useListDeleting } from "./message-delete.tsx";
import { EditBoxContext, useListEditing } from "./message-edit.tsx";
import { useListMarking } from "./message-marking.tsx";
import { pinningOf } from "../lib/pinning.ts";
import {
  CouldNotLoadMessages,
  messageListClass,
  MessageRows,
  OlderMessages,
  offersNoThread,
  UnsentRows,
} from "./message-rows.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { ThreadDeletedRescue } from "./thread-deleted-rescue.tsx";
import { ThreadFollowButton } from "./thread-follow-button.tsx";

type OpenThread = NonNullable<ChannelMessagesViewEncoded["thread"]>;

/**
 * The panel as Home's Threads view and the Inbox show it, filling the
 * main column: "Thread in #channel", and "View in #channel ↗", which goes
 * back to Chats on the thread's message. It has no Close there: picking
 * another thread in the list is how it changes.
 */
export interface ThreadPaneHeader {
  /** "#general" or the conversation's title (`threadPlaceWords`). */
  readonly placeWords: string;
  /** "View in #general" or "View in DM". */
  readonly viewInLabel: string;
  readonly onViewIn: () => void;
  /** More buttons for the header, before Follow (the Inbox's Mark read). */
  readonly actions?: ReactNode;
  /** A reply to bring into view once it is drawn (the Inbox's item), once per `id`. */
  readonly reveal?: RevealMessageView | undefined;
}

/** What Saved adds to the side panel, which it shows beside its own list. */
export interface ThreadBeside {
  /** Under the panel's header: what may be done with the saved message. */
  readonly band: ReactNode;
  /** A reply to bring into view once it is drawn, once per `id`. */
  readonly reveal: RevealMessageView | undefined;
  /** Closes the panel: the list lets go of its pick, and of the thread. */
  readonly onClose: () => void;
  /** Where the focus goes when what opened the panel is gone. */
  readonly focusWhenClosed: () => HTMLElement | null;
}

/**
 * The thread open beside the main list (`channel.thread` in the messages
 * view, the only state about it; the window keeps no copy): a header
 * saying where it is, with Close; the message the thread hangs under; how
 * many replies it has; the replies, oldest first, drawn by the main list's
 * own rows (`message-rows.tsx`) and scrolled by the same rule
 * (`useListScroll`); the person's unsent replies after them, with Try
 * again and Delete; who is typing in this thread; and its own text box
 * (`MessageComposer` with `reply`), with "Also send to" under it, unchecked
 * for each thread and again after each send.
 *
 * The page keys it by thread, so opening another starts afresh. It takes
 * the focus when it opens (its text box, or its heading when there is
 * none) and Escape closes it, giving the focus back to whatever opened it,
 * or `focusWhenClosed` when that is gone. When the channel changes, the
 * main process closes the thread and the page shows none.
 *
 * The person's own messages in it (the parent and their replies) can be
 * edited in place, with an edit box of the panel's own
 * (`useMessageEditing`); Up arrow in its empty text box edits their last
 * reply. Escape inside an edit box cancels the edit, never the panel, and
 * so does Escape in a dialog opened from the panel (the delete
 * confirmation, the broadcast warning): it closes the dialog only. The
 * messages the person may delete there can be deleted, with the panel's
 * own confirmation (`message-delete.tsx`). Once the thread's parent is
 * deleted with no reply left (`deleted`), the panel keeps what the person
 * wrote there to copy (`ThreadDeletedRescue`), with Close. The focus
 * fallen to the page's body with the text box goes to Close only after a
 * delete the person confirmed themselves; deleted elsewhere while they
 * typed, it goes to the panel itself, never onto a button their next
 * Space or Enter would press. A reply also sent to the main list says
 * so ("Also sent to #general", `alsoSentLabel`).
 *
 * Its header has Follow or "✓ Following" (`ThreadFollowButton`) once the
 * thread's message is loaded. Replies past what the person had seen when
 * the thread opened sit under a "NEW" line (`newAfterSequence`,
 * which the main process decides once, before marking the thread read).
 * With `pane`, it is Home's Threads view's or the Inbox's pane
 * (`ThreadPaneHeader`).
 */
export function ThreadPanel({
  entry,
  channel,
  messages,
  thread,
  postingBar,
  queueLine,
  typing,
  focusWhenClosed,
  mentions = noComposerMentions,
  editBlocked,
  canPost,
  composerHint = null,
  reactionNote = null,
  pane,
  beside,
  reveal,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  thread: OpenThread;
  /**
   * What stands in place of the text box when the person cannot post
   * here ("Join #channel"), as under the main list; `null` when they can.
   */
  postingBar: ReactNode;
  /** The send queue's line, the same as the channel's box shows (`sendQueueLine`). */
  queueLine: SendQueueLine | null;
  /** "Ada is typing…" in this thread, or `null`. */
  typing: string | null;
  focusWhenClosed: () => HTMLElement | null;
  /** Who its text box's picker offers (see `ComposerMentions`). */
  mentions?: ComposerMentions;
  /** Why editing is off now, or `null` (`editBlockedReason`). */
  editBlocked: string | null;
  /** Whether the person may post here: whoever may also reacts. */
  canPost: boolean;
  /** The line under its text box about who a reply goes as (`MessageComposer`'s `hint`). */
  composerHint?: ReactNode;
  /** What the reactions say while they work, or `null` (`ListReacting.note`). */
  reactionNote?: string | null;
  /** Shown as Home's Threads view's or the Inbox's pane, filling the main column. */
  pane?: ThreadPaneHeader | undefined;
  /** Shown beside Saved's list, not the channel's. */
  beside?: ThreadBeside | undefined;
  /**
   * The main process's ask to bring one of its replies into view (a search
   * result's reply, `RevealMessageView.threadParentId`): reported back once
   * done, so it drops it. A list's own `reveal` wins, and is not reported.
   */
  reveal?: RevealMessageView | undefined;
}) {
  const { act } = messages;
  const onRevealed = useCallback(
    (id: number) =>
      void act(() =>
        window.zeke.revealHandled(entry.accountId, entry.workspace.id, channel.id, id),
      ),
    [act, entry.accountId, entry.workspace.id, channel.id],
  );
  const listReveal = pane?.reveal ?? beside?.reveal;
  // The page keys the panel by its thread: its edit box starts afresh too.
  const editing = useMessageEditing(thread.parentMessageId);
  // A box open already takes the focus back.
  const editLast = () =>
    editing.focusOpenBox() ||
    editLastOf(
      thread.replies,
      thread.unsent,
      messages.view?.channel?.deletes ?? [],
      editBlocked,
      editing.start,
    );
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // What had the focus when the panel opened: the button that opened it.
  const [opener] = useState(() => document.activeElement);
  // The bar mounts on one row at a time (`lib/messageBar.ts`): an opener in
  // it may be gone by the time the panel closes.
  const [openerBar] = useState(() => {
    const row = opener?.closest(`[${barAttribute}]`)?.closest("[data-message-id]");
    const label = opener?.getAttribute("aria-label");
    return row == null || label == null ? null : { row, label };
  });
  const [alsoInChannel, setAlsoInChannel] = useState(false);
  const panel = useRef<HTMLElement>(null);
  // Whether the person's own delete of the parent was out (or failed and
  // not cancelled) when the thread turned deleted: only then may Close
  // take the focus.
  const ownDeleteOfParent = useRef(false);
  const deletesParent = (messages.view?.channel?.deletes ?? []).some(
    (pending) => pending.messageId === thread.parentMessageId,
  );
  useEffect(() => {
    if (deletesParent) {
      ownDeleteOfParent.current = true;
    } else if (thread.status !== "deleted") {
      ownDeleteOfParent.current = false;
    }
  }, [deletesParent, thread.status]);
  /** The panel turned deleted: where the focus goes if it fell to the page's body. */
  const focusAfterDeleted = (closeButton: HTMLElement | null) => {
    const active = document.activeElement;
    if (active !== null && active !== document.body) {
      return;
    }
    (ownDeleteOfParent.current ? closeButton : panel.current)?.focus();
  };
  const { parent } = thread;
  const canReply = parent !== null && thread.status !== "not-found";
  const hasTextBox = canReply && postingBar === null;
  // Files dropped on the panel go to its reply box, where there is one.
  const fileDrop = useFileDrop(
    hasTextBox ? draftPlaceOf(entry, channel, thread.parentMessageId) : null,
  );

  // The text box takes the focus by itself (`autoFocus`); without one
  // when the panel opens, the heading does. Decided once: a text box that
  // appears later (the thread loaded) takes it itself.
  const [focusHeading] = useState(!hasTextBox);
  useEffect(() => {
    if (focusHeading) {
      heading.current?.focus();
    }
  }, [focusHeading]);

  const close = () => {
    if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
      opener.focus();
    } else if (
      // Opened from a message's bar, which went with the pointer: the same
      // button of that row's bar, which comes back for it.
      openerBar === null ||
      !openerBar.row.isConnected ||
      !focusRowActions(openerBar.row, openerBar.label)
    ) {
      focusWhenClosed()?.focus();
    }
    if (beside !== undefined) {
      // The list closes the thread with its pick.
      beside.onClose();
      return Promise.resolve();
    }
    return messages.act(() =>
      window.zeke.closeThread(entry.accountId, entry.workspace.id, channel.id),
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Escape while an input method composes a word cancels the word only,
    // and Escape in the text box while its mention picker is open closes
    // the picker only. UI SDK marks the picker's text box as a list's
    // owner (`aria-haspopup="listbox"`), with `data-open` while the list is
    // open; the box keeps the Textarea's own `data-slot`. An Escape from
    // inside an edit box is the edit's, and one pressed inside an open
    // popover, dialog or menu is that popup's, wherever it renders
    // (`isInsidePopup`): it closes the popup alone, never the panel and
    // an edit open in it.
    if (
      pane !== undefined ||
      event.key !== "Escape" ||
      event.nativeEvent.isComposing ||
      isInsidePopup(event.target) ||
      (event.target instanceof Element &&
        (event.target.matches('textarea[aria-haspopup="listbox"][data-open]') ||
          event.target.closest("[data-message-edit]") !== null))
    ) {
      return;
    }
    event.preventDefault();
    void close();
  };

  return (
    <aside
      ref={panel}
      // Focusable from code only: where the focus goes when what had it goes.
      tabIndex={-1}
      aria-labelledby={titleId}
      // A list of messages and its text box (`listTextBox`).
      data-message-column=""
      onKeyDown={onKeyDown}
      {...fileDrop}
      // 400 pixels wide, which the window's minimum width leaves room for
      // (`createWindow`). It shrinks only when the window is narrower
      // still (macOS split view can ignore the minimum): the main list
      // keeps its own minimum of 360 (`channel-page.tsx`).
      // In the Threads view, the main column's width.
      // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
      className={cn(
        "ph-no-capture flex min-w-0 flex-col bg-background outline-none",
        pane === undefined ? "w-[400px] shrink border-l border-pane-border" : "flex-1",
      )}
    >
      <header
        className={cn(
          "flex h-12 shrink-0 items-center gap-2 border-b border-pane-border pr-2",
          pane === undefined ? "pl-4" : "pl-6",
        )}
      >
        <h2
          id={titleId}
          ref={heading}
          tabIndex={-1}
          className={cn(
            "text-sm font-semibold outline-hidden",
            pane !== undefined && "min-w-0 truncate",
          )}
        >
          {pane === undefined ? "Thread" : `Thread in ${pane.placeWords}`}
        </h2>
        {pane === undefined ? (
          <span className="min-w-0 flex-1 truncate text-detail text-muted-foreground">
            {placeName(channel, entry.accountId)}
          </span>
        ) : (
          <span className="min-w-0 flex-1">
            <Button
              variant="link"
              size="inline"
              className="text-muted-foreground"
              onClick={pane.onViewIn}
            >
              {pane.viewInLabel}
              <ArrowUpRightIcon aria-hidden="true" />
            </Button>
          </span>
        )}
        {pane?.actions}
        {parent === null || thread.status === "deleted" || thread.status === "not-found" ? null : (
          <ThreadFollowButton
            entry={entry}
            channel={channel}
            parentMessageId={thread.parentMessageId}
            following={thread.following}
          />
        )}
        {pane === undefined ? (
          <Button variant="ghost" size="icon-sm" aria-label="Close thread" onClick={close}>
            <XIcon aria-hidden="true" />
          </Button>
        ) : null}
      </header>
      {beside?.band}
      {/* While files are dragged over the window, the drop area covers the thread. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {hasTextBox ? <FileDropOverlay title="Drop files to attach to the reply" /> : null}
        <ThreadBody
          entry={entry}
          channel={channel}
          messages={messages}
          thread={thread}
          queueLine={queueLine}
          onClose={close}
          focusAfterDeleted={focusAfterDeleted}
          editing={editing}
          editBlocked={editBlocked}
          reactionNote={reactionNote}
          canPost={canPost}
          mentions={mentions}
          reveal={listReveal ?? reveal}
          onRevealed={listReveal === undefined && reveal !== undefined ? onRevealed : undefined}
        />
      </div>
      {!canReply
        ? null
        : (postingBar ?? (
            <MessageComposer
              entry={entry}
              channel={channel}
              messages={messages}
              mentions={mentions}
              label="Reply in thread"
              placeholder="Reply…"
              reply={{ parentMessageId: thread.parentMessageId, alsoInChannel }}
              autoFocus
              typing={typing}
              queueLine={queueLine}
              hint={composerHint}
              onQueued={() => setAlsoInChannel(false)}
              onEditLast={editLast}
              footer={
                <label className="mt-0.5 flex w-fit items-center gap-2 text-detail text-muted-foreground">
                  <Checkbox
                    checked={alsoInChannel}
                    onCheckedChange={(next) => setAlsoInChannel(next === true)}
                  />
                  {alsoSendLabel(channel)}
                </label>
              }
            />
          ))}
    </aside>
  );
}

/**
 * What the panel shows between its header and its text box, by the
 * thread's status. A deleted 0-reply parent shows `ThreadDeletedRescue`;
 * other non-loaded statuses show `ThreadStatus`, which keeps any unsent
 * replies reachable underneath.
 */
function ThreadBody({
  entry,
  channel,
  messages,
  thread,
  queueLine,
  onClose,
  focusAfterDeleted,
  editing,
  editBlocked,
  reactionNote,
  canPost,
  mentions,
  reveal,
  onRevealed,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  thread: OpenThread;
  queueLine: SendQueueLine | null;
  onClose: () => Promise<unknown>;
  focusAfterDeleted: (closeButton: HTMLElement | null) => void;
  editing: MessageEditing;
  editBlocked: string | null;
  reactionNote: string | null;
  canPost: boolean;
  mentions: ComposerMentions;
  reveal: RevealMessageView | undefined;
  onRevealed: ((id: number) => void) | undefined;
}) {
  const actions = useMessageActions(messages, entry, channel);
  const unsent = { entry, channel, messages, rows: thread.unsent };
  if (thread.status === "deleted") {
    // What the person was typing stays their draft: shown, to copy.
    return (
      <ThreadDeletedRescue
        key={thread.parentMessageId}
        unsent={thread.unsent}
        draft={messages.drafts.draftOf(draftKeyOf(entry, channel, thread.parentMessageId)).trim()}
        onDiscard={actions.deleteUnsent}
        onClose={onClose}
        focusAfterDeleted={focusAfterDeleted}
      />
    );
  }
  if (thread.status === "not-found") {
    return (
      <ThreadStatus unsent={unsent}>
        <p>
          This thread is not in{" "}
          <span className="wrap-anywhere">{placeName(channel, entry.accountId)}</span>.
        </p>
        <Button variant="outline" onClick={onClose}>
          Close thread
        </Button>
      </ThreadStatus>
    );
  }
  if (thread.parent === null && thread.status === "unreachable") {
    return (
      <ThreadStatus unsent={unsent}>
        <p role="alert">
          This thread is not on this computer yet, and Zeke could not reach the server to load it.
        </p>
        <Button
          variant="outline"
          pendingAnnouncement="Loading"
          onClick={() => messages.act(() => window.zeke.refreshMessages())}
        >
          Try again
        </Button>
      </ThreadStatus>
    );
  }
  if (thread.parent === null) {
    return (
      <ThreadStatus unsent={unsent}>
        <p role="status" className="text-muted-foreground">
          Loading the thread…
        </p>
      </ThreadStatus>
    );
  }
  return (
    <ThreadReplies
      entry={entry}
      channel={channel}
      messages={messages}
      thread={thread}
      parent={thread.parent}
      offlineLineShown={queueLine?.kind === "offline"}
      editing={editing}
      editBlocked={editBlocked}
      reactionNote={reactionNote}
      canPost={canPost}
      mentions={mentions}
      reveal={reveal}
      onRevealed={onRevealed}
    />
  );
}

/**
 * A status of the thread in place of its replies (`children`, centred),
 * with the person's unsent replies under it.
 */
function ThreadStatus({
  unsent,
  children,
}: {
  unsent: {
    entry: AccountWorkspace;
    channel: ChannelEntry;
    messages: MessagesController;
    rows: OpenThread["unsent"];
  };
  children: ReactNode;
}) {
  const actions = useMessageActions(unsent.messages, unsent.entry, unsent.channel);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        {children}
      </div>
      {unsent.rows.length === 0 ? null : (
        <ol aria-label="Replies" className={cn("pb-4", messageListClass)}>
          <UnsentRows
            viewerId={unsent.entry.accountId}
            rows={unsent.rows}
            marksReplies={false}
            onRetry={actions.retryUnsent}
            onDelete={actions.deleteUnsent}
            onOpenLink={unsent.messages.openLink}
            onOpenThread={actions.openThread}
          />
        </ol>
      )}
    </div>
  );
}

/**
 * The message the thread hangs under and its replies, in a scrolling
 * region: it opens at the newest reply, keeps its place when older
 * replies load, and goes to the bottom for the person's own new reply, as
 * the main list does (`useListScroll`).
 */
function ThreadReplies({
  entry,
  channel,
  messages,
  thread,
  parent,
  offlineLineShown,
  editing,
  editBlocked,
  reactionNote,
  canPost,
  mentions,
  reveal,
  onRevealed,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  messages: MessagesController;
  thread: OpenThread;
  parent: NonNullable<OpenThread["parent"]>;
  /** The text box's line says the app is offline: it stands in for the "may be missing" line. */
  offlineLineShown: boolean;
  editing: MessageEditing;
  editBlocked: string | null;
  reactionNote: string | null;
  canPost: boolean;
  mentions: ComposerMentions;
  /** A reply to bring into view once (`useListScroll`'s `reveal`). */
  reveal: RevealMessageView | undefined;
  /** Told once `reveal` is in view, for the main process's ask only. */
  onRevealed: ((id: number) => void) | undefined;
}) {
  const actions = useMessageActions(messages, entry, channel);
  const loadOlder = () =>
    messages.act(() =>
      window.zeke.loadOlderReplies(
        entry.accountId,
        entry.workspace.id,
        channel.id,
        thread.parentMessageId,
      ),
    );
  const replyCount = parent.thread?.replyCount ?? 0;
  const loadingReplies =
    thread.status === "loading" && thread.replies.length === 0 && replyCount > 0;
  const last = thread.replies.at(-1);
  const lastUnsent = thread.unsent.at(-1);
  const { scroller, content, onScroll } = useListScroll({
    messages: thread.replies,
    lastId: lastUnsent?.clientMessageId ?? last?.id,
    lastIsOwn: lastUnsent !== undefined || (last?.isOwn ?? false),
    older: { hasOlder: thread.hasOlder, status: thread.olderStatus, load: loadOlder },
    // The first message is drawn before its replies, which then open at the newest.
    reveal: loadingReplies && reveal?.messageId === parent.id ? undefined : reveal,
    onRevealed,
  });
  const edits = messages.view?.channel?.edits ?? noEdits;
  const deletes = messages.view?.channel?.deletes ?? noDeletes;
  // The same array until the next view, which is how the edit box's list
  // tells that a view arrived.
  const rows = useMemo(() => [parent, ...thread.replies], [parent, thread.replies]);
  const bar = useMessageBarStore();
  const filesPlace = useMessagePlace(entry, channel, thread.parentMessageId);
  const moderates = messages.view?.channel?.moderates ?? false;
  const droppedIds = messages.view?.channel?.droppedIds;
  const { listDeleting, ask, dialogRef } = useListDeleting({
    blocked: editBlocked,
    moderates,
    slackModerated: messages.view?.channel?.slackModerated === true,
    deletes,
    actions,
    content,
    bar,
  });
  const listReacting = useListReacting({
    canReact: canPost,
    blocked: editBlocked,
    note: reactionNote,
    failures: messages.view?.channel?.reactionFailures ?? noReactionFailures,
    actions,
  });
  const listPreviewing = useListPreviewing({
    canPost,
    blocked: editBlocked,
    changes: messages.view?.channel?.linkPreviewChanges,
    actions,
  });
  const { listEditing, place } = useListEditing({
    entry,
    channel,
    messages,
    mentions,
    editing,
    blocked: editOffIn(channel, editBlocked),
    edits,
    rows,
    deletes,
    droppedIds,
    actions,
    content,
    bar,
    askDelete: ask,
  });
  // Copy link on the parent only: a link opens a message of the main list.
  const parentMarking = useListMarking({
    entry,
    channel,
    markUnread: false,
    content,
    bar,
    pinning: pinningOf(entry, channel),
  });
  // Replies are saved and pinned too; Copy link opens only a message of the main list.
  const { onSave, onRemind, pin } = parentMarking;
  const replyMarking = useMemo(
    () => ({ onCopyLink: null, onMarkUnread: null, onSave, onRemind, pin }),
    [onSave, onRemind, pin],
  );

  return (
    <section
      ref={scroller}
      onScroll={onScroll}
      // Where the focus goes after a delete when there is no text box (`listScroller`).
      data-list-scroller=""
      tabIndex={-1}
      // `relative` contains `sr-only` descendants within the list scroller.
      className="relative flex min-h-0 flex-1 flex-col overflow-y-auto outline-none [overflow-anchor:none]"
    >
      <div
        ref={content}
        // Room for the first message's bar, which is a little above it.
        className="pt-3 pb-4"
        // Dims the pills while reacting is off: no pill renders for it.
        data-reacting-blocked={canPost && editBlocked !== null ? "" : undefined}
        {...bar.handlers}
      >
        <MessagePlaceContext value={filesPlace}>
          <DownloadAnnouncements>
            <SlackProfiles>
              <MessageBarContext value={bar}>
                {/* Each list that can hold the edit box reads it from here. */}
                <EditBoxContext value={place}>
                  <ol className={messageListClass}>
                    <MessageRows
                      messages={[parent]}
                      // The panel draws no day lines: each time says its day.
                      days="in-times"
                      viewerId={entry.accountId}
                      threadOf={offersNoThread}
                      editing={listEditing}
                      deleting={listDeleting}
                      reacting={listReacting}
                      previewing={listPreviewing}
                      marking={parentMarking}
                      onOpenLink={messages.openLink}
                      onOpenInSlack={actions.openInSlack}
                      onOpenSlackFile={actions.openSlackFile}
                      onRetrySlack={actions.retrySlackSync}
                      slackRetrying={messages.view?.channel?.slackRetrying}
                      slackSent={messages.view?.channel?.slackSent}
                      onOpenThread={actions.openThread}
                    />
                  </ol>
                </EditBoxContext>
                {replyCount === 0 ? null : (
                  <p className="flex items-center gap-3 px-6 pt-3 text-xs text-muted-foreground">
                    {repliesCount(replyCount)}
                    <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  </p>
                )}
                <OlderMessages
                  hasOlder={thread.hasOlder}
                  olderStatus={thread.olderStatus}
                  noun="replies"
                  start={null}
                  onLoad={loadOlder}
                />
                {loadingReplies ? (
                  <p role="status" className="px-6 pt-2 text-muted-foreground">
                    Loading the replies…
                  </p>
                ) : null}
                {/* Right under the count: a group brings its 12 pixels above
            itself, so the first reply sits 12 under the count, as the
            count does under the message. */}
                <EditBoxContext value={place}>
                  <ol aria-label="Replies" className={messageListClass}>
                    <MessageRows
                      messages={thread.replies}
                      days="in-times"
                      newAfterSequence={thread.newAfterSequence}
                      alsoSentLabel={alsoSentLabel(channel)}
                      viewerId={entry.accountId}
                      threadOf={offersNoThread}
                      editing={listEditing}
                      deleting={listDeleting}
                      reacting={listReacting}
                      previewing={listPreviewing}
                      marking={replyMarking}
                      onOpenLink={messages.openLink}
                      onOpenInSlack={actions.openInSlack}
                      onOpenSlackFile={actions.openSlackFile}
                      onRetrySlack={actions.retrySlackSync}
                      slackRetrying={messages.view?.channel?.slackRetrying}
                      slackSent={messages.view?.channel?.slackSent}
                      onOpenThread={actions.openThread}
                    />
                    <UnsentRows
                      viewerId={entry.accountId}
                      rows={thread.unsent}
                      marksReplies={false}
                      onRetry={actions.retryUnsent}
                      onDelete={actions.deleteUnsent}
                      onOpenLink={messages.openLink}
                      onOpenThread={actions.openThread}
                    />
                  </ol>
                </EditBoxContext>
              </MessageBarContext>
            </SlackProfiles>
          </DownloadAnnouncements>
        </MessagePlaceContext>
        {thread.status === "unreachable" && !offlineLineShown ? (
          <CouldNotLoadMessages
            messages={messages}
            inConversation={isConversation(channel)}
            quiet
          />
        ) : null}
      </div>
      {parentMarking.reminderDialog}
      <DeleteMessageDialog
        ref={dialogRef}
        rows={rows}
        moderates={moderates}
        slackModerated={messages.view?.channel?.slackModerated === true}
        droppedIds={droppedIds}
        edits={edits}
        viewerId={entry.accountId}
        content={content}
        deleteMessage={actions.deleteMessage}
      />
      <ListReactionPicker reacting={listReacting} rows={rows} bar={bar} />
      <ListReactionTooltip reacting={listReacting} rows={rows} content={content} />
    </section>
  );
}

/** No edits, for a view that holds none. */
const noEdits: ChannelMessagesViewEncoded["edits"] = [];

/** No failed reactions, for a view that holds none. */
const noReactionFailures: ChannelMessagesViewEncoded["reactionFailures"] = [];

/** No deletes, for a view that holds none. */
const noDeletes: ChannelMessagesViewEncoded["deletes"] = [];
