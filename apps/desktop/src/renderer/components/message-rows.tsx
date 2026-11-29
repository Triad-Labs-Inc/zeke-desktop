import type {
  ChannelMessagesViewEncoded,
  MessageViewEncoded,
  OlderMessagesStatus,
} from "@zeke/shared";
import { MessageSquareIcon } from "lucide-react";
import { memo, type ReactNode, useId, useMemo } from "react";
import { historyLineText } from "../lib/conversations.ts";
import { type DayStyle, formatTime, layoutMessages } from "../lib/messageGroups.ts";
import { useMentionPeople } from "../lib/mentionPeople.ts";
import {
  mentionNamesOf,
  mentionsKeyOf,
  plainExcerpt,
  unsentMentionNames,
} from "../lib/mentions.ts";
import { threadExcerpt, threadLineWords, withExcerpt } from "../lib/threads.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { cn } from "../lib/utils.ts";
import { MessageText } from "./message-text.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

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
  unsentWaiting: 0,
  unsentNotSent: 0,
  threadIsOpen: false,
};

/** The panel's rows: none offers a thread. */
export const offersNoThread = (): RowThread => noThread;

/**
 * The rows of `messages`, oldest first, grouped and with a day above each
 * new day (`layoutMessages`): written messages as {@link MessageRow},
 * history lines as {@link HistoryLine}. `threadOf` says what each written
 * one shows about threads. With `newAfterSequence` (the main list only),
 * the "NEW" line sits above the first message past it that someone else
 * wrote. Goes inside an `<ol>`.
 */
