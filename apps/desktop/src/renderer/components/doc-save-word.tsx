import type { DocSessionState } from "../../docsIpc.ts";
import { isEnded } from "../lib/docCapabilities.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";

/**
 * The quiet word about saving, whatever the document's kind: offline,
 * edits on their way, edits the room will not take, and, where the page
 * asks for it (`saved`), "Saved" once the room holds every edit. Nothing
 * at all otherwise.
 */
export function syncWordOf(
  state: DocSessionState | null,
  options: { readonly saved?: boolean; readonly offline?: boolean } = {},
): string | null {
  if (state === null || isEnded(state)) {
    return null;
  }
  if (state.unsentConflict !== null) {
    return "Sync paused";
  }
  if (state.status === "offline" && options.offline !== false) {
    return "Offline";
  }
  if (state.unsentCount > 0 && state.sizeLimit === "reached") {
    return "Not saved";
  }
  if (state.status !== "live") {
    return null;
  }
  if (state.unsentCount > 0) {
    return "Saving…";
  }
  return options.saved === true && state.synced ? "Saved" : null;
}

export function SyncWord({
  store,
  saved = false,
  offline = true,
}: {
  store: DocSessionStore;
  /** Whether to say "Saved" once every edit is stored (the sheet's header, D23). */
  saved?: boolean;
  /** Whether to say "Offline": not where the page's status line says it (the sheet's, C19). */
  offline?: boolean;
}) {
  const word = useDocSessionValue(store, (snapshot) =>
    syncWordOf(snapshot.state, { saved, offline }),
  );
  return (
    <p
      role="status"
      className="shrink-0 text-[13px]/5 whitespace-nowrap text-muted-foreground empty:hidden"
    >
      {word}
    </p>
  );
}
