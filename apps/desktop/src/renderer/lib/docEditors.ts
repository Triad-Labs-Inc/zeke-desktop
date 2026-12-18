import type { DocKind } from "@zeke/shared";
import { useState } from "react";

/**
 * Which editor opens a document, by its kind: wherever it is opened from
 * (a Space's home, the Docs sidebar, the title bar's Recents, ⌘T, search,
 * the Inbox) it opens through the one place that shows the open doc
 * (`main-area.tsx`), which asks this.
 *
 * - `doc`: the prose editor (`doc-page.tsx`).
 * - `sheets`: the Sheets grid over the workbook (`sheet-page.tsx`).
 * - `waiting`: the kind is not known yet (the list has not loaded and
 *   this window did not create it): nothing opens until it is, so a
 *   workbook is never opened by the prose editor.
 * - `none`: a kind this build has no editor for (decks). The server lists
 *   only the kinds this build asks for (`desktopDocKinds.ts`), so only a
 *   copy kept from elsewhere could name one; it is never opened as prose.
 *   Decks get their editor here once this build opens them.
 */
export type DocEditor = "doc" | "sheets" | "waiting" | "none";

export function docEditorOf(
  kind: DocKind | undefined,
  /** Whether the docs list has loaded, from the server or this computer's cache. */
  listKnown: boolean,
): DocEditor {
  if (kind === undefined) {
    // A doc the loaded list does not hold (deleted, access ended): the prose
    // page says so, and offers any rescue of unsent edits.
    return listKnown ? "doc" : "waiting";
  }
  return kind === "sheets" ? "sheets" : kind === "doc" ? "doc" : "none";
}

/**
 * {@link docEditorOf} for the doc open now, keeping the kind it opened
 * with: a doc that leaves the list while open (deleted, access ended) stays
 * in its own editor, which says so and offers any rescue.
 */
export function useOpenDocEditor(
  docId: string | null,
  kind: DocKind | undefined,
  listKnown: boolean,
): DocEditor {
  const [kept, setKept] = useState<{ readonly docId: string; readonly kind: DocKind } | null>(null);
  if (docId !== null && kind !== undefined && (kept?.docId !== docId || kept.kind !== kind)) {
    setKept({ docId, kind });
  }
  return docEditorOf(kind ?? (kept?.docId === docId ? kept.kind : undefined), listKnown);
}