export function MessageRows({
  messages,
  days = "lines",
  newAfterSequence = null,
  viewerId,
  threadOf,
  onOpenLink,
  onOpenThread,
}: {
  messages: ReadonlyArray<MessageViewEncoded>;
  /** Where the rows say their day: on lines between them, or in their times. */
  days?: DayStyle;
  /** The read position the "NEW" line follows, or `null` for none. */
  newAfterSequence?: number | null;
  viewerId: string;
  threadOf: (message: MessageViewEncoded) => RowThread;
  onOpenLink: (url: string) => void;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  // "Today" and "Yesterday" are worked out from the clock whenever the
  // messages change, which every load and push does.
  const layout = useMemo(
    () => layoutMessages(messages, undefined, days, newAfterSequence),
    [messages, days, newAfterSequence],
  );
  return layout.map(({ message, startsGroup, dayLabel, startsNew, when }) =>
    message.event === null ? (
      <MessageRow
        key={message.id}
        messageId={message.id}
        text={message.text}
        mentionsKey={mentionsKeyOf(message.mentions)}
        readerId={viewerId}
        authorId={message.author?.userId ?? null}
        authorName={message.author?.name ?? null}
        sentAt={message.sentAt}
        when={when}
        startsGroup={startsGroup}
        dayLabel={dayLabel}
        startsNew={startsNew}
        onOpenLink={onOpenLink}
        onOpenThread={onOpenThread}
        {...threadOf(message)}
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
    ),
  );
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
      canDelete={row.canDelete}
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
      <p role="status" className="px-6 py-1.5 text-center text-muted-foreground">
        Loading older {noun}…
      </p>
    );
  }
  if (olderStatus === "failed") {
    return (
      <div className="flex flex-wrap items-center justify-center gap-3 px-6 py-1.5">
        <p role="alert">Zeke could not load older {noun}.</p>
        <Button variant="outline" pendingAnnouncement="Loading" onClick={onLoad}>
          Try again
        </Button>
      </div>
    );
  }
  if (hasOlder) {
    return (
      <div className="flex justify-center px-6">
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
 * The "NEW" line above the first unread message: a 1-pixel clay rule
 * across the list with "NEW" at its right end. 30 pixels high with its
 * space above, which `MessageRow` adds to its estimated height.
 */
function NewLine() {
  return (
    <div
      role="separator"
      aria-label="New messages"
      className="flex items-center gap-2 pt-4 text-[11px]/[14px] font-semibold tracking-[0.06em] text-clay"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-clay" />
      <span aria-hidden="true">NEW</span>
    </div>
  );
}

/** The day above the first message of a day: "Today", "Monday 23 November". */
function DayHeading({ label }: { label: string }) {
  return (
    <h2 className="flex items-center gap-3 pt-6 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
      <span aria-hidden="true" className="h-px flex-1 bg-muted" />
      {label}
      <span aria-hidden="true" className="h-px flex-1 bg-muted" />
    </h2>
  );
}

/**
 * One message. Its props are the plain values it draws, never the message
 * object, and `memo` compares them, so a push from the main process (fresh
 * objects every time) renders again only the rows whose values changed:
 * usually the new last one, and the one before it when its group changed.
 *
 * With an `openThreadId`, "Reply in thread" shows at its top right on
 * hover, or when anything in the row has the focus, so it is reached from
 * the keyboard too; a reply shown in the main list carries its "replied
 * to a thread" mark above its text, and a message with replies (or the
 * person's unsent replies) the line under it. Each opens the thread.
 *
 * With `threadIsOpen`, the message (not the day above it) sits on a band
 * of `--thread-tint` the width of the list.
 *
 * With `startsNew`, the "NEW" line sits above it (under its day, if it has
 * one); the layout makes such a message start a group, so its author
 * shows.
 *
 * `content-visibility: auto` lets Chromium skip the row while it is off
 * screen. Until it has been drawn once, it counts as the estimated height
 * in `contain-intrinsic-size` (one line of text, a group's first message,
 * or one with a day above it, each 30 pixels more under the "NEW" line);
 * `auto` then remembers the real height. It also clips what the row draws
 * outside itself, so nothing in it sticks out.
 */
const MessageRow = memo(function MessageRow({
  messageId,
  text,
  mentionsKey,
  readerId,
  authorId,
  authorName,
  sentAt,
  when,
  startsGroup,
  dayLabel,
  startsNew,
  onOpenLink,
  onOpenThread,
  openThreadId,
  replyExcerpt,
  replyCount,
  lastReplyAt,
  unsentWaiting,
  unsentNotSent,
  threadIsOpen,
}: RowThread & {
  /** For bringing it into view (`useListScroll`'s `reveal`). */
  messageId: string;
  text: string;
  /** What the message mentions, as `mentionsKeyOf` writes it; `null` for none. */
  mentionsKey: string | null;
  /** The person looking: their mention is highlighted. */
  readerId: string;
  /** `null`, as the name, for an account that no longer exists. */
  authorId: string | null;
  /** `null` for an account that no longer exists. */
  authorName: string | null;
  sentAt: string;
  /** The time beside the name at the start of a group (`MessageLayout.when`). */
  when: string;
  startsGroup: boolean;
  dayLabel: string | null;
  /** Whether the "NEW" line sits above it. */
  startsNew: boolean;
  onOpenLink: (url: string) => void;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  const time = formatTime(sentAt);
  const name = authorName ?? "Deleted account";
  const mentions = useMemo(() => mentionNamesOf(mentionsKey, readerId), [mentionsKey, readerId]);
  // Written out whole, so Tailwind finds each class in the source.
  const estimatedHeight = startsNew
    ? dayLabel !== null
      ? "[contain-intrinsic-size:auto_132px]"
      : "[contain-intrinsic-size:auto_94px]"
    : dayLabel !== null
      ? "[contain-intrinsic-size:auto_102px]"
      : startsGroup
        ? "[contain-intrinsic-size:auto_64px]"
        : "[contain-intrinsic-size:auto_22px]";
  return (
    <li
      data-message-id={messageId}
      // For tests: the band is the only sign on screen.
      data-thread-open={threadIsOpen ? "true" : undefined}
      className={cn("group px-6 [content-visibility:auto]", estimatedHeight)}
    >
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      {startsNew ? <NewLine /> : null}
      {/* The band of a message whose thread is open reaches over the row's
          padding, edge to edge, and leaves the day above out. It has 6
          pixels of its own above and below the message; a group's gap
          stays outside it, the same 20 pixels in all. */}
      <div
        className={cn(
          "relative flex gap-3",
          startsGroup && (threadIsOpen ? "mt-3.5" : "pt-5"),
          threadIsOpen && "-mx-6 bg-thread-tint px-6 py-1.5",
        )}
      >
        {startsGroup ? (
          <InitialAvatar userId={authorId} name={authorName} />
        ) : (
          <>
            {/* Not shown, so a screen reader reads who wrote each message. */}
            <span className="sr-only">{name}</span>
            {/*
             * The time of a grouped message shows on hover or focus. It is
             * always in the layout (and the accessibility tree), only
             * transparent, so showing it moves nothing. Times are 24-hour
             * (`formatTime`), and the widest, "23:59", fits in the avatar's
             * 32 pixels at this size; anything wider stays on one line and
             * overflows to the left, into the row's padding.
             */}
            <time
              dateTime={sentAt}
              className="flex w-8 shrink-0 justify-end text-[11px]/[22px] whitespace-nowrap text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
            >
              {time}
            </time>
          </>
        )}
        <div className="flex max-w-[720px] min-w-0 flex-1 flex-col">
          {startsGroup ? (
            <p className="flex min-w-0 items-baseline gap-2">
              <span
                className={cn(
                  "truncate font-semibold",
                  authorName === null && "font-normal text-muted-foreground italic",
                )}
              >
                {name}
              </span>
              <time dateTime={sentAt} className="shrink-0 text-xs/[22px] text-muted-foreground">
                {when}
              </time>
            </p>
          ) : null}
          {openThreadId !== null && replyExcerpt !== null ? (
            <ReplyMark
              parentMessageId={openThreadId}
              excerpt={replyExcerpt}
              onOpenThread={onOpenThread}
            />
          ) : null}
          <MessageText text={text} onOpenLink={onOpenLink} mentions={mentions} />
          {openThreadId === null ? null : (
            <ThreadLine
              parentMessageId={openThreadId}
              replyCount={replyCount}
              lastReplyAt={lastReplyAt}
              waiting={unsentWaiting}
              notSent={unsentNotSent}
              onOpenThread={onOpenThread}
            />
          )}
        </div>
        {openThreadId === null ? null : (
          <Button
            variant="outline"
            className={cn(
              "absolute top-0 right-0 gap-1 px-2 py-px text-xs/[18px] opacity-0 shadow-xs group-focus-within:opacity-100 group-hover:opacity-100",
              // Inside the band's padding, where it sits on other rows.
              threadIsOpen && "top-1.5 right-6",
            )}
            onClick={() => onOpenThread(openThreadId)}
          >
            <MessageSquareIcon aria-hidden="true" className="size-3.5" />
            Reply in thread
          </Button>
        )}
      </div>
    </li>
  );
});

/**
 * The line under a message with replies: "3 replies", then a quieter
 * "Last reply 14:05", and the person's replies there that the server has
 * not saved yet ("1 reply not sent"), so a reply not sent is never out of
 * sight while its message is on screen. A button that opens the thread;
 * nothing when there is nothing to say. Narrow, it wraps between parts.
 */
function ThreadLine({
  parentMessageId,
  replyCount,
  lastReplyAt,
  waiting,
  notSent,
  onOpenThread,
}: {
  parentMessageId: string;
  replyCount: number;
  lastReplyAt: string | null;
  waiting: number;
  notSent: number;
  onOpenThread: (parentMessageId: string) => Promise<unknown>;
}) {
  const words = threadLineWords({ replyCount, lastReplyAt, waiting, notSent });
  if (words === null) {
    return null;
  }
  const parts = [
    { key: "replies", text: words.replies, className: "text-[13px]/[18px] text-foreground" },
    {
      key: "last-reply",
      text: words.lastReply,
      className: "text-xs/[18px] font-normal text-muted-foreground",
    },
    {
      key: "waiting",
      text: words.waiting,
      className: "text-xs/[18px] font-normal text-muted-foreground",
    },
    {
      key: "not-sent",
      text: words.notSent,
      className: "text-xs/[18px] font-normal text-destructive",
    },
  ].filter((part) => part.text !== null);
  return (
    // 6 pixels under the message's text.
    <div className="pt-1.5">
      <Button
        variant="link"
        // The parts are set apart by space on screen; the name reads them
        // as one line.
        aria-label={parts.map((part) => part.text).join(" · ")}
        className="h-auto max-w-full flex-wrap items-baseline justify-start gap-0 gap-x-2 p-0 text-left whitespace-normal"
        onClick={() => onOpenThread(parentMessageId)}
      >
        {parts.map((part) => (
          <span key={part.key} className={part.className}>
            {part.text}
          </span>
        ))}
      </Button>
    </div>
  );
}

/**
 * The mark on a reply shown in the main list: "replied to a thread: <the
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
      title={words}
      className="h-auto max-w-full justify-start px-0 py-0 text-xs/[18px] font-normal text-muted-foreground"
      onClick={() => onOpenThread(parentMessageId)}
    >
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
    <li
      className={cn(
        "px-6 [content-visibility:auto]",
        dayLabel === null
          ? "[contain-intrinsic-size:auto_42px]"
          : "[contain-intrinsic-size:auto_82px]",
      )}
    >
      {dayLabel === null ? null : <DayHeading label={dayLabel} />}
      <p className="pt-5 text-center text-[13px]/5 text-muted-foreground">
        {text}{" "}
        <time dateTime={sentAt} className="text-xs/5">
          {formatTime(sentAt)}
        </time>
      </p>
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
 * loaded ones: its text, dimmed while it waits, and where it stands. One
 * that was not sent says why, with Try again, which sends that same
 * message again (the main process keeps its send-once id), and Delete,
 * which takes it off this computer. One waiting gets Delete too once a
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
  canDelete,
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
  canDelete: boolean;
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
  const textId = useId();
  const reasonId = useId();
  return (
    <li data-status={status} className="px-6">
      <div className={cn("flex gap-3", startsGroup && "pt-5")}>
        {startsGroup ? (
          <InitialAvatar userId={authorId} name={authorName} />
        ) : (
          <>
            <span className="sr-only">{authorName}</span>
            <span aria-hidden="true" className="w-8 shrink-0" />
          </>
        )}
        <div className="flex max-w-[720px] min-w-0 flex-1 flex-col">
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
            <MessageText text={text} onOpenLink={onOpenLink} mentions={mentions} />
          </div>
          {status === "not-sent" ? (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <p id={reasonId} className="text-xs/[18px] text-destructive">
                {label}. {problem}
              </p>
              <Button
                variant="outline"
                className="px-2 py-0.5"
                aria-describedby={`${reasonId} ${textId}`}
                pendingAnnouncement="Sending"
                onClick={() => onRetry(clientMessageId)}
              >
                Try again
              </Button>
              <Button
                variant="ghost"
                className="px-2 py-0.5"
                aria-describedby={`${reasonId} ${textId}`}
                pendingAnnouncement="Deleting"
                onClick={() => onDelete(clientMessageId)}
              >
                Delete
              </Button>
            </div>
          ) : canDelete ? (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <p id={reasonId} className="text-xs/[18px] text-muted-foreground">
                {label}
              </p>
              <Button
                variant="ghost"
                className="px-2 py-0.5"
                aria-describedby={`${reasonId} ${textId}`}
                pendingAnnouncement="Deleting"
                onClick={() => onDelete(clientMessageId)}
              >
                Delete
              </Button>
            </div>
          ) : (
            <p className={cn("text-xs/[18px] text-muted-foreground", lateLabel)}>{label}</p>
          )}
        </div>
      </div>
    </li>
  );
});
