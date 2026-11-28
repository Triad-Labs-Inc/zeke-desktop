import type { ChannelMessagesViewEncoded, UnsentMessageStatus } from "@zeke/shared";
import { memo, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { initials } from "../lib/initials.ts";
import {
  historyLineText,
  isConversation,
  namesInWords,
  othersIn,
  placeName,
} from "../lib/conversations.ts";
import { formatTime, layoutMessages } from "../lib/messageGroups.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { type MessagesController, messagesOf } from "../lib/useMessages.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { MessageText } from "./message-text.tsx";
import { Button } from "./ui/button.tsx";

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
 * A view about another channel (the main process has not replaced it yet)
 * counts as loading, so it never shows another channel's messages.
 */
export function MessagePane({
  entry,
  channel,
  messages,
  canPost,
  offlineLineShown = false,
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
  if (!hasUnsent && view.messages.length === 0) {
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
      offlineLineShown={offlineLineShown}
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

function CouldNotLoadMessages({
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

/** At or within this many pixels of the bottom counts as being at the bottom. */
const nearBottomPx = 8;
/** Scrolling to within this many pixels of the top loads the older messages. */
const loadOlderWithinPx = 300;

/** Where the scroller stood after the last change or scroll. */
interface ScrollSnapshot {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly atBottom: boolean;
}

const measure = (scroller: HTMLElement): ScrollSnapshot => ({
  scrollTop: scroller.scrollTop,
  scrollHeight: scroller.scrollHeight,
  atBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= nearBottomPx,
});

const scrollToBottom = (scroller: HTMLElement) => {
  scroller.scrollTop = scroller.scrollHeight;
};

/**
 * The loaded messages, oldest first, in a scrolling region. The page that
 * shows it keys it by channel, so each channel starts with a fresh one.
 *
 * Where it scrolls:
 *
 * - When the messages first appear, it shows the newest at the bottom.
 * - When messages are added at the bottom (a send, a reload), it stays at
 *   the bottom if it was there, and always when the new last message is
 *   the person's own (`isOwn`). Someone who scrolled up to read is not
 *   moved by others' messages.
 * - When older messages are added at the top, the message the person was
 *   looking at stays where it was: the scroll position moves by exactly
 *   the height that was added above. That is done here, by hand, and the
 *   scroller sets `overflow-anchor: none` so Chromium's own scroll
 *   anchoring does not move it a second time. The rule by hand is the one
 *   relied on because it is deterministic, keyed on the first message's
 *   id, and can be tested; Chromium's anchoring picks its own anchor node.
 * - Near the top, it loads the older messages, once per first message,
 *   and never while a load is out or after one failed (then Try again).
 *   "Load older messages" at the top does the same for the keyboard and
 *   screen readers.
 *
 * A long history stays responsive without a virtual list: a list that
 * mounts only the rows on screen must guess the height of the others,
 * and with rows of every height those guesses fight the scroll position
 * kept above. Each row instead sets `content-visibility: auto`, so
 * Chromium skips the layout and paint of rows off screen, with an
 * estimated height (`contain-intrinsic-size`) until a row has been drawn
 * once. And each row is memoised on the plain values it draws, because
 * every push from the main process carries fresh objects.
 */
function MessageList({
  entry,
  channel,
  view,
  messages,
  offlineLineShown,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  view: ChannelMessagesViewEncoded;
  messages: MessagesController;
  offlineLineShown: boolean;
}) {
  const scroller = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const snapshot = useRef<ScrollSnapshot>({ scrollTop: 0, scrollHeight: 0, atBottom: true });
  // The first and last message ids the scroll position was last set for.
  const shown = useRef<{ firstId: string | undefined; lastId: string | undefined }>({
    firstId: undefined,
    lastId: undefined,
  });
  // The first message id when older messages were last asked for.
  const askedOlderBefore = useRef<string | undefined>(undefined);

  // "Today" and "Yesterday" are worked out from the clock whenever the
  // messages change, which every load and push does.
  const layout = useMemo(() => layoutMessages(view.messages), [view.messages]);
  const firstId = view.messages[0]?.id;
  const last = view.messages.at(-1);
  // The person's unsent messages come last: a new one counts as their own
  // new message, and so does one that moves into the list once saved.
  const lastUnsent = view.unsent.at(-1);
  const lastId = lastUnsent?.clientMessageId ?? last?.id;
  const lastIsOwn = lastUnsent !== undefined || (last?.isOwn ?? false);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) {
      return;
    }
    const before = shown.current;
    const was = snapshot.current;
    if (before.firstId === undefined) {
      scrollToBottom(element);
    } else if (firstId !== before.firstId) {
      if (view.messages.some((message) => message.id === before.firstId)) {
        // Older messages were added above: keep the same message in view.
        element.scrollTop = was.scrollTop + (element.scrollHeight - was.scrollHeight);
      } else {
        // A reload replaced the messages: there is nothing to keep in view.
        scrollToBottom(element);
      }
    }
    if (before.lastId !== undefined && lastId !== before.lastId) {
      // The person's own new message is shown even if they had scrolled up.
      if (was.atBottom || lastIsOwn) {
        scrollToBottom(element);
      }
    }
    shown.current = { firstId, lastId };
    snapshot.current = measure(element);
  }, [view.messages, firstId, lastId, lastIsOwn]);

  // A row drawn for the first time, a code block, a font that loads late or
  // a window resized all change heights without a new message: someone at
  // the bottom stays there.
  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (element === null || inner === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (snapshot.current.atBottom) {
        scrollToBottom(element);
      }
      snapshot.current = measure(element);
    });
    observer.observe(inner);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const loadOlder = () =>
    messages.act(() =>
      window.zeke.loadOlderMessages(entry.accountId, entry.workspace.id, channel.id),
    );

  const retryUnsent = (clientMessageId: string) =>
    messages.act(() =>
      window.zeke.retryUnsentMessage(
        entry.accountId,
        entry.workspace.id,
        channel.id,
        clientMessageId,
      ),
    );
  const deleteUnsent = (clientMessageId: string) =>
    messages.act(() =>
      window.zeke.deleteUnsentMessage(
        entry.accountId,
        entry.workspace.id,
        channel.id,
        clientMessageId,
      ),
    );

  const onScroll = () => {
    const element = scroller.current;
    if (element === null) {
      return;
    }
    snapshot.current = measure(element);
    if (
      element.scrollTop <= loadOlderWithinPx &&
      view.hasOlder &&
      view.olderStatus === "idle" &&
      askedOlderBefore.current !== firstId
    ) {
      askedOlderBefore.current = firstId;
      void loadOlder();
    }
  };

  return (
    <section
      ref={scroller}
      aria-label={`Messages in ${placeName(channel, entry.accountId)}`}
      onScroll={onScroll}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto [overflow-anchor:none]"
    >
      {/* `mt-auto` keeps a short history at the bottom, next to the text box. */}
      <div ref={content} className="mt-auto pt-4 pb-4">
        {view.messages.length > 0 || view.status === "loaded" ? (
          <OlderMessages view={view} start={startOf(channel, entry.accountId)} onLoad={loadOlder} />
        ) : null}
        <ol>
          {layout.map(({ message, startsGroup, dayLabel }) =>
            message.event === null ? (
              <MessageRow
                key={message.id}
                text={message.text}
                authorName={message.author?.name ?? null}
                sentAt={message.sentAt}
                startsGroup={startsGroup}
                dayLabel={dayLabel}
                onOpenLink={messages.openLink}
              />
            ) : (
              <HistoryLine
                key={message.id}
                text={historyLineText({
                  actorName: message.author?.name ?? null,
                  actorIsYou: message.isOwn,
                  people: message.event.people,
                  viewerId: entry.accountId,
                  sharedHistory: message.event.sharedHistory,
                })}
                sentAt={message.sentAt}
                dayLabel={dayLabel}
              />
            ),
          )}
          {view.unsent.map((row, index) => (
            <UnsentRow
              key={row.clientMessageId}
              clientMessageId={row.clientMessageId}
              text={row.text}
              authorName={row.authorName}
              status={row.status}
              problem={row.problem}
              canDelete={row.canDelete}
              startsGroup={index === 0}
              onRetry={retryUnsent}
              onDelete={deleteUnsent}
              onOpenLink={messages.openLink}
            />
          ))}
        </ol>
        {view.status === "unreachable" && !offlineLineShown ? (
          <CouldNotLoadMessages
            messages={messages}
            inConversation={isConversation(channel)}
            quiet
          />
        ) : null}
      </div>
    </section>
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
  const others = othersIn(channel, viewerId);
  if (others.length === 0) {
    return "This is the start of your notes. Only you can see them.";
  }
  return (
    <>
      This is the start of your conversation with{" "}
      <span className="wrap-anywhere">{namesInWords(others.map((person) => person.name))}</span>.
    </>
  );
}

/** What sits above the oldest loaded message. */
function OlderMessages({
  view,
  start,
  onLoad,
}: {
  view: ChannelMessagesViewEncoded;
  /** What the top says once nothing older is left (`startOf`). */
  start: ReactNode;
  onLoad: () => Promise<unknown>;
}) {
  if (view.olderStatus === "loading") {
    return (
      <p role="status" className="px-6 py-1.5 text-center text-muted-foreground">
        Loading older messages…
      </p>
    );
  }
  if (view.olderStatus === "failed") {
    return (
      <div className="flex flex-wrap items-center justify-center gap-3 px-6 py-1.5">
        <p role="alert">Zeke could not load older messages.</p>
        <Button variant="outline" pendingAnnouncement="Loading" onClick={onLoad}>
          Try again
        </Button>
      </div>
    );
  }
  if (view.hasOlder) {
    return (
      <div className="flex justify-center px-6">
        <Button
          variant="ghost"
          className="text-muted-foreground"
          pendingAnnouncement="Loading"
          onClick={onLoad}
        >
          Load older messages
        </Button>
      </div>
    );
  }
  return <p className="px-6 pt-2 text-muted-foreground">{start}</p>;
}

/**
 * One message. Its props are the plain values it draws, never the message
 * object, and `memo` compares them, so a push from the main process (fresh
 * objects every time) renders again only the rows whose values changed:
 * usually the new last one, and the one before it when its group changed.
 *
 * `content-visibility: auto` lets Chromium skip the row while it is off
 * screen. Until it has been drawn once, it counts as the estimated height
 * in `contain-intrinsic-size` (one line of text, a group's first message,
 * or one with a day above it); `auto` then remembers the real height.
 */
const MessageRow = memo(function MessageRow({
  text,
  authorName,
  sentAt,
  startsGroup,
  dayLabel,
  onOpenLink,
}: {
  text: string;
  /** `null` for an account that no longer exists. */
  authorName: string | null;
  sentAt: string;
  startsGroup: boolean;
  dayLabel: string | null;
  onOpenLink: (url: string) => void;
}) {
  const time = formatTime(sentAt);
  const name = authorName ?? "Deleted account";
  const estimatedHeight =
    dayLabel !== null
      ? "[contain-intrinsic-size:auto_102px]"
      : startsGroup
        ? "[contain-intrinsic-size:auto_64px]"
        : "[contain-intrinsic-size:auto_22px]";
  return (
    <li className={cn("group px-6 [content-visibility:auto]", estimatedHeight)}>
      {dayLabel === null ? null : (
        <h2 className="flex items-center gap-3 pt-6 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
          <span aria-hidden="true" className="h-px flex-1 bg-muted" />
          {dayLabel}
          <span aria-hidden="true" className="h-px flex-1 bg-muted" />
        </h2>
      )}
      <div className={cn("relative flex gap-3", startsGroup && "pt-5")}>
        {startsGroup ? (
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[13px]/none font-semibold"
          >
            {authorName === null ? "?" : initials(authorName)}
          </span>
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
                {time}
              </time>
            </p>
          ) : null}
          <MessageText text={text} onOpenLink={onOpenLink} />
        </div>
      </div>
    </li>
  );
});

/**
 * A conversation's history line: who added whom, and whether the earlier
 * messages came along, as one quiet centred line, with the day above it
 * when the day changed. Never drawn as a person's message: no avatar, no
 * name heading. Memoised on plain values, like {@link MessageRow}.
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
      {dayLabel === null ? null : (
        <h2 className="flex items-center gap-3 pt-6 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
          <span aria-hidden="true" className="h-px flex-1 bg-muted" />
          {dayLabel}
          <span aria-hidden="true" className="h-px flex-1 bg-muted" />
        </h2>
      )}
      <p className="pt-5 text-center text-[13px]/5 text-muted-foreground">
        {text}{" "}
        <time dateTime={sentAt} className="text-xs/5">
          {formatTime(sentAt)}
        </time>
      </p>
    </li>
  );
});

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
 * which message they act on.
 */
const UnsentRow = memo(function UnsentRow({
  clientMessageId,
  text,
  authorName,
  status,
  problem,
  canDelete,
  startsGroup,
  onRetry,
  onDelete,
  onOpenLink,
}: {
  clientMessageId: string;
  text: string;
  authorName: string;
  status: UnsentMessageStatus;
  problem: string | null;
  canDelete: boolean;
  startsGroup: boolean;
  onRetry: (clientMessageId: string) => Promise<unknown>;
  onDelete: (clientMessageId: string) => Promise<unknown>;
  onOpenLink: (url: string) => void;
}) {
  const label = unsentStatusLabels[status];
  const textId = useId();
  const reasonId = useId();
  return (
    <li className="px-6">
      <div className={cn("flex gap-3", startsGroup && "pt-5")}>
        {startsGroup ? (
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[13px]/none font-semibold"
          >
            {initials(authorName)}
          </span>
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
          <div id={textId} className={cn(status !== "not-sent" && "opacity-70")}>
            <MessageText text={text} onOpenLink={onOpenLink} />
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
            <p className="text-xs/[18px] text-muted-foreground">{label}</p>
          )}
        </div>
      </div>
    </li>
  );
});
