import type { MessageViewEncoded } from "@zeke/shared";

/**
 * How the message list lays out its messages: which ones start a group,
 * where a day separator goes, and how days, times and initials read. Pure
 * functions, so they are tested with a fixed clock and time zone.
 *
 * Days and times use this computer's time zone and, unless a test passes
 * one, its locale.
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
 * before, or when either has no author: two deleted accounts may be two
 * different people.
 */
export function layoutMessages(
  messages: ReadonlyArray<MessageViewEncoded>,
  now: Date = new Date(),
  locale?: string,
): MessageLayout[] {
  const layout: MessageLayout[] = [];
  let previous: { message: MessageViewEncoded; time: number; day: number } | undefined;
  for (const message of messages) {
    const sentAt = new Date(message.sentAt);
    const time = sentAt.getTime();
    const day = dayNumber(sentAt);
    const newDay = previous === undefined || day !== previous.day;
    const startsGroup =
      newDay ||
      previous === undefined ||
      message.author === null ||
      previous.message.author === null ||
      message.author.userId !== previous.message.author.userId ||
      time - previous.time > groupWindowMs;
    layout.push({
      message,
      startsGroup,
      dayLabel: newDay ? dayLabel(sentAt, now, locale) : null,
    });
    previous = { message, time, day };
  }
  return layout;
}

// Making an `Intl.DateTimeFormat` is slow next to using one, and a long
// list formats thousands of times, so each format is made once per locale.
const formats = new Map<string, Intl.DateTimeFormat>();

function formatFor(
  name: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${name} ${locale ?? ""}`;
  let format = formats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, options);
    formats.set(key, format);
  }
  return format;
}

/**
 * The separator for the day of `date`: "Today", "Yesterday", else the
 * weekday and date as the locale writes them ("Monday, 23 November"), with
 * the year when it is not this year.
 */
export function dayLabel(date: Date, now: Date, locale?: string): string {
  const day = dayNumber(date);
  if (day === dayNumber(now)) {
    return "Today";
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === dayNumber(yesterday)) {
    return "Yesterday";
  }
  return date.getFullYear() === now.getFullYear()
    ? formatFor("day", locale, { weekday: "long", day: "numeric", month: "long" }).format(date)
    : formatFor("day-year", locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(date);
}

/** The time of an ISO 8601 instant, in hours and minutes as the locale writes them. */
export function formatTime(iso: string, locale?: string): string {
  return formatFor("time", locale, { hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/**
 * Up to two letters for an avatar: the first letters of the first and last
 * words of `name` ("Ada Lovelace" is "AL"), or "?" for an empty name.
 * Letters outside the basic plane, such as an emoji, stay whole.
 */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const first = words[0];
  if (first === undefined) {
    return "?";
  }
  const last = words.length > 1 ? words.at(-1) : undefined;
  const letters = [first, last].map((word) => (word === undefined ? "" : Array.from(word)[0]));
  return letters.join("").toUpperCase();
}
