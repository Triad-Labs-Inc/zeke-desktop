import type { MessageViewEncoded } from "@zeke/shared";
import { windowLocale } from "./days.ts";

/**
 * How the message list lays out its messages: which ones start a group,
 * where a day separator goes, and how days and times read. Pure
 * functions, so they are tested with a fixed clock and time zone.
 *
 * Days and times use this computer's time zone, and the window's locale
 * (`windowLocale` in `days.ts` says why).
 */

/** The name a message shows for an author whose account no longer exists. */
export const deletedAccountName = "Deleted account";

/** A message more than this long after the one before it starts a new group. */
export const groupWindowMs = 5 * 60 * 1000;

/** One message, with what the list draws around it. */
export interface MessageLayout {
  readonly message: MessageViewEncoded;
  /**
   * Whether it starts a group, and so shows the avatar, name and time. The
   * messages after it in the same group show only their text.
   */
  readonly startsGroup: boolean;
  /** The day separator above it ("Today"), or `null` when the day did not change. */
  readonly dayLabel: string | null;
  /**
   * Whether the "NEW" line sits above it: the first message past the read
   * position the line follows that someone else wrote (see
   * {@link layoutMessages}).
   */
  readonly startsNew: boolean;
  /**
   * Whether "History from Slack" sits above it: the oldest message the
   * Slack history copy wrote, once nothing older is left to load above it,
   * and never more than one message of a list (see {@link layoutMessages}).
   */
  readonly startsSlackHistory: boolean;
  /**
   * When it was sent, as the start of a group writes it beside the name:
   * the time ("19:18"), or with {@link DayStyle} `in-times` the day too
   * ("Today at 19:18").
   */
  readonly when: string;
}

/**
 * Where a list says which day its messages are from: on a line of its own
 * above the first message of each day (the channel's list), or in the time
 * beside the name of each group, with no lines (a thread's panel, which is
 * narrow and short).
 */
export type DayStyle = "lines" | "in-times";

/** Whether `message` shows files: its own, or a message from Slack's cards of Slack files. */
const hasFiles = (message: MessageViewEncoded) =>
  (message.files?.length ?? 0) > 0 || (message.slackFiles?.length ?? 0) > 0;

/** A number for the local day of `date`, the same for every instant of that day. */
const dayNumber = (date: Date) =>
  date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();

/**
 * Who wrote a message, for grouping: the member's user id, someone only in
 * Slack's Slack person (never a user id), or `null` for an account deleted.
 */
const authorKeyOf = (message: MessageViewEncoded) =>
  message.author?.userId ??
  (message.slackAuthor === undefined ? null : `slack:${message.slackAuthor.slackPersonId}`);

/**
 * The layout of `messages`, oldest first, in one pass. A message starts a
 * group when it is the first of its day, when its author differs from the one
 * before, when more than {@link groupWindowMs} passed since the one before,
 * when either has no author (two deleted accounts may be two different
 * people), when either is a history line ("Ada added Linus…", or the line of
 * a Slack link), which the list draws apart from the messages around it, or
 * when either is a deleted message ("This message was deleted.", which keeps
 * its place for its replies): it stands apart as a different author would. A
 * message of files alone (no text) after one with files starts a group too:
 * grouped, its pictures would sit just under the previous message's and read
 * as one message.
 *
 * `days` says where the day is written ({@link DayStyle}). Either way the
 * first message of a day starts a group, so with `in-times` every day's
 * first message carries its day.
 *
 * With `newAfterSequence`, the first written message with a larger
 * sequence that the person did not write starts the "NEW" line, and a
 * group, so the first unread message shows its author. The person's own
 * messages, history lines, deleted messages and messages the Slack history
 * copy wrote never count as unread, so they never carry it: a deleted
 * message is not new, and history is never unread.
 *
 * The first message the Slack history copy wrote (`slackHistory`) carries
 * "History from Slack" above it, and starts a group: the oldest copied
 * message. Only the first: in a channel that had messages when it was
 * linked, the copied history sits among them by time, so copied and
 * written messages take turns, and the line is drawn once. It waits while
 * `olderToLoad` says older messages may still come above (the copy may
 * have written older ones there, among the channel's own), so it never
 * jumps up as they load. Only the main list draws the line
 * (`slackHistoryLine`): a thread's copied replies carry none.
 */
