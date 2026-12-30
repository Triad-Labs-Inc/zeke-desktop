import {
  type ChannelMessagesViewEncoded,
  deleteAsOf,
  isFinalDeleteRefusal,
  type MessageViewEncoded,
  type OlderMessagesStatus,
  slackMessageRefusal,
} from "@zeke/shared";
import { savesEmptyText } from "@zeke/shared/messageText";
import {
  BookmarkIcon,
  ChevronRightIcon,
  Clock3Icon,
  MessageSquareIcon,
  PinIcon,
  TrashIcon,
} from "lucide-react";
import { memo, type ReactNode, useContext, useId, useMemo } from "react";
import { copyToClipboard } from "../lib/clipboard.ts";
import { historyLineText } from "../lib/conversations.ts";
import {
  deletedMessageText,
  deleteProblemLine,
  deletesById,
  deletingLabel,
  offersEdit,
} from "../lib/messageDeletes.ts";
import { editProblemLine, editsById, savingLabel, shownEditOf } from "../lib/messageEdits.ts";
import {
  type DayStyle,
  deletedAccountName,
  formatTime,
  layoutMessages,
  type MessageLayout,
} from "../lib/messageGroups.ts";
import { useMentionPeople } from "../lib/mentionPeople.ts";
import { formatDay } from "../lib/days.ts";
import {
  copiedMessageText,
  mentionNamesOf,
  mentionsKeyOf,
  pendingEditMentionNames,
  plainExcerpt,
  unsentMentionNames,
} from "../lib/mentions.ts";
import {
  repliersOf,
  threadExcerpt,
  threadLineName,
  threadLineWords,
  withExcerpt,
} from "../lib/threads.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { cn } from "../lib/utils.ts";
import { useMessageBar } from "../lib/messageBar.ts";
import { type RowsBlocked, RowsBlockedContext, useRowsBlocked } from "../lib/rowsBlocked.ts";
import { reactionFailuresByMessage, reactionsKeyOf } from "../lib/messageReactions.ts";
import {
  MessageActionBar,
  MessageActionButton,
  MessageBarStandIn,
  MessageMoreMenu,
} from "./message-actions.tsx";
import { DocCardRow } from "./doc-message-card.tsx";
import type { ListDeleting } from "./message-delete.tsx";
import {
  customReminder,
  type ListMarking,
  noMarking,
  offersMarkUnread,
  type PinOffer,
} from "./message-marking.tsx";
import { RemindMeItems } from "./remind-me.tsx";
import {
  DraftNotSavedLine,
  EditedMark,
  FailedChangeLine,
  type ListEditing,
  MessageEditBox,
  PendingEditText,
} from "./message-edit.tsx";
import {
  BarReactions,
  type ListReacting,
  ReactionFailureLines,
  ReactionPills,
} from "./message-reactions.tsx";
import { MessageText } from "./message-text.tsx";
import { SlackHistoryLine, slackLinkedWords } from "./slack-history.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { SentByAgentLine } from "./sent-by-agent-line.tsx";
import { FileTileList } from "./file-tile.tsx";
import {
  filePlaceOf,
  filesKeyOf,
  filesOfKey,
  shapeOf,
  slackFilesKeyOf,
} from "../lib/messageFiles.ts";
import { FilesNotCarriedOver, MessageFiles } from "./message-files.tsx";
import {
  DownloadAnnouncerContext,
  MessagePlaceContext,
  useMessageFileActions,
} from "../lib/useMessageFiles.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { LinkPreviews, type ListPreviewing, type PreviewActions } from "./link-preview.tsx";
import {
  previewChangeLine,
  previewChangeOfKey,
  rowPreviewsKeyOf,
  type RowPreviews,
  rowPreviewsOfKey,
} from "../lib/linkPreviews.ts";
import {
  OpenInSlack,
  ReplierAvatar,
  SlackAuthorAvatar,
  SlackAuthorName,
  slackAuthorKeyOf,
  slackAuthorOfKey,
} from "./slack-profile.tsx";
import { SlackNotSentLine, slackLineKeyOf, slackLineOfKey } from "./slack-not-sent.tsx";
import { AvatarGroup } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "./ui/dropdown-menu.tsx";
import { useShortcutHint } from "./ui/shortcuts.tsx";

/**
 * The pieces both lists of messages draw: the channel's main list
 * (`message-list.tsx`) and a thread's replies in its panel
 * (`thread-panel.tsx`). What differs between them is passed in, as plain
 * values: the panel's rows offer no thread of their own.
 */

/**
 * What a row shows about threads. The main list fills it in
 * (`message-list.tsx`); the panel passes {@link noThread}.
 */
export interface RowThread {
  /**
   * The thread that "Reply in thread", the line under the message and the
   * "replied to a thread" mark open: the message's own, or for a reply
   * shown in the main list its thread's. `null`: the row offers none.
   */
  readonly openThreadId: string | null;
  /**
   * For a reply shown in the main list, the start of the message it
   * answers as `threadExcerpt` gives it, for its "replied to a thread"
   * mark; `null` for no mark.
   */
  readonly replyExcerpt: string | null;
  /** How many saved replies the message has. */
  readonly replyCount: number;
  /** When the last of them was saved; `null` with none. */
  readonly lastReplyAt: string | null;
  /** The thread's recent repliers, newest first, as `repliersKeyOf` writes them. */
  readonly repliersKey: string;
  /** Whether the thread has replies the person has not seen: the line says "New". */
  readonly hasNew: boolean;
  /** The person's replies there waiting to send, and not sent. */
  readonly unsentWaiting: number;
  readonly unsentNotSent: number;
  /**
   * The message's own thread is the one open in the panel: its row is
   * tinted. Never for a reply shown in the main list.
   */
  readonly threadIsOpen: boolean;
}

type UnsentMessageEncoded = ChannelMessagesViewEncoded["unsent"][number];

/** A row that offers no thread: in the panel, where the thread is already open. */
export const noThread: RowThread = {
  openThreadId: null,
  replyExcerpt: null,
  replyCount: 0,
  lastReplyAt: null,
  repliersKey: "[]",
  hasNew: false,
  unsentWaiting: 0,
  unsentNotSent: 0,
  threadIsOpen: false,
};

/** The panel's rows: none offers a thread. */
export const offersNoThread = (): RowThread => noThread;

/**
 * The rows of `messages`, oldest first, grouped and with a day above each
 * new day (`layoutMessages`): written messages as {@link MessageRow},
 * history lines as {@link HistoryLine}, and the line of a Slack link as
 * {@link SlackLinkedLine}. `threadOf` says what each written
 * one shows about threads. With `newAfterSequence` (a list, or a thread's replies),
 * the "NEW" line sits above the first message past it that someone else
 * wrote. `editing` says which of the person's messages has its edit box
 * open and what each edit not saved yet shows; `deleting`, what each
 * delete not done yet shows; `reacting`, whether the person may react
 * and what each press that did not take shows. A deleted message that
 * keeps its place for its replies is a {@link DeletedRow}. Goes inside an
 * `<ol>`.
 */
