/**
 * The IPC that has a window save its open Studio editors before it closes,
 * apart from `studioIpc.ts`: main asks and the window answers, and an
 * editor's edits are only in the window until it saves them.
 */
export const StudioSavesIpcChannel = {
  /** Main to window: save, then answer with the same id. */
  saveStudioEdits: "studio:save-edits",
  /** Window to main: every open editor saved, or failed to. */
  studioEditsSaved: "studio:edits-saved",
} as const;

export interface StudioSavesZekeApi {
  /** Has main wait for `save` before a window closes or the app quits; returns a function that stops it. */
  onSaveStudioEdits(save: () => Promise<unknown>): () => void;
}