export function layoutMessages(
  messages: ReadonlyArray<MessageViewEncoded>,
  {
    now = new Date(),
    days = "lines",
    newAfterSequence = null,
    olderToLoad = false,
    slackHistoryLine = false,
  }: {
    /** The clock "Today" and "Yesterday" are worked out from. */
    readonly now?: Date;
    readonly days?: DayStyle;
    readonly newAfterSequence?: number | null;
    readonly olderToLoad?: boolean;
    readonly slackHistoryLine?: boolean;
  } = {},
): MessageLayout[] {
  const layout: MessageLayout[] = [];
  let previous: { message: MessageViewEncoded; time: number; day: number } | undefined;
  let newLineDrawn = newAfterSequence === null;
  let slackHistoryDrawn = !slackHistoryLine;
  for (const message of messages) {
    const sentAt = new Date(message.sentAt);
    const time = sentAt.getTime();
    const day = dayNumber(sentAt);
    const newDay = previous === undefined || day !== previous.day;
    const startsNew =
      !newLineDrawn &&
      newAfterSequence !== null &&
      message.sequence > newAfterSequence &&
      !message.isOwn &&
      message.event === null &&
      // A doc card is never unread (the server counts only written messages).
      message.docShared === undefined &&
      !message.deleted &&
      // History is never unread: no message the Slack history copy wrote.
      message.copiedFromSlack !== true;
    if (startsNew) {
      newLineDrawn = true;
    }
    const startsSlackHistory = !slackHistoryDrawn && message.slackHistory === true && !olderToLoad;
    if (message.slackHistory === true) {
      // Drawn here or not, no later message carries it.
      slackHistoryDrawn = true;
    }
    const startsGroup =
      startsNew ||
      startsSlackHistory ||
      newDay ||
      previous === undefined ||
      message.event !== null ||
      previous.message.event !== null ||
      message.deleted ||
      previous.message.deleted ||
      authorKeyOf(message) === null ||
      authorKeyOf(previous.message) === null ||
      authorKeyOf(message) !== authorKeyOf(previous.message) ||
      time - previous.time > groupWindowMs ||
      (hasFiles(previous.message) && hasFiles(message) && message.text === "");
    layout.push({
      message,
      startsGroup,
      dayLabel: newDay && days === "lines" ? dayLabel(sentAt, now) : null,
      startsNew,
      startsSlackHistory,
      when: days === "lines" ? formatTime(message.sentAt) : dayAndTime(message.sentAt, now),
    });
    previous = { message, time, day };
  }
  return layout;
}

// Making an `Intl.DateTimeFormat` is slow next to using one, and a long
// list formats thousands of times, so each format is made once, on first
// use: a format keeps the time zone it was made in, and tests set theirs
// after the imports.
const formats = new Map<string, Intl.DateTimeFormat>();

const formatFor = (name: string, options: Intl.DateTimeFormatOptions) => {
  let format = formats.get(name);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(windowLocale, options);
    formats.set(name, format);
  }
  return format;
};

/**
 * The separator for the day of `date`: "Today", "Yesterday", else the
 * weekday and date ("Monday 23 November"), with the year when it is not
 * this year.
 */
export function dayLabel(date: Date, now: Date): string {
  const day = dayNumber(date);
  if (day === dayNumber(now)) {
    return "Today";
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === dayNumber(yesterday)) {
    return "Yesterday";
  }
  return date.getFullYear() === now.getFullYear()
    ? formatFor("day", { weekday: "long", day: "numeric", month: "long" }).format(date)
    : formatFor("day-year", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(date);
}

/** The time of an ISO 8601 instant, in hours and minutes ("9:41", "17:05"). */
export function formatTime(iso: string): string {
  return formatFor("time", { hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/**
 * The day and time of an ISO 8601 instant, for a time that must say its
 * day itself: "Today at 19:18", "Yesterday at 19:18", else the date ("23
 * Nov at 19:18"), with the year when it is not this year.
 */
export function dayAndTime(iso: string, now: Date): string {
  const date = new Date(iso);
  const day = dayNumber(date);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const dayWords =
    day === dayNumber(now)
      ? "Today"
      : day === dayNumber(yesterday)
        ? "Yesterday"
        : date.getFullYear() === now.getFullYear()
          ? formatFor("short-day", { day: "numeric", month: "short" }).format(date)
          : formatFor("short-day-year", {
              day: "numeric",
              month: "short",
              year: "numeric",
            }).format(date);
  return `${dayWords} at ${formatTime(iso)}`;
}

/**
 * The day of something, short, for a list: the time ("14:05") today,
 * "yesterday", the weekday in the last week, else the day ("23 Nov"), with
 * the year when it is not this year.
 */
export function shortDay(iso: string, now: Date): string {
  const date = new Date(iso);
  const day = dayNumber(date);
  const daysAgo = (days: number) =>
    dayNumber(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  if (day === daysAgo(1)) {
    return "yesterday";
  }
  return day < daysAgo(0) && day > daysAgo(7)
    ? formatFor("weekday", { weekday: "long" }).format(date)
    : shortWhen(iso, now);
}

/**
 * When something happened, short, for a line that says so: the time
 * ("14:05") on the day of `now`, "yesterday at 14:05" the day before,
 * else the day ("23 Nov"), with the year when it is not this year.
 */
export function shortWhen(iso: string, now: Date): string {
  const date = new Date(iso);
  const day = dayNumber(date);
  if (day === dayNumber(now)) {
    return formatTime(iso);
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === dayNumber(yesterday)) {
    return `yesterday at ${formatTime(iso)}`;
  }
  return date.getFullYear() === now.getFullYear()
    ? formatFor("short-day", { day: "numeric", month: "short" }).format(date)
    : formatFor("short-day-year", { day: "numeric", month: "short", year: "numeric" }).format(date);
}
