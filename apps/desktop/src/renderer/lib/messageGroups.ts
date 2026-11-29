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
}

/** A number for the local day of `date`, the same for every instant of that day. */
const dayNumber = (date: Date) =>
  date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();

/**
 * The layout of `messages`, oldest first, in one pass. A message starts a
 * group when it is the first of its day, when its author differs from the
 * one before, when more than {@link groupWindowMs} passed since the one
 * before, when either has no author (two deleted accounts may be two
 * different people), or when either is a history line ("Ada added
 * Linus…"), which the list draws apart from the messages around it.
 *
 * `shownAboveSentAt` is when the message drawn just above this list was
 * sent, for a list that continues under one: a thread's replies under the
 * message they answer. The first message then gets a day only when its
 * day differs from that one's, so the same day is not written twice. It
 * still starts a group.
 */
export function layoutMessages(
  messages: ReadonlyArray<MessageViewEncoded>,
  now: Date = new Date(),
  shownAboveSentAt?: string,
): MessageLayout[] {
  const layout: MessageLayout[] = [];
  const dayShownAbove =
    shownAboveSentAt === undefined ? undefined : dayNumber(new Date(shownAboveSentAt));
  let previous: { message: MessageViewEncoded; time: number; day: number } | undefined;
  for (const message of messages) {
    const sentAt = new Date(message.sentAt);
    const time = sentAt.getTime();
    const day = dayNumber(sentAt);
    const newDay = day !== (previous === undefined ? dayShownAbove : previous.day);
    const startsGroup =
      newDay ||
      previous === undefined ||
      message.event !== null ||
      previous.message.event !== null ||
      message.author === null ||
      previous.message.author === null ||
      message.author.userId !== previous.message.author.userId ||
      time - previous.time > groupWindowMs;
    layout.push({
      message,
      startsGroup,
      dayLabel: newDay ? dayLabel(sentAt, now) : null,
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
