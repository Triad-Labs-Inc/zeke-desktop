import { uuidPattern } from "./uuids.ts";

/**
 * What a whiteboard holds, and its limits, in a file that imports only
 * `uuids.ts`, so the server, both apps and the live protocol
 * (`docSyncProtocol.ts`) share one set of rules without bundling Effect.
 * How a board is kept in Yjs is `whiteboardYjsLayout.ts` in
 * `@zeke/doc-format`.
 *
 * Board units are CSS pixels at 100% zoom, `y` growing downward.
 */

/** A place on a board: `[x, y]`. */
export type WhiteboardPoint = readonly [x: number, y: number];

/** An item's position and size as one value: `[x, y, width, height]`. */
export type WhiteboardBox = readonly [x: number, y: number, width: number, height: number];

/** How far from the board's origin anything may be, in either direction. */
export const whiteboardMaxCoordinate = 1_000_000;

/** The widest and tallest an item may be. */
export const whiteboardMaxSize = 100_000;

/** The most items a board shows; every client reads the same ones, the lowest by order. */
export const whiteboardMaxItems = 10_000;

/** The longest text of one item, in UTF-16 code units. */
export const whiteboardMaxTextLength = 10_000;

/** The most points one pen stroke keeps (`simplifyWhiteboardStroke` in `@zeke/doc-format`). */
export const whiteboardMaxPenPoints = 2_000;

/** The share of `docMaxEncodedBytes` past which a board says it is nearly full. */
export const whiteboardSizeWarningShare = 0.8;

/** How a board draws its items. One value for the whole board. */
export const whiteboardLooks = ["clean", "sketchy"] as const;

export type WhiteboardLook = (typeof whiteboardLooks)[number];

/**
 * Colours by name, never by value, so each theme draws its own. A name
 * this code does not know reads as the item type's default.
 */
export const whiteboardColors = [
  "yellow",
  "pink",
  "blue",
  "green",
  "white",
  "gray",
  "clay",
  "ink",
] as const;

export type WhiteboardColor = (typeof whiteboardColors)[number];

export const whiteboardShapes = ["rect", "ellipse", "diamond"] as const;

export type WhiteboardShape = (typeof whiteboardShapes)[number];

export const whiteboardDefaultFontSize = 24;
export const whiteboardMinFontSize = 8;
export const whiteboardMaxFontSize = 400;

export const whiteboardDefaultPenWidth = 5;
export const whiteboardMaxPenWidth = 100;

/** One point of a pen stroke: where, and how hard the pen pressed (0 to 1). */
export type WhiteboardPenPoint = readonly [x: number, y: number, pressure: number];

/**
 * Where an arrow's end is. `at` is a fallback while `itemId` names an item
 * of the board (the end is drawn at that item), and the end's own place
 * when it names none.
 */
export interface WhiteboardArrowEnd {
  readonly itemId: string | null;
  readonly at: WhiteboardPoint;
}

/**
 * What a card shows, by id only: never copied text, titles or who may see
 * it. Each person's app asks the server for the content, which checks that
 * person's own access (`WhiteboardCards.ts`).
 */
export type WhiteboardCardTarget =
  | { readonly kind: "doc"; readonly docId: string }
  | { readonly kind: "slides"; readonly docId: string; readonly slideId?: string }
  | {
      readonly kind: "sheets";
      readonly docId: string;
      readonly sheetId?: string;
      /** A range in A1 (`B2:D9`) of `sheetId`. */
      readonly range?: string;
      readonly chartId?: string;
    }
  | { readonly kind: "message"; readonly channelId: string; readonly messageId: string };

interface ItemBase {
  readonly id: string;
  /** Its place from back to front: compared as text, then by id (`whiteboardOrder.ts`). */
  readonly order: string;
}

export interface WhiteboardSticky extends ItemBase {
  readonly type: "sticky";
  readonly box: WhiteboardBox;
  readonly color: WhiteboardColor;
  readonly text: string;
}

export interface WhiteboardText extends ItemBase {
  readonly type: "text";
  readonly box: WhiteboardBox;
  readonly color: WhiteboardColor;
  readonly fontSize: number;
  readonly text: string;
}

export interface WhiteboardShapeItem extends ItemBase {
  readonly type: "shape";
  readonly box: WhiteboardBox;
  readonly shape: WhiteboardShape;
  readonly color: WhiteboardColor;
  readonly text: string;
}

export interface WhiteboardArrow extends ItemBase {
  readonly type: "arrow";
  readonly color: WhiteboardColor;
  readonly from: WhiteboardArrowEnd;
  readonly to: WhiteboardArrowEnd;
}

export interface WhiteboardPen extends ItemBase {
  readonly type: "pen";
  readonly box: WhiteboardBox;
  readonly color: WhiteboardColor;
  readonly width: number;
  /** Packed points, placed within `box` (`whiteboardPen.ts` in `@zeke/doc-format`). */
  readonly points: Uint8Array;
}

export interface WhiteboardPicture extends ItemBase {
  readonly type: "picture";
  readonly box: WhiteboardBox;
  /** One of the document's own images (`doc_images`), as a deck's pictures are. */
  readonly assetId: string;
}

export interface WhiteboardFrame extends ItemBase {
  readonly type: "frame";
  readonly box: WhiteboardBox;
  readonly color: WhiteboardColor;
  /** Its title. */
  readonly text: string;
}

export interface WhiteboardCard extends ItemBase {
  readonly type: "card";
  readonly box: WhiteboardBox;
  readonly target: WhiteboardCardTarget;
}

export type WhiteboardItem =
  | WhiteboardSticky
  | WhiteboardText
  | WhiteboardShapeItem
  | WhiteboardArrow
  | WhiteboardPen
  | WhiteboardPicture
  | WhiteboardFrame
  | WhiteboardCard;

export type WhiteboardItemType = WhiteboardItem["type"];

const itemIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const unsafeIds: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Whether `value` is an id an item may have: short, and safe as an object's key. */
export const isWhiteboardItemId = (value: unknown): value is string =>
  typeof value === "string" && itemIdPattern.test(value) && !unsafeIds.has(value);

export const isWhiteboardCoordinate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= whiteboardMaxCoordinate;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);

/** The longest slide, sheet or chart id, or range, a card names. */
export const whiteboardCardPartMaxLength = 128;

const cardPartPattern = /^[A-Za-z0-9_.:-]+$/;

const isCardPart = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= whiteboardCardPartMaxLength &&
  cardPartPattern.test(value);

/**
 * The card target `value` holds, with only the fields a target has, or
 * `null` for anything else. A part of a document (a slide, a range) that
 * does not read is left out: the card then shows the whole document.
 */
export const readWhiteboardCardTarget = (value: unknown): WhiteboardCardTarget | null => {
  if (!isPlainRecord(value)) return null;
  const { kind, docId, channelId, messageId, slideId, sheetId, range, chartId } = value;
  switch (kind) {
    case "doc":
      return isUuid(docId) ? { kind, docId } : null;
    case "slides":
      return isUuid(docId) ? { kind, docId, ...(isCardPart(slideId) ? { slideId } : {}) } : null;
    case "sheets":
      return isUuid(docId)
        ? {
            kind,
            docId,
            ...(isCardPart(sheetId) ? { sheetId } : {}),
            ...(isCardPart(sheetId) && isCardPart(range) ? { range } : {}),
            ...(isCardPart(chartId) ? { chartId } : {}),
          }
        : null;
    case "message":
      return isUuid(channelId) && isUuid(messageId) ? { kind, channelId, messageId } : null;
    default:
      return null;
  }
};
