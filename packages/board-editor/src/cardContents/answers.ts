import type {
  BoardCardContents,
  BoardCardPart,
  BoardSheetPart,
  BoardSlidePart,
} from "@zeke/doc-format/whiteboardCardParts";

/** The account and workspace a board is shown in. */
export interface BoardPlace {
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

/** A card as the server encodes it (`WhiteboardCards.ts` in `@zeke/shared`). */
export type AnsweredBoardCard =
  | {
      readonly _tag: "WhiteboardDocCard";
      readonly kind: "doc" | "slides" | "sheets";
      readonly docId: string;
      readonly title: string;
      readonly editedAt: string;
      readonly preview: string | null;
    }
  | {
      readonly _tag: "WhiteboardMessageCard";
      readonly channelId: string;
      readonly channelKind: "channel" | "conversation";
      readonly channelName: string | null;
      readonly messageId: string;
      readonly parentMessageId: string | null;
      readonly author: { readonly name: string } | null;
      readonly slackAuthor: { readonly name: string } | null;
      readonly excerpt: string;
      readonly excerptCut: boolean;
      readonly fileCount: number;
      readonly createdAt: string;
      readonly editedAt: string | null;
    }
  | { readonly _tag: "WhiteboardCardLocked" };

/**
 * What one card shows. `last`: the server could not be asked, and this is
 * its last answer of this session. `failed`: there is no answer to show,
 * which is never said of a card the server locked.
 */
export type BoardCardAnswer =
  | { readonly status: "current" | "last"; readonly card: AnsweredBoardCard }
  | { readonly status: "failed" };

/** The most parts of one document asked for at once. */
export const boardCardMaxParts = 20;

export type BoardCardPartsRequest = BoardPlace & {
  /** The board asking: what it still waits for ends with {@link BoardCardAsker.leaveBoardCards}. */
  readonly viewId: string;
  readonly docId: string;
} & (
    | { readonly kind: "slides"; readonly parts: ReadonlyArray<BoardSlidePart> }
    | { readonly kind: "sheets"; readonly parts: ReadonlyArray<BoardSheetPart> }
  );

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

/** Who asks the server for the cards: for the person signed in, and only for them. */
export interface BoardCardAsker {
  /** One answer for each source, in order. */
  loadBoardCards(request: BoardCardsRequest): Promise<ReadonlyArray<BoardCardAnswer>>;
  /** Parts of one deck or workbook, calculated. Documents are read one at a time. */
  loadBoardCardParts(request: BoardCardPartsRequest): Promise<BoardCardPartsAnswer>;
  /** The board `viewId` closed: whatever it waits for stops. */
  leaveBoardCards(viewId: string): Promise<void>;
}