export function MessageRows({
  messages,
  days = "lines",
  newAfterSequence = null,
  olderToLoad = false,
  slackHistoryLine = false,
  viewerId,
  threadOf,
  editing,
  deleting,
  reacting,
  previewing,
  marking = noMarking,
  onOpenLink,
  onOpenInSlack,
  onOpenSlackFile,
  onRetrySlack,
  slackRetrying = noIds,
  slackSent = noIds,
  onOpenThread,
  alsoSentLabel = null,
}: {
  messages: ReadonlyArray<MessageViewEncoded>;
  /** Where the rows say their day: on lines between them, or in their times. */
  days?: DayStyle;
  /** The read position the "NEW" line follows, or `null` for none. */
  newAfterSequence?: number | null;
  /** Whether older messages may still load above (the main list's `hasOlder`). */
  olderToLoad?: boolean;
  /** Whether "History from Slack" sits above the oldest copied message: the main list only. */
  slackHistoryLine?: boolean;
  viewerId: string;
  threadOf: (message: MessageViewEncoded) => RowThread;
  editing: ListEditing;
  deleting: ListDeleting;
  reacting: ListReacting;
  /** Link previews: whether they show, the author's changes and their calls. */
  previewing: ListPreviewing;
  /** "Copy link" and "Mark unread"; neither by default. */
  marking?: ListMarking;
  onOpenLink: (url: string) => void;
  /** "Open in Slack" on a message: the main process opens the address it holds for it. */
  onOpenInSlack: (messageId: string) => void;
  /** "Open in Slack" on a Slack file's card: the main process opens the address it holds for it. */
  onOpenSlackFile: (messageId: string, position: number) => void;
  /** Try again on "Not sent to Slack" under one of the person's messages. */
  onRetrySlack: (messageId: string) => Promise<unknown>;
  /** The messages whose Try again is out (`ChannelMessagesView.slackRetrying`). */
  slackRetrying?: ReadonlyArray<string> | undefined;
  /** The messages whose Try again went through (`ChannelMessagesView.slackSent`). */
  slackSent?: ReadonlyArray<string> | undefined;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
  /**
   * In a thread's panel, what a reply also sent to the main list says
   * ("Also sent to #general", `alsoSentLabel`); `null` in the main list,
   * where such a reply has its "replied to a thread" mark instead.
   */
  alsoSentLabel?: string | null;
}) {
  const retryingSet = useMemo(() => new Set(slackRetrying), [slackRetrying]);
  const sentSet = useMemo(() => new Set(slackSent), [slackSent]);
  const reactionFailures = useMemo(
    () => reactionFailuresByMessage(reacting.failures),
    [reacting.failures],
  );
  const edits = useMemo(() => editsById(editing.edits), [editing.edits]);
  const deletes = useMemo(() => deletesById(deleting.deletes), [deleting.deletes]);
  // "Today" and "Yesterday" are worked out from the clock whenever the
  // messages change, which every load and push does.
  const layout = useMemo(
    () => layoutMessages(messages, { days, newAfterSequence, olderToLoad, slackHistoryLine }),
    [messages, days, newAfterSequence, olderToLoad, slackHistoryLine],
  );
  // Why Edit, Delete and reacting are off, read by the one bar mounted
  // (`RowBar`), so a connection that drops or returns renders no row and
  // no pill. Only the rows that may be reacted to take the
  // reason for reacting, as for Edit.
  const blocked = useMemo<RowsBlocked>(
    () => ({
      edit: editing.blocked,
      delete: deleting.blocked,
      react: reacting.canReact ? reacting.blocked : null,
      reactNote: reacting.note,
    }),
    [editing.blocked, deleting.blocked, reacting.canReact, reacting.blocked, reacting.note],
  );
  const rowOf = ({ message, startsGroup, dayLabel, startsNew, when }: MessageLayout) => {
    if (message.deleted) {
      return (
        <DeletedRow
          key={message.id}
          messageId={message.id}
          dayLabel={dayLabel}
          onOpenThread={onOpenThread}
          {...threadOf(message)}
        />
      );
    }
    const edit = shownEditOf(message, edits, editing.justSaved);
    const pendingDelete = deletes.get(message.id);
    const canEdit = offersEdit(message, deletes);
    const canDelete = deleteAsOf(message, deleting.moderates, deleting.slackModerated) !== null;
    // A message from Slack is changed from Zeke only by its own Slack
    // author while the channel is synced (`canEdit`, which Zeke then sends
    // to Slack as them). Otherwise the More menu shows what the person
    // would do, off, with "Change it in Slack": its own author once the
    // channel is no longer synced (the main process turned `canEdit` off),
    // and a moderator once the channel is not synced (`deleteAsOf` is off
    // for it). While it is synced, a moderator deletes it in Slack first.
    const fromSlack = message.fromSlack === true;
    const editInSlack = fromSlack && message.isOwn && !message.canEdit;
    // Delete off with its reason: a message from Slack, once the channel is
    // not synced, is changed in Slack.
    const deleteRefusal =
      !canDelete && fromSlack && (message.isOwn || deleting.moderates) ? slackMessageRefusal : null;
    if (message.docShared !== undefined) {
      return (
        <DocCardRow
          key={message.id}
          messageId={message.id}
          docId={message.docShared.docId}
          title={message.docShared.title}
          role={message.docShared.role}
          authorId={message.author?.userId ?? null}
          authorName={message.author?.name ?? null}
          sentAt={message.sentAt}
          when={when}
          startsGroup={startsGroup}
          dayLabel={dayLabel}
          renderDayHeading={renderDayHeading}
        />
      );
    }
    return message.event === null ? (
      <MessageRow
        key={message.id}
        messageId={message.id}
        text={message.text}
        mentionsKey={mentionsKeyOf(message.mentions)}
        mentionsReader={message.mentionsReader}
        filesKey={filesKeyOf(message.files)}
        slackFilesKey={slackFilesKeyOf(message.slackFiles)}
        filesNotCopied={message.filesNotCopied ?? 0}
        readerId={viewerId}
        authorId={message.author?.userId ?? null}
        authorName={message.author?.name ?? null}
        slackAuthorKey={slackAuthorKeyOf(message.slackAuthor)}
        opensInSlack={message.openInSlack !== undefined}
        sentAt={message.sentAt}
        when={when}
        startsGroup={startsGroup}
        dayLabel={dayLabel}
        startsNew={startsNew}
        editedAt={message.editedAt}
        canEdit={canEdit}
        isEditing={message.id === editing.editingId}
        pendingText={edit?.text ?? null}
        editStatus={edit?.status ?? null}
        editProblem={edit?.problem ?? null}
        editRefusal={edit?.refusal ?? null}
        draftNotSaved={editing.notSaved.has(message.id)}
        isPlainReply={message.reply !== null && !message.reply.alsoInChannel}
        alsoSent={message.reply?.alsoInChannel === true ? alsoSentLabel : null}
        savesEmpty={savesEmptyText(message)}
        onEdit={editing.onEdit}
        onRetryEdit={editing.onRetry}
        onCancelEdit={editing.onCancel}
        canDelete={canDelete}
        editInSlack={editInSlack}
        deleteRefusal={deleteRefusal}
        deleteStatus={pendingDelete?.status ?? null}
        deleteProblem={pendingDelete?.problem ?? null}
        deleteServerRefusal={pendingDelete?.refusal ?? null}
        onDelete={deleting.onDelete}
        onRetryDelete={deleting.onRetry}
        onCancelDelete={deleting.onCancel}
        reactionsKey={reactionsKeyOf(message.reactions)}
        reactionFailuresKey={reactionFailures.get(message.id) ?? null}
        canReact={reacting.canReact}
        onAddReaction={reacting.onAddReaction}
        onReact={reacting.onReact}
        onRetryReaction={reacting.onRetry}
        onDismissReaction={reacting.onDismiss}
        previewsKey={rowPreviewsKeyOf(message, previewing.canPost)}
        previewChangeKey={previewing.changes.get(message.id) ?? null}
        previewActions={previewing.actions}
        onCopyLink={marking.onCopyLink}
        onMarkUnread={
          marking.onMarkUnread !== null && offersMarkUnread(message) ? marking.onMarkUnread : null
        }
        isSaved={message.isSaved === true}
        pinnedByName={message.pinned?.pinnedByName ?? null}
        pinnedAt={message.pinned?.pinnedAt ?? null}
        onSave={marking.onSave ?? null}
        onRemind={marking.onRemind ?? null}
        pin={marking.pin ?? null}
        onOpenLink={onOpenLink}
        onOpenInSlack={onOpenInSlack}
        slackLineKey={slackLineKeyOf(message, retryingSet, sentSet)}
        onlyInZeke={message.onlyInZeke === true}
        sentByAgent={message.sentByAgent ?? null}
        onOpenSlackFile={onOpenSlackFile}
        onRetrySlack={onRetrySlack}
        onOpenThread={onOpenThread}
        {...threadOf(message)}
      />
    ) : "slackChannelName" in message.event ? (
      <SlackLinkedLine
        key={message.id}
        slackChannelName={message.event.slackChannelName}
        automatic={message.event.automatic === true}
        sentAt={message.sentAt}
        dayLabel={dayLabel}
      />
    ) : (
      <HistoryLine
        key={message.id}
        text={historyLineText({
          actorName: message.author?.name ?? null,
          actorIsYou: message.isOwn,
          people: message.event.people,
          viewerId,
          sharedHistory: message.event.sharedHistory,
        })}
        sentAt={message.sentAt}
        dayLabel={dayLabel}
      />
    );
  };
  // "History from Slack" is a list item of its own, so no row reads the copy.
  const rows = layout.flatMap((entry) =>
    entry.startsSlackHistory
      ? [
          <SlackHistoryLine key={`history ${entry.message.id}`} sentAt={entry.message.sentAt} />,
          rowOf(entry),
        ]
      : [rowOf(entry)],
  );
  return <RowsBlockedContext value={blocked}>{rows}</RowsBlockedContext>;
}

/**
 * The person's messages the server has not saved yet, after the loaded
 * ones, as {@link UnsentRow}s. With `marksReplies`, a reply among them (one
 * sent with "Also send to", in the main list) carries its "replied to a
 * thread" mark. Goes inside an `<ol>`.
 */
