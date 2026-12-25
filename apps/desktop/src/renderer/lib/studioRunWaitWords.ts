import type { StudioRunWait } from "../../studioIpc.ts";
import { formatUntil } from "./days.ts";
import { studioProviderLabels } from "./studioModels.ts";

/**
 * What a queued run waits for, in plain words: "Waiting for Claude until 3:40 PM".
 * The time only when the provider gave one that is still to come.
 */
export const studioRunWaitText = (wait: StudioRunWait, nowMs = Date.now()): string => {
  if (wait === "slot") return "Waiting for a free slot";
  if (wait === "folder") return "Waiting for another thread in this folder";
  const { provider, until } = wait;
  const words = `Waiting for ${provider === "claude-code" ? "Claude" : studioProviderLabels[provider]}`;
  return until !== null && Date.parse(until) > nowMs
    ? `${words} until ${formatUntil(until, nowMs)}`
    : words;
};

/** Whether it waits for its AI account's usage limit, which the person can try to end. */
export const isStudioLimitWait = (wait: StudioRunWait | null | undefined): boolean =>
  typeof wait === "object" && wait !== null;

/** The same words and button: each change to who waits brings new objects for all that do. */
export const sameStudioRunWait = (
  one: StudioRunWait | null | undefined,
  other: StudioRunWait | null | undefined,
): boolean =>
  one === other ||
  (typeof one === "object" &&
    typeof other === "object" &&
    one !== null &&
    other !== null &&
    one.provider === other.provider &&
    one.until === other.until);
