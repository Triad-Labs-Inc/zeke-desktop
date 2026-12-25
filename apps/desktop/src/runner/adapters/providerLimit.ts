import type { RunProviderLimit } from "@zeke/shared";
import { httpStatusSource, needsPersonForProvider } from "../../studio/providerErrors.ts";
import { isRecord } from "./adapterUtils.ts";

/**
 * Tells an account's usage or rate limit, which ends by itself, from an
 * overload (another try may work) and from what only the person can put right
 * (sign in, add credit, raise a spend limit). Each adapter reads what its agent
 * says in fields first; the words here are for what no field says.
 */

/** Said with real limits too, so it decides only when no time is given. */
const billingPattern = /billing|purchase credits|add credits/i;
const overloadedPattern = new RegExp(
  `overloaded|high demand|capacity[ _]exhausted|no capacity|not your usage limit|temporarily limiting|service.?unavailable|${httpStatusSource("500|502|503|504|529")}`,
  "i",
);
/** Limits of one request or of this computer, which the same request meets again. */
const ownLimitPattern =
  /context[ _-]?(?:window|length|limit)|\b(?:disk|storage|file|upload|attachment|image|payload)s?[ _-]?(?:quota|size|length|count|limit)|\b(?:file|upload|attachment|image)s?\b.{0,30}\b(?:exceed|limit)|\b(?:size|length|token|turn|output|input|depth|time) limit|too (?:large|long|big|many (?:tokens|files|images))|max(?:imum)?[ _](?:\w+[ _]){0,2}tokens/i;
/** What an account has a limit of. "Limit reached" alone may be about anything. */
const limitKinds = String.raw`(?:usage|rate|session|requests?|quota|hourly|daily|weekly|monthly|hour|plan|free|opus|sonnet|haiku|fable)`;
const limitPattern = new RegExp(
  `rate.?limit|too many requests|usage.?limit|quota.{0,30}(?:exceeded|exhausted|reset)|exceeded.{0,30}quota|exhausted your (?:capacity|quota)|(?:resource|quota)(?: has been)?[ _]?exhausted|\\b${limitKinds} limit(?: has been)? reached|(?:hit|reached) your (?:[\\w-]+ ){0,3}${limitKinds} limit|${httpStatusSource("429")}`,
  "i",
);

export const isOverloadText = (text: string): boolean => overloadedPattern.test(text);

const secondMillis = 1_000;
const unitMillis = (unit: string): number => {
  const name = unit.toLowerCase();
  if (name === "ms" || name.startsWith("milli")) return 1;
  if (name.startsWith("d")) return 86_400 * secondMillis;
  if (name.startsWith("h")) return 3_600 * secondMillis;
  return name.startsWith("m") ? 60 * secondMillis : secondMillis;
};

const unitSource =
  "(?:milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])";
const durationSource = String.raw`\d+(?:\.\d+)?\s*${unitSource}(?:[\s,]*(?:and\s+)?\d+(?:\.\d+)?\s*${unitSource})*`;
const durationPattern = new RegExp(
  String.raw`(?:retry_?delay|reset_?delay|retry[- ]after|resets? (?:after|in)|(?:re)?try(?: again)? in|requested)["':=\s~]{0,6}(${durationSource})`,
  "i",
);
const retryAfterSecondsPattern = /retry[- ]after["':=\s]{1,6}(\d+(?:\.\d+)?)/i;
const instantPattern =
  /(?:reset|resume|retry|try again)[^\d\n]{0,24}(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))/i;
const epochPattern =
  /(?:resets?_?(?:at|time)|limit reached\|)["':=\s|]{0,4}(\d{10})(\d{3})?(?!\d)/i;
const clockPattern =
  /(?:resets?|try again)\s+(?:at\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/i;

const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** A time this little ago has just passed; it does not mean the same time tomorrow. */
const justPassedMillis = 15 * 60 * secondMillis;

const readDuration = (text: string): number => {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(
    /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi,
  )) {
    total += Number(amount) * unitMillis(unit ?? "s");
  }
  return total;
};

/**
 * What names a time zone right after a time: anything in brackets, as in Claude Code's
 * "resets 5pm (America/New_York)", or capitals, as in "5:00 PM UTC".
 */
const zonePattern =
  /^\s*(?:\(([^)\n]{1,40})\)|((?:UTC|GMT)?[+-]\d{1,2}(?::?\d\d)?\b|[A-Z][A-Za-z]+(?:\/[\w+-]+)+|[A-Z]{2,5}\b))/;

/** The zone `Intl` knows by that name. Short ones ("PST", "IST") mean several, so they are not read. */
const zoneNamed = (name: string): string | null => {
  const [, sign, hours, minutes = "00"] =
    /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d\d))?$/i.exec(name) ?? [];
  const zone = /^(?:UTC|GMT|Z)$/i.test(name)
    ? "UTC"
    : sign !== undefined && hours !== undefined
      ? `${sign}${hours.padStart(2, "0")}:${minutes}`
      : name;
  if (zone !== "UTC" && sign === undefined && !name.includes("/")) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};

