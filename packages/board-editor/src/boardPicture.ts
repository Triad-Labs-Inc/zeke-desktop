import type { WhiteboardCard, WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { ArrowCurve } from "./arrowCurve.ts";
import type * as Y from "yjs";
import { type BoardEntry, BoardModel } from "./boardModel.ts";
import { boardExportTheme } from "./boardTheme.ts";
import type { BoardCard, BoardCardSource } from "./cards.ts";
import { type Bounds, boundsAround, grown } from "./geometry.ts";
import { ItemPainter, type Paint } from "./itemPainter.ts";
import type { PictureState } from "./pictures.ts";
import { withFrameContents } from "./placement.ts";
import {
  boardFonts,
  cssFont,
  frameTitleGap,
  frameTitleHeight,
  makeTextMeasurer,
  type MeasureText,
} from "./textLayout.ts";

/** The longest side of an exported picture, in pixels. */
export const longestPictureSide = 8_000;
/** The most pixels of one: 32 million take 128 MB while it is drawn. */
const maxPicturePixels = 32_000_000;
/** How many pixels a board unit gets where there is room: as on a sharp screen. */
const sharpness = 2;
const margin = 40;
/** How long drawing goes on before the window gets its turn. */
const turnMs = 10;

/** What an export draws, and how large. */
export interface BoardPart {
  readonly entries: ReadonlyArray<BoardEntry>;
  readonly bounds: Bounds;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  /** Drawn smaller than it could be, to keep within the largest size. */
  readonly isReduced: boolean;
  readonly cards: ReadonlyArray<WhiteboardCardTarget>;
}

export interface BoardPictureOptions {
  /**
   * An address of a picture on the board that the page may also read back
   * once drawn; `null` when there is none.
   */
  readonly readPicture: (assetId: string) => Promise<string | null>;
  readonly signal: AbortSignal;
  /** Told the share done, 0 to 1. */
  readonly onProgress?: (share: number) => void;
}

/** Where an item is drawn at `scale`, which for some is outside its bounds. */
const drawnBounds = ({ item, bounds }: BoardEntry, scale: number): Bounds =>
  item.type === "pen"
    ? grown(bounds, item.width / 2)
    : item.type === "frame"
      ? { ...bounds, top: bounds.top - frameTitleHeight(scale) - frameTitleGap }
      : bounds;

const sizeOf = ({ left, top, right, bottom }: Bounds) => [right - left, bottom - top] as const;

/** How many pixels each unit of `bounds` gets within a picture `longest` on a side. */
const scaleFor = (bounds: Bounds, longest: number): number => {
  const [across, down] = sizeOf(bounds);
  return Math.min(
    sharpness,
    longest / Math.max(across, down),
    Math.sqrt(maxPicturePixels / (across * down)),
  );
};

/** The part of the board `ids` name with what lies in their frames, or all of it for `null`. */
export const boardPartOf = (
  model: BoardModel,
  ids: ReadonlySet<string> | null,
  longest = longestPictureSide,
): BoardPart | null => {
  const chosen = ids === null ? null : withFrameContents(model, ids);
  const entries = model.ordered
    .filter(({ id }) => chosen === null || chosen.has(id))
    // The model moves its own entries on as the board changes.
    .map((entry) => ({ ...entry }));
  const plain = boundsAround(entries.map((entry) => drawnBounds(entry, 1)));
  if (plain === null) return null;
  // Drawn smaller, a frame's title keeps its size and so reaches further up.
  const roughly = scaleFor(grown(plain, margin), longest);
  const around = boundsAround(entries.map((entry) => drawnBounds(entry, roughly))) ?? plain;
  const bounds = grown(around, margin);
  const scale = scaleFor(bounds, longest);
  const [across, down] = sizeOf(bounds);
  return {
    entries,
    bounds,
    width: Math.max(1, Math.round(across * scale)),
    height: Math.max(1, Math.round(down * scale)),
    scale,
    isReduced: scale < sharpness,
    cards: entries.flatMap(({ item }) => (item.type === "card" ? [item.target] : [])),
  };
};

const untilNextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A picture no larger than it is drawn: a board may hold hundreds. The caller lets go of it. */
const pictureAt = async (address: string, width: number): Promise<CanvasImageSource> => {
  const image = new Image();
  image.src = address;
  await image.decode();
  return image.naturalWidth <= width * 1.5
    ? image
    : createImageBitmap(image, {
        resizeWidth: Math.max(1, Math.round(width)),
        resizeQuality: "high",
      });
};

/** Gives a shrunk picture's memory back now: the page's own cleanup may come much later. */
const letGoOf = (picture: PictureState) => {
  if (picture.status === "ready" && "close" in picture.image) picture.image.close();
};

/**
 * Draws `part` in the export's light theme and the board's own look, as the
 * screen does, and answers it as a PNG. It is drawn a little at a time, so the
 * window goes on answering, and each card as this person sees it when its
 * turn comes: one they lost meanwhile is no longer in it.
 */
export const drawBoardPicture = async (
  model: BoardModel,
  part: BoardPart,
  options: BoardPictureOptions & {
    readonly cardOf: (card: WhiteboardCard) => BoardCard;
    readonly measure: MeasureText;
  },
): Promise<Blob> => {
  const canvas = document.createElement("canvas");
  canvas.width = part.width;
  canvas.height = part.height;
  try {
    return await drawOn(canvas, model, part, options);
  } finally {
    // Its memory goes now, not when the page next cleans up.
    canvas.width = 0;
    canvas.height = 0;
  }
};

const drawOn = async (
  canvas: HTMLCanvasElement,
  model: BoardModel,
  { entries, bounds, width, height, scale }: BoardPart,
  options: Parameters<typeof drawBoardPicture>[2],
): Promise<Blob> => {
  const { signal, readPicture, onProgress, measure } = options;
  // Kept in memory rather than on the graphics card, which would draw it all at the end, at once.
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (context === null) throw new Error("This page cannot draw a picture.");
  const theme = boardExportTheme;
  const paint: Paint = { theme, look: model.look, zoom: scale, pixelRatio: 1, isRough: false };
  const curves = new Map<string, ArrowCurve>();
  for (const { id, item } of entries) {
    if (item.type === "arrow") curves.set(id, model.curveOf(item));
  }
  let picture: PictureState = { status: "failed" };
  const painter = new ItemPainter(
    context,
    measure,
    { get: () => picture, startDrawing: () => undefined, finishDrawing: () => undefined },
    {
      cardOf: (item) => {
        const card = options.cardOf(item);
        // Asked for before the drawing began: what still loads was dropped since.
        return card.status === "loading" ? { status: "failed" } : card;
      },
      onSharper: () => undefined,
    },
  );
  context.fillStyle = theme.board;
  context.fillRect(0, 0, width, height);
  context.setTransform(scale, 0, 0, scale, -bounds.left * scale, -bounds.top * scale);
  context.lineCap = "round";
  context.lineJoin = "round";
  let turnEnds = performance.now() + turnMs;
  try {
    for (const [index, { id, item }] of entries.entries()) {
      signal.throwIfAborted();
      if (item.type === "picture") {
        letGoOf(picture);
        picture = await readPicture(item.assetId)
          .then(async (address): Promise<PictureState> =>
            address === null
              ? { status: "failed" }
              : { status: "ready", image: await pictureAt(address, item.box[2] * scale) },
          )
          .catch((): PictureState => ({ status: "failed" }));
        signal.throwIfAborted();
      }
      // Each its own drawing: a card's slide is then drawn at once, not when its turn comes.
      painter.startDrawing();
      painter.draw(
        item,
        {
          box: item.type === "arrow" ? [0, 0, 0, 0] : item.box,
          lifted: false,
          straight: false,
          hidesText: false,
        },
        paint,
        curves.get(id) ?? null,
      );
      painter.forgetItem(id);
      painter.forgetCards();
      if (performance.now() > turnEnds) {
        onProgress?.((index + 1) / entries.length);
        await untilNextTurn();
        turnEnds = performance.now() + turnMs;
      }
    }
  } finally {
    letGoOf(picture);
  }
  signal.throwIfAborted();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("The picture could not be made.");
  signal.throwIfAborted();
  return blob;
};

/**
 * A board nobody has open, or one frame of it with what lies in it, drawn
 * as {@link drawBoardPicture} does; `null` when there is nothing to draw.
 */
export const drawClosedBoard = async (options: {
  readonly ydoc: Y.Doc;
  /** `null` for the whole board. */
  readonly frameId: string | null;
  readonly cards: Pick<BoardCardSource, "get">;
  readonly readPicture: BoardPictureOptions["readPicture"];
  readonly longestSide: number;
  readonly signal: AbortSignal;
}): Promise<{ readonly picture: Blob; readonly bounds: Bounds } | null> => {
  const { ydoc, frameId, cards, readPicture, longestSide, signal } = options;
  const context = document.createElement("canvas").getContext("2d");
  if (context === null) throw new Error("This page cannot draw a picture.");
  await Promise.all(
    boardFonts.map((font) => document.fonts.load(cssFont(font, 16), "Aé").catch(() => [])),
  );
  const model = new BoardModel(ydoc);
  try {
    const part = boardPartOf(model, frameId === null ? null : new Set([frameId]), longestSide);
    if (part === null) return null;
    const picture = await drawBoardPicture(model, part, {
      readPicture,
      signal,
      cardOf: (card) => cards.get(card.target, card.id),
      measure: makeTextMeasurer(context).measure,
    });
    return { picture, bounds: part.bounds };
  } finally {
    model.destroy();
  }
};
