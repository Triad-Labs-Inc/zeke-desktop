import type { StudioRun } from "@zeke/shared";
import type { StudioRunWait } from "../../studioIpc.ts";
import { useStudioStore } from "./studioStore.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

const words: Readonly<Record<StudioRunWait, string>> = {
  slot: "Waiting for a free slot",
  folder: "Waiting for another thread in this folder",
};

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
  return wait === undefined ? null : words[wait];
};

export const useStudioRunWaitWords = (run: StudioRun | undefined): string | null =>
  useStudioStore((s) => studioRunWaitWords(s, run));
