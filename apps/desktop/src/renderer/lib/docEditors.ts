import type { DocKind } from "@zeke/shared";
import { useState } from "react";
import type { DocsController } from "./useDocs.ts";

/**
 * Which editor opens a document, by its kind: wherever it is opened from
 * (a Space's home, the Docs sidebar, the title bar's Recents, ⌘T, search,
 * the Inbox) it opens through the one place that shows the open doc
 * (`main-area.tsx`), which asks this.
 *
 * - `doc`: the prose editor (`doc-page.tsx`).
 * - `sheets`: the Sheets grid over the workbook (`sheet-page.tsx`).
 * - `slides`: the Slides editor over the deck (`deck-page.tsx`).
 * - `waiting`: the kind is not known yet (the list has not come from the
 *   server and this window did not create the doc): nothing opens until
 *   it is, so a workbook is never opened by the prose editor.
 * - `none`: a kind this build has no editor for. The server lists only
 *   the kinds this build asks for (`desktopDocKinds.ts`), so only a copy
 *   kept from elsewhere could name one; it is never opened as prose.
 */
export type DocEditor = "doc" | "sheets" | "slides" | "waiting" | "none";

/**
 * How far the docs list can be trusted to hold a doc:
 *
 * - `none`: nothing loaded yet.
 * - `cached`: this computer's copy, while the server has not answered: a
 *   doc made elsewhere since may be missing from it.
 * - `current`: the server's answer, or the cached copy once the server
 *   could not be reached (all there will be).
 */
export type DocListStanding = "none" | "cached" | "current";

export function docListStandingOf(workspace: DocsController["workspace"]): DocListStanding {
  if (workspace === undefined) {
    return "none";
  }
  // A cached copy is all there will be once the server could not be reached.
  if (workspace.fromCache) {
    return workspace.error !== null ? "current" : "cached";
  }
  return workspace.status === "loaded" ? "current" : "none";
}

export function docEditorOf(kind: DocKind | undefined, list: DocListStanding): DocEditor {
  if (kind === undefined) {
    // A doc the server's list does not hold (deleted, access ended): the
    // prose page says so, and offers any rescue of unsent edits.
    return list === "current" ? "doc" : "waiting";
  }
  switch (kind) {
    case "doc":
      return "doc";
    case "sheets":
      return "sheets";
    case "slides":
      return "slides";
    case "whiteboard":
      return "none";
  }
  // A new kind fails to compile here until it has an editor, or says it has none.
  return kind satisfies never;
}

/**
 * {@link docEditorOf} for the doc open now, keeping the kind it opened
 * with: a doc that leaves the list while open (deleted, access ended) stays
 * in its own editor, which says so and offers any rescue.
 */
export function useOpenDocEditor(
  docId: string | null,
  kind: DocKind | undefined,
  list: DocListStanding,
): DocEditor {
  const [kept, setKept] = useState<{ readonly docId: string; readonly kind: DocKind } | null>(null);
  if (docId !== null && kind !== undefined && (kept?.docId !== docId || kept.kind !== kind)) {
    setKept({ docId, kind });
  }
  return docEditorOf(kind ?? (kept?.docId === docId ? kept.kind : undefined), list);
}