export function UnsentRows({
  rows,
  viewerId,
  marksReplies,
  onRetry,
  onDelete,
  onOpenLink,
  onOpenThread,
}: {
  rows: ReadonlyArray<UnsentMessageEncoded>;
  /** The person's user id: they wrote every one of these. */
  viewerId: string;
  marksReplies: boolean;
  onRetry: (clientMessageId: string) => Promise<unknown>;
  onDelete: (clientMessageId: string) => Promise<unknown>;
  onOpenLink: (url: string) => void;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  return rows.map((row, index) => (
    <UnsentRow
      key={row.clientMessageId}
      clientMessageId={row.clientMessageId}
      text={row.text}
      authorId={viewerId}
      authorName={row.authorName}
      status={row.status}
      problem={row.problem}
      filesKey={filesKeyOf(row.files)}
      canDelete={row.canDelete}
      canTryAgain={row.canTryAgain}
      startsGroup={index === 0}
      replyParentId={marksReplies ? (row.reply?.parentMessageId ?? null) : null}
      replyExcerpt={row.reply === null ? "" : threadExcerpt(row.reply)}
      onRetry={onRetry}
      onDelete={onDelete}
      onOpenLink={onOpenLink}
      onOpenThread={onOpenThread}
    />
  ));
}

/**
 * What sits above the oldest loaded message of a list: "Load older
 * messages" (or replies), a quiet line while they load, Try again after a
 * failure, else `start`. `noun` names what the list holds.
 */
export function OlderMessages({
  hasOlder,
  olderStatus,
  noun,
  start,
  onLoad,
}: {
  hasOlder: boolean;
  olderStatus: OlderMessagesStatus;
  noun: "messages" | "replies";
  /** What the top says once nothing older is left. */
  start: ReactNode;
  onLoad: () => Promise<unknown>;
}) {
  if (olderStatus === "loading") {
    return (
      <div className="flex min-h-10 items-center justify-center px-6">
        <p role="status" className="text-center text-muted-foreground">
          Loading older {noun}…
        </p>
      </div>
    );
  }
  if (olderStatus === "failed") {
    return (
      <div className="flex min-h-10 flex-wrap items-center justify-center gap-3 px-6 py-1">
        <p role="alert">Zeke could not load older {noun}.</p>
        <Button variant="outline" pendingAnnouncement="Loading" onClick={onLoad}>
          Try again
        </Button>
      </div>
    );
  }
  if (hasOlder) {
    return (
      <div className="flex min-h-10 items-center justify-center px-6">
        <Button
          variant="ghost"
          className="text-muted-foreground"
          pendingAnnouncement="Loading"
          onClick={onLoad}
        >
          Load older {noun}
        </Button>
      </div>
    );
  }
  return start === null ? null : <p className="px-6 pt-2 text-muted-foreground">{start}</p>;
}

/**
 * Nothing could load ("Zeke could not load the messages in this
 * channel."), or, `quiet`, under messages that did load: some may be
 * missing. Both with Try again.
 */
export function CouldNotLoadMessages({
  messages,
  inConversation = false,
  quiet = false,
}: {
  messages: MessagesController;
  inConversation?: boolean;
  quiet?: boolean;
}) {
  return (
    <div
      className={cn("flex flex-wrap items-center gap-3", quiet ? "px-6 pt-4" : "justify-center")}
    >
      {/* Loaded messages stay on screen, so the quiet line is a status, not an alert. */}
      <p role={quiet ? "status" : "alert"} className={cn(quiet && "text-muted-foreground")}>
        {quiet
          ? "Zeke could not check for newer messages, so some may be missing."
          : `Zeke could not load the messages in this ${inConversation ? "conversation" : "channel"}.`}
      </p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => messages.act(() => window.zeke.refreshMessages())}
      >
        Try again
      </Button>
    </div>
  );
}

/**
 * The "NEW" line above the first unread message: a 1-pixel rule
 * across the list with "NEW" at its right end.
 */
function NewLine() {
  return (
    <div
      role="separator"
      aria-label="New messages"
      className="flex items-center gap-2 pt-4 text-xs font-semibold tracking-[0.04em] text-foreground"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border-strong" />
      <span aria-hidden="true">NEW</span>
    </div>
  );
}

/** The day above the first message of a day: "Today", "Monday 23 November". */
function DayHeading({ label }: { label: string }) {
  return (
    <h2 className="flex items-center gap-3 pt-6 text-xs font-medium text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      {label}
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </h2>
  );
}

const renderDayHeading = (label: string) => <DayHeading label={label} />;

/**
 * One message. Its props are the plain values it draws, never the message
 * object, and `memo` compares them, so a push from the main process (fresh
 * objects every time) renders again only the rows whose values changed:
 * usually the new last one, and the one before it when its group changed.
 *
 * While the row shows the bar (`useMessageBar`: under the pointer,
 * holding keyboard focus, or with its More menu open; one row of the list
 * at a time), it takes the sidebar's background, a grouped message shows
 * its time, and the bar over the message shows at its top right
 * ({@link RowBar}). A row whose bar holds the focus while another row
 * shows its bar keeps the bar mounted, out of sight, so the focus stays.
 * Otherwise a stand-in button out of sight holds the
 * bar's place: the bar is one tab stop after the row's other controls, so
 * it is reached from the keyboard too. A reply shown
 * in the main list carries its "replied to a thread" mark above its text,
 * and a message with replies (or the person's unsent replies) the line
 * under it. Each opens the thread.
 *
 * With `threadIsOpen`, the message (not the day above it) sits on a band
 * of `--thread-tint` the width of the list, and its thread line says
 * "· Viewing" (or "Viewing thread" alone with no reply yet).
 *
 * A saved message's files show under its text (`message-files.tsx`): its
 * pictures, then a card per other file; a message with files and no text
 * shows just its files. The row takes them as one string (`filesKey`), and
 * only the tiles and cards read the main process's files view, so a
 * download's progress or the large view renders no row. A message copied
 * into a conversation's history whose files stayed behind says how many
 * (`filesNotCopied`).
 *
 * With `isEditing`, the edit box (`message-edit.tsx`) stands in place of
 * the name line and the text, on the same band, 8 pixels above and below,
 * with no bar. An edit not saved yet (`pendingText`) shows in place of the
 * saved text, "Saving…" after it while it is on its way, and once it
 * failed the line under it with Try again, Edit and Cancel. A save the
 * main process did not take while another edit box was open in the list
 * (`draftNotSaved`) says so under the message, with Edit. An edited
 * message ends with "(edited)" (`editedAt`).
 *
 * While its delete is on its way (`deleteStatus` `deleting`), the row is
 * dimmed and busy (`aria-busy`), "Deleting…" follows its text where
 * "Saving…" goes, and it has no bar, nor a stand-in: nothing acts on it
 * any more. Once a delete failed, the row is as usual, with the line under
 * it saying why, Try again and Cancel.
 *
 * Its reactions (`reactionsKey`, as `reactionsKeyOf` writes them) show
 * under its text as pills (`ReactionPills`), and each press of one that
 * did not take as a line under them (`reactionFailuresKey`), with Try
 * again and Dismiss. The bar over it starts with the quick reactions and
 * Add reaction while the person may react (`canReact`). A message being
 * deleted shows neither.
 *
 * With `startsNew`, the "NEW" line sits above it (under its day, if it has
 * one); the layout makes such a message start a group, so its author
 * shows.
 *
 * Rows stay laid out without `content-visibility: auto` so scrolling past
 * multi-line messages never triggers lazy height expansion above the
 * viewport. Its content below the optional author/time heading is wrapped
 * in `[data-message-body]` so `useListScroll` anchors to the message body
 * even if an older prepend merges the row into a same-author group and
 * removes its day heading or author header.
 */
