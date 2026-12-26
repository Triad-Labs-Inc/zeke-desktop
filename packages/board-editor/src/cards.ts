import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { WhiteboardCard, WhiteboardCardTarget } from "@zeke/shared/whiteboard";

/**
 * What the canvas knows of a card. The document holds only where a card
 * points; what it shows is each person's own to see, so it comes from the
 * host, is drawn, and goes nowhere else: not into the document, the
 * clipboard, or what the others are sent.
 */

export interface BoardCardCell {
  readonly text: string;
  readonly align: "left" | "center" | "right";
  readonly bold: boolean;
  readonly isNumber: boolean;
}

/** A picture drawn from lines, so it can be drawn at any size. */
export interface BoardCardPicture {
  readonly image: CanvasImageSource;
  readonly width: number;
  readonly height: number;
}

/** `Picture` is what a drawn slide is held as: an image where there is a page, or what one is drawn from. */
export type BoardCardBody<Picture = BoardCardPicture> =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "cells"; readonly rows: ReadonlyArray<ReadonlyArray<BoardCardCell>> }
  | { readonly kind: "chart"; readonly chart: StudioChartSpec }
  | { readonly kind: "picture"; readonly picture: Picture }
  /** A quiet line in place of what it would show. */
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "loading" };

export interface BoardCardContent<Picture = BoardCardPicture> {
  /** A document's title, or a message's author. */
  readonly title: string;
  /** What it is ("Sheet"), or where a message was written ("# support"). */
  readonly place: string;
  readonly body: BoardCardBody<Picture>;
  readonly footer: {
    readonly text: string;
    /** It just changed: its figure and this line stand out. */
    readonly isNew: boolean;
    /** It is from an earlier day, and may be out of date: its figure is quiet. */
    readonly isPast?: boolean;
  } | null;
  /** What a screen reader calls it. */
  readonly label: string;
}

/**
 * One card for this person now. `locked` says nothing of why, nor of what
 * the card points at; until an answer came it is `loading`, never locked.
 */
export type BoardCard<Picture = BoardCardPicture> =
  | { readonly status: "loading" }
  /** There is nothing to show and no more to come, such as what a private copy froze in a newer app. */
  | { readonly status: "blank" }
  | { readonly status: "failed" }
  | { readonly status: "locked" }
  | { readonly status: "ready"; readonly content: BoardCardContent<Picture> };

/** Something to put on the board, as the search lists it. */
export interface BoardCardResult {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly target: WhiteboardCardTarget;
}

export interface BoardCardResults {
  readonly results: ReadonlyArray<BoardCardResult>;
  readonly isSearching: boolean;
  /** Why some of what matches may be missing; `null` when nothing is. */
  readonly problem: string | null;
}

/** A part of its document a card can show. */
export interface BoardCardChoice {
  readonly label: string;
  readonly target: WhiteboardCardTarget;
}

export interface BoardCardChoices {
  /** "Slide", or "Show". */
  readonly name: string;
  readonly choices: ReadonlyArray<BoardCardChoice>;
  /** The place in `choices` of what it shows now. */
  readonly chosen: number;
  /** For a sheet, the target that shows `range` of what is chosen; `null` for no range. */
  readonly withRange?: (range: string) => WhiteboardCardTarget | null;
  readonly range?: string;
}

/** What a board's cards show, for a board they are only drawn on. */
export interface BoardCardSource {
  /** What is known of a card now; asks for nothing. `itemId` is the card's own id. */
  readonly get: (target: WhiteboardCardTarget, itemId: string) => BoardCard;
  /** The cards on the screen or close to it, nearest the middle first. Told at each drawing. */
  readonly show: (targets: ReadonlyArray<WhiteboardCardTarget>) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/** A source whose cards can also be opened, added and pointed elsewhere. */
export interface BoardCardHost extends BoardCardSource {
  /** Goes to the document or message itself. */
  readonly open: (target: WhiteboardCardTarget) => void;
  /** What a link names; `null` when it is not a card's. */
  readonly readLink: (link: string) => Promise<WhiteboardCardTarget | null>;
  /**
   * Finds what `query` names, recent things for an empty one: `onFound`
   * hears what there is at once, then more. Returns what stops it.
   */
  readonly search: (query: string, onFound: (found: BoardCardResults) => void) => () => void;
  /** What else of its document a card could show, once that is known. */
  readonly choices: (target: WhiteboardCardTarget) => BoardCardChoices | null;
}

export const cardWords = {
  locked: "You can’t open this",
  failed: "Couldn’t load this",
} as const;

/** `cards` when it can do more than show them. */
export const cardHostOf = (
  cards: BoardCardSource | BoardCardHost | null | undefined,
): BoardCardHost | null => (cards != null && "search" in cards ? cards : null);

const loadingCard: BoardCard = { status: "loading" };

/** What `source` knows of a card; without one every card waits. */
export const cardOf = (
  source: Pick<BoardCardSource, "get"> | null,
  { id, target }: WhiteboardCard,
): BoardCard => source?.get(target, id) ?? loadingCard;

/** What a screen reader says for a card. */
export const cardLabel = (card: BoardCard): string => {
  if (card.status === "ready") return card.content.label;
  if (card.status === "locked") return "You can't open this";
  if (card.status === "blank") return "Card, nothing to show";
  return card.status === "failed" ? "Card, couldn't load" : "Card, loading";
};

/** The size of a new card, in board units: room for what its kind shows. */
export const newCardSizes: Readonly<
  Record<WhiteboardCardTarget["kind"], readonly [width: number, height: number]>
> = {
  doc: [300, 146],
  message: [312, 128],
  sheets: [320, 216],
  slides: [320, 250],
};