/** How far the clocks of a zone, or of this computer, are ahead of UTC at a moment. */
const clockAheadOf = (at: number, zone: string | undefined): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(zone === undefined ? {} : { timeZone: zone }),
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const shown = Date.UTC(
    read("year"),
    read("month") - 1,
    read("day"),
    read("hour"),
    read("minute"),
    read("second"),
  );
  return shown - Math.floor(at / secondMillis) * secondMillis;
};

/** A time of day: in the zone it names, or else in this computer's own, as these agents write it. */
const readClock = (match: RegExpExecArray, now: number): number | null => {
  const [found, weekday, month, day, year, hourText, minuteText, half] = match;
  const hour = (Number(hourText) % 12) + (half?.toLowerCase() === "p" ? 12 : 0);
  if (Number(hourText) > 12 || Number(minuteText ?? 0) > 59) return null;
  const named = zonePattern.exec(match.input.slice(match.index + found.length));
  const zone = named === null ? undefined : zoneNamed((named[1] ?? named[2] ?? "").trim());
  if (zone === null) return null;
  // What the clocks there show, counted as if that were UTC.
  const shownNow = now + clockAheadOf(now, zone);
  const at = new Date(shownNow);
  if (month !== undefined) {
    at.setUTCFullYear(
      year === undefined ? at.getUTCFullYear() : Number(year),
      months.indexOf(month.toLowerCase()),
      Number(day),
    );
  }
  at.setUTCHours(hour, Number(minuteText ?? 0), 0, 0);
  const isPassed = at.getTime() < shownNow - justPassedMillis;
  if (month !== undefined) {
    if (isPassed && year === undefined) at.setUTCFullYear(at.getUTCFullYear() + 1);
  } else if (weekday !== undefined) {
    const days = (weekdays.indexOf(weekday.toLowerCase()) - at.getUTCDay() + 7) % 7;
    at.setUTCDate(at.getUTCDate() + (days === 0 && isPassed ? 7 : days));
  } else if (isPassed) {
    at.setUTCDate(at.getUTCDate() + 1);
  }
  // The clocks may change in between, so it goes by how far ahead they are then.
  const shown = at.getTime();
  const near = shown - clockAheadOf(shown - clockAheadOf(now, zone), zone);
  return shown - clockAheadOf(near, zone);
};

/** When a limit ends, from words, in epoch milliseconds; `null` when they do not say. */
export const readResetTime = (text: string, now = Date.now()): number | null => {
  const instant = instantPattern.exec(text)?.[1];
  if (instant !== undefined) {
    const at = Date.parse(instant);
    if (!Number.isNaN(at)) return at;
  }
  const epoch = epochPattern.exec(text)?.[1];
  if (epoch !== undefined) return Number(epoch) * secondMillis;
  const duration = durationPattern.exec(text)?.[1];
  if (duration !== undefined) return now + readDuration(duration);
  const seconds = retryAfterSecondsPattern.exec(text)?.[1];
  if (seconds !== undefined) return now + Number(seconds) * secondMillis;
  const clock = clockPattern.exec(text);
  return clock === null ? null : readClock(clock, now);
};

/**
 * `resetsAt` in epoch milliseconds, as the runner tells it; a senseless one is
 * left out. `model` names the only model or family the limit is about.
 */
export const providerLimit = (
  resetsAt: number | null,
  model: string | null = null,
): RunProviderLimit => {
  const at = resetsAt === null ? null : new Date(resetsAt);
  return {
    resetsAt: at === null || Number.isNaN(at.getTime()) ? null : at.toISOString(),
    ...(model === null || model === "" ? {} : { model: model.slice(0, 200) }),
  };
};

/** The limit an error text tells of, or `null` when it is something else. */
export const limitFromText = (text: string, now = Date.now()): RunProviderLimit | null => {
  if (
    !limitPattern.test(text) ||
    ownLimitPattern.test(text) ||
    needsPersonForProvider(text) ||
    isOverloadText(text)
  ) {
    return null;
  }
  const resetsAt = readResetTime(text, now);
  return resetsAt === null && billingPattern.test(text) ? null : providerLimit(resetsAt);
};

/** What a `retry-after` or `retry-after-ms` response header asks for, in epoch milliseconds. */
export const readRetryAfterHeaders = (headers: unknown, now = Date.now()): number | null => {
  if (!isRecord(headers)) return null;
  const read = (name: string): string => {
    const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  };
  const millis = Number.parseFloat(read("retry-after-ms"));
  if (Number.isFinite(millis)) return now + millis;
  const after = read("retry-after");
  if (after === "") return null;
  const seconds = Number(after);
  const at = Number.isFinite(seconds) ? now + seconds * secondMillis : Date.parse(after);
  return Number.isNaN(at) ? null : at;
};

/** A field that holds seconds since 1970. */
export const epochSecondsOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value * secondMillis : null;
