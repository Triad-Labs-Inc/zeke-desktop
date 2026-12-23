import {
  storedWhiteboardCommentPlaces,
  type WhiteboardCommentPlace,
  whiteboardRootNames,
} from "@zeke/doc-format/whiteboardEditing";
import type { WhiteboardCard, WhiteboardItem, WhiteboardPoint } from "@zeke/shared/whiteboard";
import type { ReactNode } from "react";
import type { BoardModel } from "./boardModel.ts";
import type { BoardCard } from "./cards.ts";
import { type Placement, placedBounds } from "./placement.ts";
import { inReadingOrder, type Readable } from "./readingOrder.ts";

/** Where a comment stands now, in words and among the others. */
export interface BoardPlacedComment {
  /** "On “Price isn’t clear”", "On the board", or "On a sheet card" for who may open it. */
  readonly label: string;
  /** Its place in reading order, the same for all on one item; `null` once its item was deleted. */
  readonly order: number | null;
}

/** Every comment the board has a place for, by id. One without is not placed yet, or never was. */
export type BoardCommentPlaces = ReadonlyMap<string, BoardPlacedComment>;

export interface BoardCommentPin {
  readonly id: string;
  /** `null` for a resolved thread, which has a pin only while it is open. */
  readonly number: number | null;
  readonly replies: number;
}

/** A comment someone starts, on an item or at a spot. */
export interface BoardNewComment {
  readonly place: WhiteboardCommentPlace;
  /** The start of the item's own text; empty for a card, which not everyone may open. */
  readonly quote: string;
}

/** What the host knows of the board's comments. */
export interface BoardComments {
  /** In the order they are numbered. */
  readonly pins: ReadonlyArray<BoardCommentPin>;
  /** The thread shown beside the board. */
  readonly openId: string | null;
  readonly onOpen: (id: string) => void;
  /** The places of all comments, told once the board shows and whenever one differs. */
  readonly onPlaces: (places: BoardCommentPlaces) => void;
  readonly onStart: (comment: BoardNewComment) => void;
  /** The comment being written; `box` is shown beside its pin, told what it is on. */
  readonly draft: {
    readonly place: WhiteboardCommentPlace;
    /** Not shown on a phone, where the host writes over the board. */
    readonly box?: (label: string) => ReactNode;
  } | null;
  /** The host's own key for commenting on what is selected, as people read it and as ARIA names it. */
  readonly keys?: { readonly label: string; readonly aria: string };
}

const longestQuote = 40;

/** The start of `text` on one line, cut at a word's end where one is near. */
const startOf = (text: string): string => {
  const line = text
    .slice(0, 4 * longestQuote)
    .replaceAll(/\s+/g, " ")
    .trim();
  const letters = Array.from(line);
  if (letters.length <= longestQuote) return letters.join("");
  const cut = letters.slice(0, longestQuote - 1).join("");
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > longestQuote / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
};

/**
 * What a new comment on `item` quotes. Never what a card shows: comments
 * are read by people who may not open its document.
 */
const quoteOf = (item: WhiteboardItem): string => ("text" in item ? startOf(item.text) : "");

const anyCard = "On a card";

/** Said only once a card shows itself: a kind alone tells that there is something to open. */
const cardNames = {
  doc: "On a doc card",
  slides: "On a slides card",
  sheets: "On a sheet card",
  message: "On a message card",
} as const;

const itemNames = {
  sticky: "On a sticky",
  text: "On a text",
  shape: "On a shape",
  frame: "On a frame",
  arrow: "On an arrow",
  pen: "On a drawing",
  picture: "On a picture",
} as const;

export const deletedItemLabel = "On an item that was deleted";
export const spotLabel = "On the board";

type CardOf = (card: WhiteboardCard) => BoardCard;

const cardItemLabel = (card: WhiteboardCard, cardOf: CardOf): string =>
  cardOf(card).status === "ready" ? cardNames[card.target.kind] : anyCard;

/** What a comment at `place` is on, in words for this person alone. */
export const commentLabel = (
  model: BoardModel,
  place: WhiteboardCommentPlace,
  cardOf: CardOf,
): string => {
  if (!("itemId" in place)) return spotLabel;
  const item = model.item(place.itemId);
  if (item === null) return deletedItemLabel;
  if (item.type === "card") return cardItemLabel(item, cardOf);
  const quote = quoteOf(item);
  return quote === "" ? itemNames[item.type] : `On “${quote}”`;
};

