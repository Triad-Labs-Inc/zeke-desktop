import type { StudioRunWait } from "../../studioIpc.ts";

/** What a queued run waits for, in plain words. */
export const studioRunWaitText: Readonly<Record<StudioRunWait, string>> = {
  slot: "Waiting for a free slot",
  folder: "Waiting for another thread in this folder",
};
