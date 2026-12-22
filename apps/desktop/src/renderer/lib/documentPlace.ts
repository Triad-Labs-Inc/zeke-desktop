import { parseA1Range } from "@zeke/shared/studioSheets";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { SheetRevealTarget } from "../components/studio/studio-sheets-comments.tsx";

/**
 * Where a deck or sheet opens when it is opened from a whiteboard's card:
 * at the slide or cells the card shows. The board notes it as it opens the
 * document; the document's page takes it once.
 */

type Place = Extract<WhiteboardCardTarget, { kind: "slides" | "sheets" }>;

// At most one waits, and only for the document it names.
let pending: Place | null = null;

export const rememberDocumentPlace = (target: WhiteboardCardTarget): void => {
  pending = target.kind === "slides" || target.kind === "sheets" ? target : null;
};

const takePlace = (docId: string): Place | null => {
  const place = pending;
  pending = null;
  return place?.docId === docId ? place : null;
};

export const takeSlidePlace = (docId: string): string | undefined => {
  const place = takePlace(docId);
  return place?.kind === "slides" ? place.slideId : undefined;
};

export const takeSheetPlace = (docId: string): SheetRevealTarget | null => {
  const place = takePlace(docId);
  if (place?.kind !== "sheets" || place.sheetId === undefined) return null;
  const cells = parseA1Range(place.range ?? "A1");
  if (cells === null) return null;
  const { startRow, startCol, endRow, endCol } = cells;
  // The comments count theirs from 1.
  return { sheetId: place.sheetId, startRow, startCol, endRow, endCol, request: -1 };
};
