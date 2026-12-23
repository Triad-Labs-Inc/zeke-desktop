import type { WhiteboardCard } from "@zeke/shared";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSheetCellAlign } from "@zeke/shared/studioSheets";
import type { StudioSlide, StudioSlideTheme } from "@zeke/shared/studioSlides";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { DocsAnswer, SavedDocCopy } from "./docsIpc.ts";

/**
 * The IPC of a whiteboard beyond its Yjs copy, which syncs as every doc's
 * (`docsIpc.ts`): what its cards show, a copy of it, and its export. What a
 * card shows is this person's to see and not the board's: it crosses here
 * only, and neither side writes it down.
 */
export const WhiteboardIpcChannel = {
  loadBoardCards: "docs:load-board-cards",
  loadBoardCardParts: "docs:load-board-card-parts",
  leaveBoardCards: "docs:leave-board-cards",
  readBoardLink: "docs:read-board-link",
  duplicateWhiteboard: "docs:duplicate-whiteboard",
  saveBoardPicture: "docs:save-board-picture",
  /** Main to window: {@link BoardCardsChangedEvent}. */
  boardCardsChanged: "docs:board-cards-changed",
} as const;

export const whiteboardChannels = [
  WhiteboardIpcChannel.loadBoardCards,
  WhiteboardIpcChannel.loadBoardCardParts,
  WhiteboardIpcChannel.leaveBoardCards,
  WhiteboardIpcChannel.readBoardLink,
  WhiteboardIpcChannel.duplicateWhiteboard,
  WhiteboardIpcChannel.saveBoardPicture,
] as const;

export type WhiteboardChannel = (typeof whiteboardChannels)[number];

interface BoardPlace {
  readonly accountId: string;
  readonly workspaceId: string;
}

/** A card's document or message, without the part of it the card shows. */
export type BoardCardSource =
  | { readonly kind: "doc" | "slides" | "sheets"; readonly docId: string }
  | { readonly kind: "message"; readonly channelId: string; readonly messageId: string };

export interface BoardCardsRequest extends BoardPlace {
  /** At most `whiteboardCardsMaxTargets`. */
  readonly sources: ReadonlyArray<BoardCardSource>;
}

/**
 * What one card shows. `last`: the server could not be asked, and this is
 * its last answer of this session. `failed`: there is no answer to show,
 * which is never said of a card the server locked.
 */
export type BoardCardAnswer =
  | { readonly status: "current" | "last"; readonly card: typeof WhiteboardCard.Encoded }
  | { readonly status: "failed" };

export type BoardSheetPart = Pick<
  Extract<WhiteboardCardTarget, { kind: "sheets" }>,
  "sheetId" | "range" | "chartId"
>;
export type BoardSlidePart = Pick<Extract<WhiteboardCardTarget, { kind: "slides" }>, "slideId">;

/** The most parts of one document asked for at once. */
export const boardCardMaxParts = 20;

export type BoardCardPartsRequest = BoardPlace & {
  /** The board asking: what it still waits for ends with {@link WhiteboardZekeApi.leaveBoardCards}. */
  readonly viewId: string;
  readonly docId: string;
} & (
    | { readonly kind: "slides"; readonly parts: ReadonlyArray<BoardSlidePart> }
    | { readonly kind: "sheets"; readonly parts: ReadonlyArray<BoardSheetPart> }
  );

export interface BoardCardCell {
  readonly text: string;
  readonly align: StudioSheetCellAlign;
  readonly bold: boolean;
  readonly isNumber: boolean;
}

/** One part of a deck or workbook, with only what drawing it takes. */
export type BoardCardPart =
  | { readonly kind: "chart"; readonly chart: StudioChartSpec }
  | {
      readonly kind: "cells";
      readonly sheetName: string;
      readonly rows: ReadonlyArray<ReadonlyArray<BoardCardCell>>;
    }
  | {
      readonly kind: "slide";
      /** Never with its speaker notes. */
      readonly slide: Omit<StudioSlide, "notes">;
      readonly theme: StudioSlideTheme;
      /** Its place in the deck, from 1. */
      readonly number: number;
    }
  | { readonly kind: "empty" };

/** What a card of the document can show, to choose from. */
export type BoardCardContents =
  | {
      readonly kind: "slides";
      readonly slides: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    }
  | {
      readonly kind: "sheets";
      readonly sheets: ReadonlyArray<{ readonly id: string; readonly name: string }>;
      readonly charts: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    };

export type BoardCardPartsAnswer =
  | {
      readonly status: "done";
      /** One for each part asked for, in order. */
      readonly parts: ReadonlyArray<BoardCardPart>;
      readonly contents: BoardCardContents;
    }
  /** The person may not open it now. */
  | { readonly status: "locked" }
  | { readonly status: "failed" };

/** Messages of these channels may read differently now; `null` for every card. */
export interface BoardCardsChangedEvent extends BoardPlace {
  readonly channelIds: ReadonlyArray<string> | null;
}

/** What a Zeke link names, in the workspace asked about. */
export type BoardLink =
  | { readonly kind: "doc"; readonly docId: string }
  | { readonly kind: "message"; readonly channelId: string; readonly messageId: string };

export const boardNotExported = "Zeke couldn't export this whiteboard. Try again.";
export const boardNotDuplicated = "Zeke couldn't duplicate this whiteboard. Try again in a moment.";

/** The most bytes of a board's exported picture. */
export const boardPictureMaxBytes = 200 * 1024 * 1024;

export interface BoardPictureSave {
  readonly title: string;
  readonly format: "png" | "pdf";
  readonly png: Uint8Array;
  /** The page of a PDF, in inches. */
  readonly page: { readonly width: number; readonly height: number };
}

export type BoardPictureSaved =
  | { readonly status: "saved"; readonly fileName: string }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string };

/** What `window.zeke` offers for whiteboards. */
export interface WhiteboardZekeApi {
  /** What each source shows this person now, in the order asked. */
  loadBoardCards(request: BoardCardsRequest): Promise<ReadonlyArray<BoardCardAnswer>>;
  /** Parts of one deck or workbook, calculated. Documents are read one at a time. */
  loadBoardCardParts(request: BoardCardPartsRequest): Promise<BoardCardPartsAnswer>;
  /** The board `viewId` closed: whatever it waits for stops. */
  leaveBoardCards(viewId: string): Promise<void>;
  /** What `link` names when it is one of this server's, in this workspace; else `null`. */
  readBoardLink(workspaceId: string, link: string): Promise<BoardLink | null>;
  /**
   * A new private whiteboard with everything on this one but its comments:
   * `update` is the window's copy of it, one Yjs update.
   */
  duplicateWhiteboard(request: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
    readonly title: string;
    readonly update: Uint8Array;
  }): Promise<DocsAnswer<SavedDocCopy>>;
  /** Saves a board drawn by the window where the person picks in a save dialog. */
  saveBoardPicture(request: BoardPictureSave): Promise<BoardPictureSaved>;
  onBoardCardsChanged(listener: (event: BoardCardsChangedEvent) => void): () => void;
}
