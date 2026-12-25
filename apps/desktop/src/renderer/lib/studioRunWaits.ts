import type { StudioRun } from "@zeke/shared";
import { isStudioLimitWait, studioRunWaitText } from "./studioRunWaitWords.ts";
import { useStudioStore } from "./studioStore.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

/**
 * What a queued run waits for, in plain words; `null` for one that is not
 * waiting. For a store selector: words, unlike the run, stay the same while
 * the run's plan changes, so they cause no redraw.
 */
export const studioRunWaitWords = (
  state: Pick<StudioStoreState, "runWaits">,
  run: StudioRun | undefined,
): string | null => {
  const wait = run?.status === "queued" ? state.runWaits[run.runId] : undefined;
  return wait === undefined ? null : studioRunWaitText(wait);
};

/** Whether a run waits for its AI account's usage limit. */
export const isStudioRunLimited = (
  state: Pick<StudioStoreState, "runWaits">,
  run: StudioRun,
): boolean => run.status === "queued" && isStudioLimitWait(state.runWaits[run.runId]);

export const useStudioRunWaitWords = (run: StudioRun | undefined): string | null =>
  useStudioStore((s) => studioRunWaitWords(s, run));
