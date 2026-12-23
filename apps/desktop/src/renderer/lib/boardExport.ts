import type { BoardEditorHandle, BoardPart } from "@zeke/board-editor";
import type { DeckPicturesRequest, DeckZekeApi } from "../../deckIpc.ts";
import {
  boardNotExported,
  boardPictureMaxBytes,
  type BoardPictureSaved,
  type WhiteboardZekeApi,
} from "../../whiteboardIpc.ts";
import type { BoardCards } from "@zeke/board-editor/cardContents";

/**
 * A whiteboard's export: its cards are asked for once more, so what is
 * drawn is what the person may see at this moment, then the canvas draws
 * it and main saves it.
 */

export type BoardExportFormat = "png" | "pdf";

export type BoardExportOutcome =
  | BoardPictureSaved
  /** Some cards could not be loaded, or only in part: the picture would say so on them. */
  | { readonly status: "missing"; readonly count: number };

/** How often a board is drawn again because access to one of its cards ended meanwhile. */
const mostDrawings = 3;

const boardUnitsPerInch = 96;
const longestPageInches = 100;
const shortestPageInches = 0.5;

/** A PDF page of the board's shape, at its own size unless that is absurdly large. */
export const pageOf = ({ width, height, scale }: BoardPart) => {
  const [across, down] = [width / scale / boardUnitsPerInch, height / scale / boardUnitsPerInch];
  const fit = Math.min(1, longestPageInches / Math.max(across, down));
  const side = (inches: number) =>
    Math.round(Math.max(shortestPageInches, inches * fit) * 1_000) / 1_000;
  return { width: side(across), height: side(down) };
};

/** Where an export gets the board's pictures and cards, and what saves it. */
export interface BoardExportSource {
  readonly zeke: Pick<WhiteboardZekeApi, "saveBoardPicture"> &
    Pick<DeckZekeApi, "readDeckPictures">;
  readonly cards: Pick<BoardCards, "heldLosses" | "isWhole" | "loadAll" | "releaseAll">;
}

export const exportBoard = async ({
  zeke,
  place,
  board,
  cards,
  part,
  title,
  format,
  allowsMissing,
  signal,
  onProgress,
}: BoardExportSource & {
  readonly place: Omit<DeckPicturesRequest, "imageIds">;
  readonly board: Pick<BoardEditorHandle, "drawPicture">;
  readonly part: BoardPart;
  readonly title: string;
  readonly format: BoardExportFormat;
  /** Whether the person agreed to an export without the cards that do not load. */
  readonly allowsMissing: boolean;
  readonly signal: AbortSignal;
  readonly onProgress: (step: "cards" | "drawing" | "saving", share: number) => void;
}): Promise<BoardExportOutcome> => {
  /** The board drawn, or `null` when a card lost what it showed before the drawing was done. */
  const draw = async (): Promise<Blob | BoardExportOutcome | null> => {
    if (part.cards.length > 0) {
      onProgress("cards", 0);
      await cards.loadAll(part.cards, {
        signal,
        onProgress: (share) => onProgress("cards", share),
      });
      // One let go of since it was asked for is loading again: missing here, too.
      const count = part.cards.filter((target) => !cards.isWhole(target)).length;
      if (count > 0 && !allowsMissing) return { status: "missing", count };
    }
    const lossesBefore = cards.heldLosses;
    onProgress("drawing", 0);
    const blob = await board.drawPicture(part, {
      signal,
      onProgress: (share) => onProgress("drawing", share),
      // The window's own pictures can be shown but not read back, which an export does.
      readPicture: async (imageId) =>
        (await zeke.readDeckPictures({ ...place, imageIds: [imageId] }))[imageId]?.dataUrl ?? null,
    });
    return cards.heldLosses === lossesBefore ? blob : null;
  };
  let png: Uint8Array | null = null;
  try {
    for (let drawings = 0; png === null && drawings < mostDrawings; drawings += 1) {
      const drawn = await draw();
      if (drawn === null) continue;
      if (!(drawn instanceof Blob)) return drawn;
      if (drawn.size > boardPictureMaxBytes) return { status: "error", message: boardNotExported };
      png = new Uint8Array(await drawn.arrayBuffer());
    }
  } finally {
    cards.releaseAll();
  }
  if (png === null) return { status: "error", message: boardNotExported };
  signal.throwIfAborted();
  onProgress("saving", 1);
  return zeke.saveBoardPicture({ title, format, png, page: pageOf(part) });
};
