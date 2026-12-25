import type { StudioActivityItem } from "@zeke/shared";

/**
 * Splits one Studio turn into the order it happened: prose, then a burst of
 * steps, then more prose, and so on. Each step carries the length of the
 * assistant text when it first appeared (`contentOffset`), so a step sits after
 * the prose written before it. Steps saved before offsets existed have none;
 * a turn made only of those keeps every step in one burst above the prose.
 *
 * A step that started another thread is not shown as a step: a single
 * `threads` segment stands where the first one was, for the card of them all.
 */

export interface StudioActivityBurst {
  /** Stable within a turn: the id of the burst's first step. */
  readonly key: string;
  readonly items: ReadonlyArray<StudioActivityItem>;
}

export type StudioTurnSegment =
  | { readonly kind: "prose"; readonly key: string; readonly text: string }
  | { readonly kind: "burst"; readonly key: string; readonly burst: StudioActivityBurst }
  | { readonly kind: "threads"; readonly key: "threads" };

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Clamps `offset` into `content` and steps back off the middle of a surrogate pair. */
export const clampContentOffset = (content: string, offset: number | undefined): number => {
  if (offset === undefined || !Number.isFinite(offset)) {
    return 0;
  }
  const clamped = Math.min(Math.max(Math.floor(offset), 0), content.length);
  if (
    clamped > 0 &&
    clamped < content.length &&
    isHighSurrogate(content.charCodeAt(clamped - 1)) &&
    isLowSurrogate(content.charCodeAt(clamped))
  ) {
    return clamped - 1;
  }
  return clamped;
};

const hasWords = (text: string) => text.trim().length > 0;
/** Strips blank line breaks right at a burst seam while keeping horizontal indentation intact. */
const trimBeforeBurst = (text: string) => text.replace(/(?:\r?\n[ \t]*)+$/, "");
const trimAfterBurst = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, "");

/** The steps in the order of their places: what was done with other threads can be told late. */
const inOrder = (
  activities: ReadonlyArray<StudioActivityItem>,
): ReadonlyArray<StudioActivityItem> => {
  const ordered: Array<StudioActivityItem> = [];
  for (const item of activities) {
    const { contentOffset, otherThreads } = item;
    const next =
      contentOffset === undefined || otherThreads === undefined
        ? -1
        : ordered.findIndex((other) => (other.contentOffset ?? 0) > contentOffset);
    ordered.splice(next === -1 ? ordered.length : next, 0, item);
  }
  return ordered;
};

export const splitStudioTurn = (
  content: string,
  told: ReadonlyArray<StudioActivityItem>,
): ReadonlyArray<StudioTurnSegment> => {
  const activities = inOrder(told);
  if (activities.length === 0) {
    return hasWords(content) ? [{ kind: "prose", key: "prose-0", text: content }] : [];
  }

  // Offsets never go backwards: a step without one (or with a smaller one)
  // stays with the steps before it.
  const groups: Array<{ offset: number; items: Array<StudioActivityItem> | "threads" }> = [];
  let cursor = 0;
  for (const item of activities) {
    const offset = Math.max(cursor, clampContentOffset(content, item.contentOffset ?? cursor));
    const last = groups.at(-1);
    if (item.startedThread !== undefined) {
      if (groups.every(({ items }) => items !== "threads")) {
        groups.push({ offset, items: "threads" });
        cursor = offset;
      }
      continue;
    }
    if (
      last !== undefined &&
      last.items !== "threads" &&
      !hasWords(content.slice(last.offset, offset))
    ) {
      last.items.push(item);
    } else {
      groups.push({ offset, items: [item] });
    }
    cursor = offset;
  }

  const segments: Array<StudioTurnSegment> = [];
  let proseStart = 0;
  for (const group of groups) {
    const rawBefore = content.slice(proseStart, group.offset);
    const before = trimBeforeBurst(proseStart > 0 ? trimAfterBurst(rawBefore) : rawBefore);
    if (hasWords(before)) {
      segments.push({ kind: "prose", key: `prose-${proseStart}`, text: before });
    }
    if (group.items === "threads") {
      segments.push({ kind: "threads", key: "threads" });
    } else {
      const key = `burst-${group.items[0]?.id ?? group.offset}`;
      segments.push({ kind: "burst", key, burst: { key, items: group.items } });
    }
    proseStart = group.offset;
  }
  const rest = trimAfterBurst(content.slice(proseStart));
  if (hasWords(rest)) {
    segments.push({ kind: "prose", key: `prose-${proseStart}`, text: rest });
  }
  return segments;
};

/** "0:06", "0:38", then "1m 48s" once past a minute. */
export const formatStudioElapsed = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `0:${String(totalSeconds).padStart(2, "0")}`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${seconds}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** "<1s", "24s", "1m 48s", "2m". */
export const formatStudioDuration = (ms: number): string => {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 1) {
    return "<1s";
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return minutes % 60 > 0 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
};

/** "under a minute", "14 min", "1 h 5 min": a length of time told without its seconds. */
export const studioMinuteWords = (ms: number): string => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest === 0 ? "" : ` ${rest} min`}`;
};

const parseMs = (iso: string | null | undefined): number | null => {
  if (iso === undefined || iso === null) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** How long one step took, or `null` while it runs or when times are missing. */
export const studioStepDurationMs = (item: StudioActivityItem): number | null => {
  const start = parseMs(item.startedAt);
  const end = parseMs(item.finishedAt);
  return start !== null && end !== null && end >= start ? end - start : null;
};

/** Earliest step start in a burst, or `null` when none parse. */
export const studioBurstStartMs = (items: ReadonlyArray<StudioActivityItem>): number | null => {
  let start: number | null = null;
  for (const item of items) {
    const ms = parseMs(item.startedAt);
    if (ms !== null && (start === null || ms < start)) {
      start = ms;
    }
  }
  return start;
};

/** Latest step finish in a burst, or `null` when no step has finished. */
export const studioBurstEndMs = (items: ReadonlyArray<StudioActivityItem>): number | null => {
  let end: number | null = null;
  for (const item of items) {
    const ms = parseMs(item.finishedAt);
    if (ms !== null && (end === null || ms > end)) {
      end = ms;
    }
  }
  return end;
};

export const studioTimeMs = parseMs;
