import type { ToolListUse } from "./connectionPorts.ts";

/** How long a list of what an app offers serves. */

/** One without notices of its own would otherwise never be seen to have changed. */
const listLastsMillis = 5 * 60_000;
/**
 * Saving tools that are new has every call under way checked again. An app that can't tell of a
 * change, and whose list is never twice the same, would then get no call through. So each call may
 * go this long by what the app was asked for since that call began, and by nothing from before.
 */
const ownListLastsMillis = 5_000;

let moments = 0;
/** What comes first has the lower one, also within one millisecond or when the clock is set back. */
export const nextMoment = (): number => {
  moments += 1;
  return moments;
};

/** One from the future was noted before the clock was set back, so nobody knows how old it is. */
export const isYounger = (at: number, now: number, millis: number) =>
  at <= now && now - at < millis;

export interface KeptTools<Tool> {
  readonly tools: ReadonlyArray<Tool>;
  /** The moment before the app was asked. */
  readonly askedAt: number;
  /** When it answered, by the clock. */
  readonly at: number;
  /** Whether the app told of no change since. `undefined` when it can't tell. */
  readonly isStillSo: () => boolean | undefined;
}

export const isGoodFor = (use: ToolListUse, list: KeptTools<unknown>, now: number) =>
  isYounger(list.at, now, listLastsMillis) &&
  (use === "show" ||
    (list.isStillSo() ??
      (list.askedAt > use.since && isYounger(list.at, now, ownListLastsMillis))));

/**
 * What the app just answered. Not for a call when the app was asked before it began, as for
 * somebody else, or has told of a change meanwhile.
 */
export const toolsFor = <Tool>(
  use: ToolListUse,
  list: KeptTools<Tool>,
  now: number,
): ReadonlyArray<Tool> | null => (use === "show" || isGoodFor(use, list, now) ? list.tools : null);
