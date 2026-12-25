import type { BoardCardAsker, BoardPlace } from "@zeke/board-editor/cardAnswers";
import type { DocsAnswer, SavedDocCopy } from "./docsIpc.ts";

export type {
  BoardCardAnswer,
  BoardCardPartsAnswer,
  BoardCardPartsRequest,
  BoardCardSource,
  BoardCardsRequest,
} from "@zeke/board-editor/cardAnswers";
export { boardCardMaxParts } from "@zeke/board-editor/cardAnswers";
export type { BoardCardPart } from "@zeke/doc-format/whiteboardCardParts";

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

/** Messages of these channels may read differently now; `null` for every card. */
export interface BoardCardsChangedEvent extends BoardPlace {
  readonly channelIds: ReadonlyArray<string> | null;
}

/** What a Zeke link names, in the workspace asked about. */
export type BoardLink =
  | { readonly kind: "doc"; readonly docId: string }
  | { readonly kind: "message"; readonly channelId: string; readonly messageId: string };

export const boardNotExported = "Zeke couldn't download this whiteboard. Try again.";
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
export interface WhiteboardZekeApi extends BoardCardAsker {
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