const MessageRow = memo(function MessageRow({
  messageId,
  text,
  mentionsKey,
  mentionsReader,
  filesKey,
  slackFilesKey,
  filesNotCopied,
  readerId,
  authorId,
  authorName,
  slackAuthorKey,
  opensInSlack,
  sentAt,
  when,
  startsGroup,
  dayLabel,
  startsNew,
  onOpenLink,
  onOpenInSlack,
  slackLineKey,
  onlyInZeke,
  sentByAgent,
  onOpenSlackFile,
  onRetrySlack,
  onOpenThread,
  openThreadId,
  replyExcerpt,
  replyCount,
  lastReplyAt,
  repliersKey,
  hasNew,
  unsentWaiting,
  unsentNotSent,
  threadIsOpen,
  editedAt,
  canEdit,
  isEditing,
  pendingText,
  editStatus,
  editProblem,
  editRefusal,
  draftNotSaved,
  isPlainReply,
  alsoSent,
  savesEmpty,
  onEdit,
  onRetryEdit,
  onCancelEdit,
  canDelete,
  editInSlack,
  deleteRefusal,
  deleteStatus,
  deleteProblem,
  deleteServerRefusal,
  onDelete,
  onRetryDelete,
  onCancelDelete,
  reactionsKey,
  reactionFailuresKey,
  canReact,
  onAddReaction,
  onReact,
  onRetryReaction,
  onDismissReaction,
  previewsKey,
  previewChangeKey,
  previewActions,
  onCopyLink,
  onMarkUnread,
  isSaved,
  pinnedByName,
  pinnedAt,
  onSave,
  onRemind,
  pin,
}: RowThread & {
  /** For bringing it into view (`useListScroll`'s `reveal`). */
  messageId: string;
  text: string;
  /** What the message mentions, as `mentionsKeyOf` writes it; `null` for none. */
  mentionsKey: string | null;
  /**
   * Whether it counts as a mention of the person looking
   * (`MessageView.mentionsReader`): the faint band behind it, and
   * `@channel` and `@here` in it drawn as solid chips.
   */
  mentionsReader: boolean;
  /** Its files as one string (`filesKeyOf`), `null` for none. */
  filesKey: string | null;
  /** Its Slack files not among its files, as one string (`slackFilesKeyOf`), `null` for none. */
  slackFilesKey: string | null;
  /** How many files a copied history left behind: the line under it says so. 0 for none. */
  filesNotCopied: number;
  /** The person looking: their mention is the solid chip. */
  readerId: string;
  /** `null`, as the name, for an account that no longer exists. */
  authorId: string | null;
  /** `null` for an account that no longer exists. */
  authorName: string | null;
  /** Someone only in Slack, or a Slack app, as `slackAuthorKeyOf` writes them; `null` for a member. */
  slackAuthorKey: string | null;
  /** Whether it has "Open in Slack" (an app's message with buttons or menus). */
  opensInSlack: boolean;
  sentAt: string;
  /** The time beside the name at the start of a group (`MessageLayout.when`). */
  when: string;
  startsGroup: boolean;
  dayLabel: string | null;
  /** Whether the "NEW" line sits above it. */
  startsNew: boolean;
  onOpenLink: (url: string) => void;
  onOpenInSlack: (messageId: string) => void;
  /**
   * Where something the person wrote about it stands with Slack
   * (`slackLineKeyOf`: not sent and why, a Try again out, or sent), or
   * `null` for no line.
   */
  slackLineKey: string | null;
  /** Whether the message was written in Zeke inside a synced Slack DM without going to Slack. */
  onlyInZeke: boolean;
  /** The agent that sent it as its author, by name; `null` when they wrote it themselves. */
  sentByAgent: string | null;
  onOpenSlackFile: (messageId: string, position: number) => void;
  onRetrySlack: (messageId: string) => Promise<unknown>;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
  /** When its text was last edited, `null` when never. */
  editedAt: string | null;
  /** Whether the window offers Edit on it (`offersEdit`): their own, with no delete of it out or failed. */
  canEdit: boolean;
  /** Whether its edit box is open in this list. */
  isEditing: boolean;
  /** The text of its edit not saved yet, or `null` for none. */
  pendingText: string | null;
  editStatus: "saving" | "failed" | null;
  editProblem: ListEditing["edits"][number]["problem"];
  /** The server's own sentence for its edit's refusal, or `null` (`MessageEditView.refusal`). */
  editRefusal: string | null;
  /** Its last save was not taken and what was typed waits as its draft (`ListEditing.notSaved`). */
  draftNotSaved: boolean;
  /** A reply shown only in its thread, for the edit box's broadcast warning. */
  isPlainReply: boolean;
  /** In a thread's panel, "Also sent to #general" on a reply also in the main list; `null` for none. */
  alsoSent: string | null;
  /** Whether its text may be saved empty (`savesEmptyText`: it has files, or files not carried over). */
  savesEmpty: boolean;
  onEdit: (messageId: string) => void;
  onRetryEdit: (messageId: string) => Promise<unknown>;
  onCancelEdit: (messageId: string) => Promise<unknown>;
  /** Whether the person may delete it: their own, or someone else's as an owner or admin. */
  canDelete: boolean;
  /**
   * Whether it came from Slack and the person would otherwise edit it
   * (the member matched to its author): the More menu shows Edit off, and
   * says to do it in Slack.
   */
  editInSlack: boolean;
  /**
   * Why the More menu shows Delete off on it, or `null` for none: it came
   * from Slack, the channel is no longer synced, and the person would
   * otherwise delete it (the member matched to its author, or a moderator).
   */
  deleteRefusal: string | null;
  /** Where the person's delete of it stands, or `null` for none. */
  deleteStatus: "deleting" | "failed" | null;
  deleteProblem: ListDeleting["deletes"][number]["problem"];
  /** The server's own sentence for its delete's refusal, or `null` (`MessageDeleteView.refusal`). */
  deleteServerRefusal: string | null;
  /** Opens the list's delete confirmation. */
  onDelete: (messageId: string) => void;
  onRetryDelete: (messageId: string) => Promise<unknown>;
  onCancelDelete: (messageId: string) => Promise<unknown>;
  /** Its reactions, as `reactionsKeyOf` writes them; `null` for none. */
  reactionsKey: string | null;
  /** Its presses of reactions that did not take, as `reactionFailuresByMessage` writes them; `null` for none. */
  reactionFailuresKey: string | null;
  /** Whether the person may react here (`ListReacting.canReact`). */
  canReact: boolean;
  /** Add reaction pressed: opens the list's one emoji picker (`ListReacting.onAddReaction`). */
  onAddReaction: (messageId: string, fromBar: boolean, opener: HTMLElement) => void;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
  onRetryReaction: (messageId: string, emoji: string) => Promise<unknown>;
  onDismissReaction: (messageId: string, emoji: string) => Promise<unknown>;
  /**
   * Its link previews and whether the person may remove and show them, as
   * `rowPreviewsKeyOf` writes them; `null` when it draws nothing of them.
   */
  previewsKey: string | null;
  /** The person's change of its previews not answered or not done, as `previewChangesByMessage` writes it. */
  previewChangeKey: string | null;
  /** The list's calls for previews, the same object for the list's life. */
  previewActions: PreviewActions;
  /** "Copy link" in More (`ListMarking`); `null` for none. */
  onCopyLink: ((messageId: string) => Promise<boolean>) | null;
  /** "Mark unread" in More, and U (`ListMarking`); `null` where it is not offered. */
  onMarkUnread: ((messageId: string) => void) | null;
  /** Whether the person saved it: the bar's Save is filled. */
  isSaved: boolean;
  /** Who pinned it, by name (`null` once their account is gone, or not pinned). */
  pinnedByName: string | null;
  /** When it was pinned, `null` when it is not: the row's pinned cue. */
  pinnedAt: string | null;
  /** Save and Remove from Saved (`ListMarking`); `null` where not offered. */
  onSave: ((messageId: string, saved: boolean) => void) | null;
  onRemind: ((messageId: string, remindAt: string) => void) | null;
  /** Pin and Unpin (`ListMarking`); `null` where neither is offered. */
  pin: PinOffer | null;
}) {
  const time = formatTime(sentAt);
  const deleting = deleteStatus === "deleting";
  const bar = useMessageBar(messageId);
  const hasBar = bar === "shown";
  const edited = useMemo(
    () =>
      deleting ? (
        <span className="text-xs text-muted-foreground">{deletingLabel}</span>
      ) : editedAt === null ? null : (
        <EditedMark editedAt={editedAt} />
      ),
    [editedAt, deleting],
  );
  const onBand = threadIsOpen || isEditing;
  // Pinned: on the grey band with a hairline above and below, never a stripe.
  const pinned = pinnedAt !== null;
  const pinnedBand = pinned && !onBand;
  const slackAuthor = useMemo(() => slackAuthorOfKey(slackAuthorKey), [slackAuthorKey]);
  const name = authorName ?? slackAuthor?.name ?? deletedAccountName;
  const mentions = useMemo(
    () => mentionNamesOf(mentionsKey, readerId, mentionsReader),
    [mentionsKey, readerId, mentionsReader],
  );
  const editFailedShown = editStatus === "failed" && !isEditing;
  const draftLineShown = !editFailedShown && draftNotSaved && !isEditing;
  const deleteFailedShown = deleteStatus === "failed" && !isEditing;
  // A refusal Slack or Zeke would give again as it is: Dismiss alone.
  const deleteFinal = isFinalDeleteRefusal(deleteServerRefusal);
  const announceEditFailed = useAnnouncedLine(editFailedShown);
  const announceDraftLine = useAnnouncedLine(draftLineShown);
  const announceDeleteFailed = useAnnouncedLine(deleteFailedShown);
  const previewChange = useMemo(() => previewChangeOfKey(previewChangeKey), [previewChangeKey]);
  const previewFailedShown = previewChange?.status === "failed" && !deleting;
  const announcePreviewFailed = useAnnouncedLine(previewFailedShown);
  const rowPreviews = useMemo(() => rowPreviewsOfKey(previewsKey), [previewsKey]);
  // Nothing about reactions while it is being deleted: it is on its way out.
  const showsReactions = reactionsKey !== null && !deleting;
  // A message with files and no text draws no line of text.
  const showsText = text !== "" || pendingText !== null || edited !== null;
  return (
    <li
      data-message-id={messageId}
      // For tests: the band is the only sign on screen.
      data-thread-open={threadIsOpen ? "true" : undefined}
      // For the E key (`useListEditing` in `message-edit.tsx`) and
      // Backspace (`useListDeleting` in `message-delete.tsx`).
      data-can-edit={canEdit ? "true" : undefined}
      data-can-delete={canDelete && !deleting ? "true" : undefined}
      // For the U key (`useListMarking` in `message-marking.tsx`).
      data-can-mark-unread={onMarkUnread !== null && !deleting ? "true" : undefined}
      // For S and P (`useListMarking`), and what they toggle.
      data-can-save={onSave !== null && !deleting ? "true" : undefined}
      data-can-pin={pin !== null && !deleting ? "true" : undefined}
      data-saved={isSaved ? "true" : undefined}
      data-pinned={pinned ? "true" : undefined}
      data-editing={isEditing ? "true" : undefined}
      // For tests: the mention band is the only sign on screen.
      data-mentions-reader={mentionsReader ? "true" : undefined}
      aria-busy={deleting ? true : undefined}
      className="isolate px-6"
    >
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      {startsNew ? <NewLine /> : null}
      {pinnedBand ? (
        <PinnedEyebrow pinnedByName={pinnedByName} pinnedAt={pinnedAt} startsGroup={startsGroup} />
      ) : null}
      {/* The band of a message whose thread is open reaches over the row's
          padding, edge to edge, and leaves the day above out. It has 6
          pixels of its own above and below the message; a group's gap
          stays outside it, 12 pixels in all (`pt-3` / `mt-1.5` + `py-1.5`). */}
      <div
        className={cn(
          "relative flex gap-3",
          startsGroup && (onBand ? "mt-1.5" : pinnedBand ? "pt-1" : "pt-3"),
          onBand && "-mx-6 bg-thread-tint px-6",
          pinnedBand && "-mx-6 border-b border-border bg-thread-tint px-6 pb-1.5",
          isEditing ? "py-2" : threadIsOpen && "py-1.5",
          deleting && "opacity-60",
        )}
      >
        {startsGroup ? (
          slackAuthor === null ? (
            <InitialAvatar userId={authorId} name={authorName} />
          ) : (
            <SlackAuthorAvatar author={slackAuthor} />
          )
        ) : (
          <>
            {/* Not shown, so a screen reader reads who wrote each message. */}
            <span className="sr-only">{name}</span>
            {/*
             * The time of a grouped message shows on hover or keyboard focus. It is
             * always in the layout (and the accessibility tree), only
             * transparent, so showing it moves nothing. Times are 24-hour
             * (`formatTime`), and the widest, "23:59", fits in the avatar's
             * 32 pixels at this size; anything wider stays on one line and
             * overflows to the left, into the row's padding.
             */}
            <time
              dateTime={sentAt}
              className={cn(
                "flex w-8 shrink-0 justify-end text-xs/[22px] whitespace-nowrap text-message-meta",
                hasBar ? "opacity-100" : "opacity-0",
              )}
            >
              {time}
            </time>
          </>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          {startsGroup && !isEditing ? (
            <p className="flex min-w-0 items-baseline gap-2">
              {slackAuthor === null ? (
                <span
                  className={cn(
                    "truncate font-semibold",
                    authorName === null && "font-normal text-muted-foreground italic",
                  )}
                >
                  {name}
                </span>
              ) : (
                <SlackAuthorName author={slackAuthor} />
              )}
              <time dateTime={sentAt} className="shrink-0 text-xs/[22px] text-message-meta">
                {when}
              </time>
            </p>
          ) : null}
          <div data-message-body="" className="flex min-w-0 flex-col">
            {openThreadId !== null && replyExcerpt !== null ? (
              <ReplyMark
                parentMessageId={openThreadId}
                excerpt={replyExcerpt}
                onOpenThread={onOpenThread}
              />
            ) : null}
            {alsoSent === null ? null : <p className="text-xs text-message-meta">{alsoSent}</p>}
            {isEditing ? (
              <MessageEditBox
                messageId={messageId}
                savedText={text}
                pendingText={pendingText}
                mentionsKey={mentionsKey}
                readerId={readerId}
                isPlainReply={isPlainReply}
                savesEmpty={savesEmpty}
                sentByAgent={sentByAgent}
              />
            ) : pendingText === null ? (
              showsText ? (
                <MessageText
                  text={text}
                  onOpenLink={onOpenLink}
                  mentions={mentions}
                  after={edited}
                />
              ) : null
            ) : (
              <PendingEditText
                text={pendingText}
                label={deleting ? deletingLabel : editStatus === "saving" ? savingLabel : null}
                mentionsKey={mentionsKey}
                readerId={readerId}
                onOpenLink={onOpenLink}
              />
            )}
            {sentByAgent === null ? null : <SentByAgentLine agent={sentByAgent} />}
            <MessageFiles
              filesKey={filesKey}
              slackFilesKey={slackFilesKey}
              messageId={messageId}
              authorId={authorId}
              // Someone only in Slack has no member: their Slack name.
              authorName={authorName ?? slackAuthor?.name ?? null}
              sentAt={sentAt}
              onOpenSlackFile={onOpenSlackFile}
            />
            <FilesNotCarriedOver count={filesNotCopied} />
            <LinkPreviews
              messageId={messageId}
              previews={rowPreviews.previews}
              canRemove={rowPreviews.mayChange && !deleting}
              onRemove={previewActions.onRemove}
              onOpenLink={onOpenLink}
            />
            {previewFailedShown ? (
              <FailedChangeLine
                messageId={messageId}
                line={previewChangeLine(previewChange.action, previewChange.problem)}
                announce={announcePreviewFailed}
                retrying={previewChange.action === "remove" ? "Removing" : "Showing"}
                onRetry={previewActions.onRetry}
                onCancel={previewActions.onDismiss}
                cancelLabel="Dismiss"
                cancelling="Dismissing"
              />
            ) : null}
            {opensInSlack ? (
              <OpenInSlack messageId={messageId} onOpenInSlack={onOpenInSlack} />
            ) : null}
            {slackLineKey !== null && !deleting ? (
              <SlackNotSentLine
                messageId={messageId}
                state={slackLineOfKey(slackLineKey)}
                onRetry={onRetrySlack}
              />
            ) : null}
            {onlyInZeke && !deleting ? (
              <p data-only-in-zeke="" className="mt-0.5 text-xs text-muted-foreground">
                Only in Zeke
              </p>
            ) : null}
            {editFailedShown ? (
              <FailedChangeLine
                messageId={messageId}
                line={editProblemLine(editProblem, editRefusal)}
                announce={announceEditFailed}
                retrying="Saving"
                onRetry={onRetryEdit}
                onEdit={onEdit}
                onCancel={onCancelEdit}
              />
            ) : draftLineShown ? (
              <DraftNotSavedLine
                messageId={messageId}
                announce={announceDraftLine}
                onEdit={onEdit}
              />
            ) : null}
            {deleteFailedShown ? (
              <FailedChangeLine
                messageId={messageId}
                line={deleteProblemLine(deleteProblem, deleteServerRefusal)}
                announce={announceDeleteFailed}
                retrying="Deleting"
                onRetry={deleteFinal ? undefined : onRetryDelete}
                onCancel={onCancelDelete}
                {...(deleteFinal ? { cancelLabel: "Dismiss", cancelling: "Dismissing" } : {})}
              />
            ) : null}
            {showsReactions ? (
              <ReactionPills
                messageId={messageId}
                reactionsKey={reactionsKey}
                canReact={canReact}
                onAddReaction={onAddReaction}
                onReact={onReact}
              />
            ) : null}
            <ReactionFailureLines
              messageId={messageId}
              failuresKey={deleting ? null : reactionFailuresKey}
              onRetry={onRetryReaction}
              onDismiss={onDismissReaction}
            />
            {openThreadId === null ? null : (
              <ThreadLine
                parentMessageId={openThreadId}
                replyCount={replyCount}
                lastReplyAt={lastReplyAt}
                repliersKey={repliersKey}
                hasNew={hasNew}
                onBand={onBand}
                viewing={threadIsOpen}
                waiting={unsentWaiting}
                notSent={unsentNotSent}
                onOpenThread={onOpenThread}
              />
            )}
          </div>
        </div>
        {mentionsReader && !onBand && !pinnedBand ? (
          // The faint band of a message that mentions the person
          // looking, where the pointer's background would be, behind it
          // (the pointer's own background covers it while it shows). It
          // changes no height. Not on the thread's band, which keeps its tint.
          <div
            aria-hidden="true"
            className={cn(
              "absolute -inset-x-6 bottom-0 -z-10 bg-mention-band",
              startsGroup ? "top-1.5" : "top-0",
            )}
          />
        ) : null}
        {hasBar && !onBand && !pinnedBand ? (
          // The pointer's background, from 6 pixels above the message (in a
          // group's 12-pixel gap) to its end, edge to edge, behind the row's
          // content (the row is `isolate`). Not on the band, which keeps its
          // tint.
          <div
            aria-hidden="true"
            className={cn(
              "absolute -inset-x-6 bottom-0 -z-10 bg-message-hover",
              startsGroup ? "top-1.5" : "top-0",
            )}
          />
        ) : null}
        {isEditing || deleting ? null : bar !== null ? (
          <RowBar
            messageId={messageId}
            hidden={bar === "hidden"}
            // 14 pixels above that background's top and 20 from the list's
            // right edge: over a group's gap, or the row above.
            className={
              threadIsOpen || pinnedBand
                ? "-top-3.5 right-5"
                : startsGroup
                  ? "-top-2 -right-1"
                  : "-top-3.5 -right-1"
            }
            openThreadId={openThreadId}
            canEdit={canEdit}
            canDelete={canDelete}
            editInSlack={editInSlack}
            deleteRefusal={deleteRefusal}
            text={text}
            pendingText={pendingText}
            mentionsKey={mentionsKey}
            readerId={readerId}
            onEdit={onEdit}
            onDelete={onDelete}
            onOpenThread={onOpenThread}
            reactionsKey={reactionsKey}
            canReact={canReact}
            onAddReaction={onAddReaction}
            onReact={onReact}
            previews={rowPreviews}
            previewChangeOut={previewChange?.status === "out"}
            previewActions={previewActions}
            filesKey={filesKey}
            onCopyLink={onCopyLink}
            onMarkUnread={onMarkUnread}
            isSaved={isSaved}
            pinned={pinned}
            onSave={onSave}
            onRemind={onRemind}
            pin={pin}
          />
        ) : (
          <MessageBarStandIn />
        )}
      </div>
    </li>
  );
});

/**
 * The bar over a message, as {@link MessageRow} fills it: while the
 * person may react (`canReact`), the quick reactions, a divider and Add
 * reaction (`BarReactions`), then "Reply in thread" with an
 * `openThreadId`, then More, whose menu has "Edit message" on the
 * person's own (`canEdit`; off, with the reason as its description under
 * it, while editing is blocked, which it reads from the list's
 * `RowsBlockedContext`; its key's hint only while on), then "Copy link"
 * where the list offers it (`ListMarking`; the list's polite region says
 * whether it was copied), then "Copy text", which copies the text the row
 * shows: an edit not saved yet (`pendingText`) when there is one, then
 * "Mark unread" with its key's hint where the list offers it, then, on a
 * message the person may
 * delete (`canDelete`), a separator and "Delete message…" in the
 * destructive colour, with its key's hint (Backspace, ⌫ on a Mac); off
 * with the reason under it while deleting is blocked, as Edit is. It opens the
 * list's confirmation. On a message from Slack, each of Edit and Delete
 * the person would otherwise have (`editInSlack`, `deleteRefusal`) is
 * there, off, saying to do it in Slack: its matched author sees both, a
 * moderator only Delete, as on any message. Mounted on one row at a time
 * (`lib/messageBar.ts`), so a button added here costs one row, not the
 * whole list.
 */
function RowBar({
  messageId,
  hidden,
  className,
  openThreadId,
  canEdit,
  canDelete,
  editInSlack,
  deleteRefusal,
  text,
  pendingText,
  mentionsKey,
  readerId,
  onEdit,
  onDelete,
  onOpenThread,
  reactionsKey,
  canReact,
  onAddReaction,
  onReact,
  previews,
  previewChangeOut,
  previewActions,
  filesKey,
  onCopyLink,
  onMarkUnread,
  isSaved,
  pinned,
  onSave,
  onRemind,
  pin,
}: {
  messageId: string;
  /** Mounted but out of sight: it holds the focus while another row shows its bar. */
  hidden: boolean;
  className: string;
  openThreadId: string | null;
  canEdit: boolean;
  canDelete: boolean;
  editInSlack: boolean;
  deleteRefusal: string | null;
  text: string;
  pendingText: string | null;
  mentionsKey: string | null;
  readerId: string;
  onEdit: (messageId: string) => void;
  onDelete: (messageId: string) => void;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
  reactionsKey: string | null;
  canReact: boolean;
  onAddReaction: (messageId: string, fromBar: boolean, opener: HTMLElement) => void;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
  /** Its previews and whether the person may remove and show them (`rowPreviewsOfKey`). */
  previews: RowPreviews;
  /** A change of its previews is on its way: "Show previews" waits for it. */
  previewChangeOut: boolean;
  previewActions: PreviewActions;
  /** Its files (`filesKeyOf`): a video, a sound and a PDF offer their download here too. */
  filesKey: string | null;
  onCopyLink: ((messageId: string) => Promise<boolean>) | null;
  onMarkUnread: ((messageId: string) => void) | null;
  isSaved: boolean;
  pinned: boolean;
  onSave: ((messageId: string, saved: boolean) => void) | null;
  onRemind: ((messageId: string, remindAt: string) => void) | null;
  pin: PinOffer | null;
}) {
  const { people, inChannel } = useMentionPeople();
  // The list's one polite region says whether the link was copied.
  const announcer = useContext(DownloadAnnouncerContext);
  const copyLink = (copy: (messageId: string) => Promise<boolean>) => {
    void copy(messageId).then((copied) => {
      announcer?.announce(copied ? linkCopiedWords : linkNotCopiedWords);
    });
  };
  const filePlace = useContext(MessagePlaceContext);
  const fileActions = useMessageFileActions();
  // A video's tile, a sound's row and a PDF's tile press to play or read,
  // not to save, so their download is here too.
  const downloadable = useMemo(
    () =>
      filesOfKey(filesKey).filter((file) => {
        const shape = shapeOf(file);
        return shape === "video" || shape === "audio" || shape === "pdf";
      }),
    [filesKey],
  );
  const blocked = useRowsBlocked();
  const editBlocked = canEdit ? blocked.edit : null;
  const deleteBlocked = canDelete ? blocked.delete : null;
  const deleteKey = useShortcutHint("backspace");
  // As the row draws it (`PendingEditText` for an edit not saved yet).
  const copiedText = () =>
    pendingText === null
      ? copiedMessageText(text, mentionNamesOf(mentionsKey, readerId, false))
      : copiedMessageText(
          pendingText,
          pendingEditMentionNames(people, inChannel, mentionsKey, readerId),
        );
  return (
    <MessageActionBar messageId={messageId} hidden={hidden} className={className}>
      {canReact ? (
        <BarReactions
          messageId={messageId}
          reactionsKey={reactionsKey}
          onAddReaction={onAddReaction}
          onReact={onReact}
        />
      ) : null}
      {openThreadId === null ? null : (
        <MessageActionButton
          label="Reply in thread"
          icon={MessageSquareIcon}
          onClick={() => onOpenThread(openThreadId)}
        />
      )}
      {onSave === null ? null : (
        <MessageActionButton
          label={isSaved ? "Saved" : "Save"}
          icon={BookmarkIcon}
          pressed={isSaved}
          onClick={() => onSave(messageId, !isSaved)}
        />
      )}
      <MessageMoreMenu messageId={messageId}>
        {canEdit ? (
          <DropdownMenuItem
            // The children hold the shortcut too: typeahead takes the label alone.
            label="Edit message"
            disabled={editBlocked !== null}
            description={editBlocked}
            aria-keyshortcuts={editBlocked === null ? "E" : undefined}
            onSelect={() => onEdit(messageId)}
          >
            Edit message
            {editBlocked === null ? <DropdownMenuShortcut>E</DropdownMenuShortcut> : null}
          </DropdownMenuItem>
        ) : null}
        {/* A message from Slack never has `canEdit`; the check keeps the two items apart regardless. */}
        {!canEdit && editInSlack ? (
          <DropdownMenuItem disabled description={slackMessageRefusal}>
            Edit message
          </DropdownMenuItem>
        ) : null}
        {onCopyLink === null ? null : (
          <DropdownMenuItem onSelect={() => copyLink(onCopyLink)}>Copy link</DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => copyText(copiedText())}>Copy text</DropdownMenuItem>
        {onSave === null ? null : (
          <DropdownMenuItem
            label={isSaved ? "Remove from Saved" : "Save"}
            aria-keyshortcuts="S"
            onSelect={() => onSave(messageId, !isSaved)}
          >
            {isSaved ? "Remove from Saved" : "Save"}
            <DropdownMenuShortcut>S</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        {onRemind === null ? null : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Remind me about this</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-56">
              <RemindMeItems
                onPick={(remindAt) => onRemind(messageId, remindAt)}
                onCustom={() => onRemind(messageId, customReminder)}
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {pin !== null && (pinned ? pin.canUnpin : pin.canPin) ? (
          <DropdownMenuItem
            label={pinned ? `Unpin from ${pin.placeLabel}` : `Pin to ${pin.placeLabel}`}
            aria-keyshortcuts="P"
            onSelect={() => pin.onPin(messageId, !pinned)}
          >
            {pinned ? `Unpin from ${pin.placeLabel}` : `Pin to ${pin.placeLabel}`}
            <DropdownMenuShortcut>P</DropdownMenuShortcut>
          </DropdownMenuItem>
        ) : null}
        {onMarkUnread === null ? null : (
          <DropdownMenuItem
            // The children hold the shortcut too: typeahead takes the label alone.
            label="Mark unread"
            aria-keyshortcuts="U"
            onSelect={() => onMarkUnread(messageId)}
          >
            Mark unread
            <DropdownMenuShortcut>U</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        {filePlace === null
          ? null
          : downloadable.map((file) => (
              <DropdownMenuItem
                key={file.id}
                label={`Download ${file.name}`}
                onSelect={() =>
                  void fileActions.download(filePlaceOf(filePlace, messageId, file.id))
                }
              >
                Download {file.name}
              </DropdownMenuItem>
            ))}
        {previews.mayChange && previews.previews.length > 0 ? (
          <DropdownMenuItem
            disabled={blocked.edit !== null}
            description={blocked.edit}
            onSelect={() =>
              void previewActions.onRemove(
                messageId,
                previews.previews.map((preview) => preview.url),
              )
            }
          >
            Remove previews
          </DropdownMenuItem>
        ) : null}
        {previews.mayChange && previews.removed ? (
          <DropdownMenuItem
            disabled={blocked.edit !== null || previewChangeOut}
            description={blocked.edit}
            onSelect={() => previewActions.onShow(messageId)}
          >
            Show previews
          </DropdownMenuItem>
        ) : null}
        {canDelete ? (
          <>
            {/* Edge to edge inside the menu's padding, with no space of its own, as the design has it. */}
            <DropdownMenuSeparator className="mx-0 my-0" />
            <DropdownMenuItem
              variant="destructive"
              label="Delete message…"
              disabled={deleteBlocked !== null}
              description={deleteBlocked}
              // Delete works too (`useListDeleting`); the hint shows Backspace alone.
              aria-keyshortcuts={
                deleteBlocked === null ? `${deleteKey.ariaKeyshortcuts} Delete` : undefined
              }
              onSelect={() => onDelete(messageId)}
            >
              Delete message…
              {deleteBlocked === null ? (
                <DropdownMenuShortcut className="text-destructive">
                  {deleteKey.text}
                </DropdownMenuShortcut>
              ) : null}
            </DropdownMenuItem>
          </>
        ) : deleteRefusal !== null ? (
          <>
            <DropdownMenuSeparator className="mx-0 my-0" />
            <DropdownMenuItem variant="destructive" disabled description={deleteRefusal}>
              Delete message…
            </DropdownMenuItem>
          </>
        ) : null}
      </MessageMoreMenu>
    </MessageActionBar>
  );
}

/**
 * The quiet line above a pinned message, on its band: a pin, "Pinned by
 * Ada · 17 Dec", aligned with the message's text. The band starts here,
 * with a hairline above; the row under it closes it with one below.
 */
function PinnedEyebrow({
  pinnedByName,
  pinnedAt,
  startsGroup,
}: {
  pinnedByName: string | null;
  pinnedAt: string;
  startsGroup: boolean;
}) {
  return (
    <p
      data-pinned-cue=""
      className={cn(
        "-mx-6 flex items-center gap-1.5 border-t border-border bg-thread-tint pt-1.5 pr-6 pl-[68px] text-xs text-muted-foreground",
        startsGroup && "mt-1.5",
      )}
    >
      <PinIcon aria-hidden="true" className="size-3" />
      {pinnedLine(pinnedByName, pinnedAt)}
    </p>
  );
}

/** "Pinned by Ada · 17 Dec", or "Pinned · 17 Dec" once the pinner's account is gone. */
export const pinnedLine = (pinnedByName: string | null, pinnedAt: string) =>
  `${pinnedByName === null ? "Pinned" : `Pinned by ${pinnedByName}`} · ${formatDay(pinnedAt)}`;

/** What the list's polite region says after "Copy link". */
export const linkCopiedWords = "Link copied.";
export const linkNotCopiedWords = "Zeke could not copy the link.";

/** Puts `text` on the system clipboard, for "Copy text". */
const copyText = (text: string) => {
  void copyToClipboard(text, "Could not copy a message's text");
};

/** No ids: the default of a list's Slack lines, one array for every render. */
const noIds: ReadonlyArray<string> = [];

/**
 * The class of every list of message rows (the main list, the thread
 * panel's parent, replies and unsent replies): a message's text is 15 on
 * 22 (`--text-message` in `styles.css`), where the rest of the window
 * keeps the body's 14.
 */
export const messageListClass = "text-message";

/**
 * The line under a message with replies: the avatars of its last three
 * different repliers (newest first, a deleted account as the neutral
 * "?"), "3 replies", "New" in ink when the thread has replies the person
 * has not seen, then a quieter "Last reply 14:05", and the person's
 * replies there that the server has not saved yet ("1 reply not sent"),
 * so a reply not sent is never out of sight while its message is on
 * screen. A button that opens the thread; nothing when there is nothing
 * to say. Narrow, it wraps between parts.
 *
 * It is the `row` variant of our `Button`, which owns its border, hover
 * and focus. On hover or keyboard focus (CSS on the button's own named
 * group, as the rest of the row does it, so the row stays plain values
 * for `memo`) it becomes a bordered row on the surface colour, "Last reply …" gives way
 * to "View thread", and a chevron shows at its right. The border and the
 * padding are always there, the border transparent until then, both texts
 * are always drawn (one hidden) and every part is 20 pixels high, so the
 * line keeps a constant height on hover and focus.
 */
function ThreadLine({
  parentMessageId,
  replyCount,
  lastReplyAt,
  repliersKey,
  hasNew,
  onBand,
  viewing,
  waiting,
  notSent,
  onOpenThread,
}: {
  parentMessageId: string;
  replyCount: number;
  lastReplyAt: string | null;
  repliersKey: string;
  hasNew: boolean;
  /** Whether the row sits on the band of the open thread: the avatars' ring takes its colour. */
  onBand: boolean;
  /** Whether this is the thread open in the panel: "· Viewing" beside the line, or alone under a message with no reply. */
  viewing: boolean;
  waiting: number;
  notSent: number;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  const repliers = useMemo(() => repliersOf(repliersKey), [repliersKey]);
  const words = threadLineWords({ replyCount, lastReplyAt, hasNew, waiting, notSent });
  if (words === null) {
    return viewing ? <p className="pt-0.5 text-xs text-message-meta">Viewing thread</p> : null;
  }
  return (
    // 2 pixels under the message's text. The negative margin offsets the
    // button's 1px border and 4px padding, so the avatars line up with the
    // message's text.
    <div className="-ml-1.25 pt-0.5">
      <Button
        variant="row"
        size="row"
        aria-label={threadLineName(words)}
        aria-current={viewing ? "true" : undefined}
        onClick={() => onOpenThread(parentMessageId)}
        className="group/line flex w-full max-w-[480px] flex-wrap justify-start gap-x-2 gap-y-0"
      >
        {repliers.length === 0 ? null : (
          <AvatarGroup
            aria-hidden="true"
            className={cn(
              "-space-x-1.5",
              // The ring is the surface behind the avatars: the band's
              // tint, or the line's own background while it is active.
              onBand &&
                "*:data-[slot=avatar]:ring-thread-tint group-hover/line:*:data-[slot=avatar]:ring-background group-focus-visible/line:*:data-[slot=avatar]:ring-background",
            )}
          >
            {repliers.map((replier) => (
              <ReplierAvatar key={replier.userId} replier={replier} />
            ))}
          </AvatarGroup>
        )}
        {words.replies === null ? null : (
          <span className="text-detail font-medium text-foreground">{words.replies}</span>
        )}
        {words.newMark === null ? null : (
          <span className="text-xs font-semibold text-foreground">{words.newMark}</span>
        )}
        {words.lastReply === null ? null : (
          <span className="inline-grid items-center">
            <span className="col-start-1 row-start-1 text-xs text-message-meta group-hover/line:invisible group-focus-visible/line:invisible">
              {words.lastReply}
            </span>
            <span className="invisible col-start-1 row-start-1 text-xs text-muted-foreground group-hover/line:visible group-focus-visible/line:visible">
              View thread
            </span>
          </span>
        )}
        {words.waiting === null ? null : (
          <span className="text-xs text-muted-foreground">{words.waiting}</span>
        )}
        {words.notSent === null ? null : (
          <span className="text-xs text-destructive">{words.notSent}</span>
        )}
        {viewing ? <span className="text-xs font-medium text-message-meta">· Viewing</span> : null}
        <ChevronRightIcon
          aria-hidden="true"
          className="ml-auto size-4 shrink-0 text-muted-foreground opacity-0 group-hover/line:opacity-100 group-focus-visible/line:opacity-100"
        />
      </Button>
    </div>
  );
}

/**
 * The mark on a reply shown in the main list: "↳ replied to a thread: <the
 * start of the message it answers>", on one line, a button that opens the
 * thread. The excerpt is someone else's text: it reaches the page as a
 * React text node only, never as Markdown or HTML (`withExcerpt`).
 */
function ReplyMark({
  parentMessageId,
  excerpt,
  onOpenThread,
}: {
  parentMessageId: string;
  excerpt: string;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  const { people } = useMentionPeople();
  const words = withExcerpt("replied to a thread", plainExcerpt(excerpt, people));
  return (
    <Button
      variant="link"
      size="inline"
      title={words}
      className="max-w-full justify-start text-xs font-normal text-muted-foreground"
      onClick={() => onOpenThread(parentMessageId)}
    >
      <span aria-hidden="true" className="shrink-0 text-message-meta">
        ↳
      </span>
      <span className="truncate">{words}</span>
    </Button>
  );
}

/**
 * A conversation's history line: who added whom, and whether the earlier
 * messages came along, as one quiet centred line, with the day above it
 * when the day changed. Never drawn as a person's message: no avatar, no
 * name heading, and never replied to. Memoised on plain values, like
 * {@link MessageRow}.
 */
const HistoryLine = memo(function HistoryLine({
  text,
  sentAt,
  dayLabel,
}: {
  text: string;
  sentAt: string;
  dayLabel: string | null;
}) {
  return (
    <li className="px-6">
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      <p className="pt-5 text-center text-detail text-muted-foreground">
        {text}{" "}
        <time dateTime={sentAt} className="text-xs">
          {formatTime(sentAt)}
        </time>
      </p>
    </li>
  );
});

/**
 * Where a Slack channel was linked to this channel, which had messages
 * already: "Linked to Slack #general on 5 June", the day in the person's
 * locale (`slackLinkedWords`), as one quiet centred line with Slack's
 * mark, at the link's place by time (the history copied from Slack sits
 * above it), with the day above it when the day changed. Never a
 * person's message: no avatar, no name, no menu. Memoised on plain
 * values, like {@link HistoryLine}.
 */
const SlackLinkedLine = memo(function SlackLinkedLine({
  slackChannelName,
  automatic,
  sentAt,
  dayLabel,
}: {
  slackChannelName: string;
  /** Auto-sync made and linked the channel: the line says "automatically". */
  automatic: boolean;
  sentAt: string;
  dayLabel: string | null;
}) {
  return (
    <li className="px-6" data-slack-linked-line="">
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      <p className="flex items-center justify-center gap-[7px] pt-5 text-detail text-muted-foreground">
        <SlackMark className="size-[11px] shrink-0" />
        <span>{slackLinkedWords(slackChannelName, sentAt, automatic)}</span>
      </p>
    </li>
  );
});

/**
 * A deleted message that keeps its place because it still has replies:
 * in the avatar's place a neutral round mark (a bin on the muted colour),
 * and "This message was deleted." in the secondary colour, with no name
 * and no time, then the line under it as any message with replies has
 * (`openThreadId`: the main list's; the panel passes none), which still
 * opens the thread, where replies still go. It offers nothing else: no
 * bar, no stand-in, no key acts on it. It starts a group, as another
 * author would (`layoutMessages`), and never carries the "NEW" line: it
 * is not new. Memoised on plain values, like {@link MessageRow}, with its
 * band while its thread is open.
 */
const DeletedRow = memo(function DeletedRow({
  messageId,
  dayLabel,
  onOpenThread,
  openThreadId,
  replyCount,
  lastReplyAt,
  repliersKey,
  hasNew,
  unsentWaiting,
  unsentNotSent,
  threadIsOpen,
}: RowThread & {
  /** For bringing it into view (`useListScroll`'s `reveal`). */
  messageId: string;
  dayLabel: string | null;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  return (
    <li
      data-message-id={messageId}
      data-thread-open={threadIsOpen ? "true" : undefined}
      data-deleted="true"
      className="px-6"
    >
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      <div
        className={cn(
          "flex gap-3",
          threadIsOpen ? "-mx-6 mt-1.5 bg-thread-tint px-6 py-1.5" : "pt-3",
        )}
      >
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <TrashIcon className="size-[15px]" />
        </span>
        <div data-message-body="" className="flex min-w-0 flex-1 flex-col">
          <p className="flex h-8 items-center text-muted-foreground">{deletedMessageText}</p>
          {openThreadId === null ? null : (
            <ThreadLine
              parentMessageId={openThreadId}
              replyCount={replyCount}
              lastReplyAt={lastReplyAt}
              repliersKey={repliersKey}
              hasNew={hasNew}
              onBand={threadIsOpen}
              viewing={threadIsOpen}
              waiting={unsentWaiting}
              notSent={unsentNotSent}
              onOpenThread={onOpenThread}
            />
          )}
        </div>
      </div>
    </li>
  );
});

/**
 * How an unsent message's text looks. One waiting or being sent starts at
 * full strength and dims only once its row has been on screen for a second,
 * by a CSS animation (`--animate-unsent-dim` in styles.css), so a quick
 * send never flickers. Both statuses share the one class on purpose: a new
 * message is `waiting` for an instant before it is `sending`, and one that
 * waits offline turns to `sending` and back at every try, and a class that
 * changed with the status would start the animation again each time. One
 * not sent is at full strength, with its reason under it.
 */
const textLook = {
  waiting: "animate-unsent-dim",
  sending: "animate-unsent-dim",
  "not-sent": undefined,
} as const;

/**
 * The status line of a message waiting or being sent appears with the
 * dimming, a second after its row does. Its line is always in the layout
 * and the accessibility tree, so nothing moves when it appears.
 */
const lateLabel = "opacity-0 animate-unsent-label";

/** What an unsent message's row says about it. */
const unsentStatusLabels = {
  waiting: "Waiting to send",
  sending: "Sending…",
  "not-sent": "Not sent",
} as const;

/**
 * One of the person's messages the server has not saved yet, after the
 * loaded ones: its text, dimmed while it waits, and where it stands (a
 * clock before "Waiting to send"). One that was not sent is a red card
 * that says why, with Try again, which sends that same
 * message again (the main process keeps its send-once id), unless its
 * files are no longer on the server (`canTryAgain`), and Delete, which
 * takes it off this computer. One waiting gets Delete too once a
 * try of it failed and none is out (`canDelete`), so a message that keeps
 * failing need not hold up the ones after it. No confirmation for Delete:
 * the person sees the very text they delete. The buttons are described by
 * the message's text and its status or reason, so a screen reader says
 * which message they act on. With a `replyParentId`, it carries the
 * "replied to a thread" mark, which opens that thread; it is never
 * replied to itself.
 */
const UnsentRow = memo(function UnsentRow({
  clientMessageId,
  text,
  authorId,
  authorName,
  status,
  problem,
  filesKey,
  canDelete,
  canTryAgain,
  startsGroup,
  replyParentId,
  replyExcerpt,
  onRetry,
  onDelete,
  onOpenLink,
  onOpenThread,
}: {
  clientMessageId: string;
  text: string;
  authorId: string;
  authorName: string;
  status: UnsentMessageEncoded["status"];
  problem: string | null;
  /** Its files as one string (`filesKeyOf`), `null` for none. */
  filesKey: string | null;
  canDelete: boolean;
  canTryAgain: boolean;
  startsGroup: boolean;
  replyParentId: string | null;
  replyExcerpt: string;
  onRetry: (clientMessageId: string) => Promise<unknown>;
  onDelete: (clientMessageId: string) => Promise<unknown>;
  onOpenLink: (url: string) => void;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  const label = unsentStatusLabels[status];
  const { people, inChannel } = useMentionPeople();
  const mentions = useMemo(
    () => unsentMentionNames(people, inChannel, authorId),
    [people, inChannel, authorId],
  );
  const files = useMemo(() => filesOfKey(filesKey), [filesKey]);
  const textId = useId();
  const reasonId = useId();
  const notSent = status === "not-sent";
  const waitingLine = (
    <>
      {status === "waiting" ? <Clock3Icon aria-hidden="true" className="size-3 shrink-0" /> : null}
      {label}
    </>
  );
  return (
    <li data-status={status} className="px-6">
      <div
        data-unsent-card={notSent ? "" : undefined}
        className={cn(
          "flex gap-3",
          // Not sent is a card: a hairline all round on a faint red wash,
          // never a stripe down one side.
          notSent
            ? cn(
                "my-1.5 rounded-lg border border-destructive/25 bg-destructive/6 px-3 py-2.5 dark:bg-destructive/10",
                startsGroup && "mt-3",
              )
            : startsGroup && "pt-3",
        )}
      >
        {startsGroup ? (
          <InitialAvatar userId={authorId} name={authorName} />
        ) : (
          <>
            <span className="sr-only">{authorName}</span>
            <span aria-hidden="true" className="w-8 shrink-0" />
          </>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          {startsGroup ? (
            <p className="flex min-w-0 items-baseline gap-2">
              <span className="truncate font-semibold">{authorName}</span>
            </p>
          ) : null}
          {replyParentId === null ? null : (
            <ReplyMark
              parentMessageId={replyParentId}
              excerpt={replyExcerpt}
              onOpenThread={onOpenThread}
            />
          )}
          <div id={textId} className={textLook[status]}>
            {text === "" ? null : (
              <MessageText text={text} onOpenLink={onOpenLink} mentions={mentions} />
            )}
            <FileTileList files={files} />
          </div>
          {notSent ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <p id={reasonId} className="text-xs text-destructive">
                {label}. {problem}
              </p>
              {canTryAgain ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  aria-describedby={`${reasonId} ${textId}`}
                  pendingAnnouncement="Sending"
                  onClick={() => onRetry(clientMessageId)}
                >
                  Try again
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                aria-describedby={`${reasonId} ${textId}`}
                pendingAnnouncement="Deleting"
                onClick={() => onDelete(clientMessageId)}
              >
                Delete
              </Button>
            </div>
          ) : canDelete ? (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <p id={reasonId} className="flex items-center gap-1 text-xs text-muted-foreground">
                {waitingLine}
              </p>
              <Button
                variant="ghost"
                size="sm"
                aria-describedby={`${reasonId} ${textId}`}
                pendingAnnouncement="Deleting"
                onClick={() => onDelete(clientMessageId)}
              >
                Delete
              </Button>
            </div>
          ) : (
            <p className={cn("flex items-center gap-1 text-xs text-muted-foreground", lateLabel)}>
              {waitingLine}
            </p>
          )}
        </div>
      </div>
    </li>
  );
});
