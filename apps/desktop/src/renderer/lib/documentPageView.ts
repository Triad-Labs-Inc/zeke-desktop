import type { DocSessionState } from "../../docsIpc.ts";

/**
 * How the page of a deck or a whiteboard stands (board C22), as a
 * workbook's does (`sheetPageViewOf`):
 *
 * - `loading`: nothing to show yet: main has not answered, or this
 *   computer has no copy and the room's has not arrived. A copy cached
 *   here opens without it.
 * - `failed`: it could not open, or the connection failed with no copy
 *   here: Try again, and a way back to the Space.
 * - `ready`: the editor. A document that was ready once never goes back to
 *   loading or failed (`everReady`). A synced one with nothing in it is
 *   ready too (never one only connected: its content may be on its way).
 */
export type DocumentPageView = "loading" | "failed" | "ready";

export function documentPageViewOf(input: {
  /** Why opening failed, or `null`. */
  readonly error: string | null;
  readonly state: DocSessionState | null;
  /** Whether the window's copy holds anything to show now. */
  readonly hasContent: boolean;
  /** Whether this page was `ready` before. */
  readonly everReady: boolean;
}): DocumentPageView {
  if (input.everReady) {
    return "ready";
  }
  if (input.error !== null) {
    return "failed";
  }
  if (input.hasContent) {
    return "ready";
  }
  const state = input.state;
  if (state === null || state.status === "connecting") {
    return "loading";
  }
  // Synced, or ended: whatever the copy holds is all there is to show.
  if (state.synced || (state.status !== "offline" && state.status !== "live")) {
    return "ready";
  }
  // Connected but the room's copy not here yet: an empty copy is not an empty document.
  return state.status === "offline" ? "failed" : "loading";
}