export const newCommentAt = (model: BoardModel, place: WhiteboardCommentPlace): BoardNewComment => {
  const item = "itemId" in place ? model.item(place.itemId) : null;
  return { place, quote: item === null ? "" : quoteOf(item) };
};

/** Comments of one key stand on one item, or at the very same spot. */
export const placeKey = (place: WhiteboardCommentPlace): string =>
  "itemId" in place ? place.itemId : `${place.x} ${place.y}`;

/** Where the pins of `place` stand on the board: an item's top right corner, or the spot. */
export const pinPointOf = (
  model: BoardModel,
  placement: Placement,
  place: WhiteboardCommentPlace,
): WhiteboardPoint | null => {
  if (!("itemId" in place)) return [place.x, place.y];
  const entry = model.get(place.itemId);
  if (entry === undefined) return null;
  const { right, top } = placedBounds(model, placement, entry);
  return [right, top];
};

const noPlaces: BoardCommentPlaces = new Map();

/** Where the board's comments stand, kept in step with its document. */
export class CommentPlaces {
  readonly #model: BoardModel;
  readonly #cardOf: CardOf;
  readonly #onChange: () => void;
  readonly #anchors;
  #stored: ReadonlyMap<string, WhiteboardCommentPlace>;
  #places = noPlaces;
  #readAt: number | null = null;

  constructor(model: BoardModel, cardOf: CardOf, onChange: () => void) {
    this.#model = model;
    this.#cardOf = cardOf;
    this.#onChange = onChange;
    this.#anchors = model.ydoc.getMap<unknown>(whiteboardRootNames.commentAnchors);
    this.#stored = storedWhiteboardCommentPlaces(model.ydoc);
    this.#anchors.observe(this.#onAnchors);
  }

  destroy(): void {
    this.#anchors.unobserve(this.#onAnchors);
  }

  readonly #onAnchors = () => {
    this.#stored = storedWhiteboardCommentPlaces(this.#model.ydoc);
    this.#readAt = null;
    this.#onChange();
  };

  /** Cards show something else now, which some labels tell. */
  cardsChanged(): void {
    if (this.#readAt === null) return;
    const isStale = [...this.#stored].some(([id, place]) => {
      const item = "itemId" in place ? this.#model.item(place.itemId) : null;
      return (
        item?.type === "card" && this.#places.get(id)?.label !== cardItemLabel(item, this.#cardOf)
      );
    });
    if (isStale) this.#readAt = null;
  }

  placeOf(id: string): WhiteboardCommentPlace | null {
    return this.#stored.get(id) ?? null;
  }

  /** The same map until something in it differs. */
  get current(): BoardCommentPlaces {
    if (this.#readAt === this.#model.version) return this.#places;
    this.#readAt = this.#model.version;
    const next = this.#read();
    if (!samePlaces(this.#places, next) || this.#places === noPlaces) this.#places = next;
    return this.#places;
  }

  #read(): BoardCommentPlaces {
    const standing = new Map<string, Readable>();
    for (const place of this.#stored.values()) {
      const id = placeKey(place);
      if (standing.has(id)) continue;
      if ("itemId" in place) {
        const entry = this.#model.get(place.itemId);
        if (entry === undefined) continue;
        standing.set(id, entry);
      } else {
        const { x, y } = place;
        const bounds = { left: x, top: y, right: x, bottom: y };
        standing.set(id, { id, bounds, rank: -1 });
      }
    }
    const orders = new Map(inReadingOrder([...standing.values()]).map((id, order) => [id, order]));
    return new Map(
      [...this.#stored].map(([id, place]) => [
        id,
        {
          label: commentLabel(this.#model, place, this.#cardOf),
          order: orders.get(placeKey(place)) ?? null,
        },
      ]),
    );
  }
}

const samePlaces = (a: BoardCommentPlaces, b: BoardCommentPlaces): boolean =>
  a.size === b.size &&
  [...a].every(([id, { label, order }]) => {
    const other = b.get(id);
    return other?.label === label && other.order === order;
  });
