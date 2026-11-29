import type { ReleaseNotesViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type ReleaseNotesController = MainProcessView<ReleaseNotesViewEncoded>;

const getReleaseNotes = () => window.zeke.getReleaseNotes();
const onReleaseNotesChanged = (listener: (view: ReleaseNotesViewEncoded) => void) =>
  window.zeke.onReleaseNotesChanged(listener);

/** The release notes and "Updated to", from the main process (see `useMainProcessView`). */
export function useReleaseNotes(): ReleaseNotesController {
  return useMainProcessView("release notes", getReleaseNotes, onReleaseNotesChanged);
}
