import type {
  WhiteboardBox,
  WhiteboardCard,
  WhiteboardItem,
  WhiteboardLook,
  WhiteboardShape,
} from "@zeke/shared/whiteboard";
import type { ArrowCurve } from "./arrowCurve.ts";
import type { BoardTheme } from "./boardTheme.ts";
import { CardPainter } from "./cardPainter.ts";
import type { BoardCard, BoardCardContent } from "./cards.ts";
import { pointsInBox, strokeOutline } from "./penStroke.ts";
import type { PictureStore } from "./pictures.ts";
import { cleanArrow, cleanOutline, sketchyArrow, sketchyOutline, stickyTilt } from "./sketch.ts";
import {
  type BoardFont,
  boxTextLayout,
  boxTextPadding,
  cssFont,
  frameTitleFonts,
  frameTitleFontSize,
  frameTitleGap,
  frameTitleHeight,
  headingLayout,
  type MeasureText,
  oneLine,
  type TextLayout,
  untitledFrame,
} from "./textLayout.ts";
import { drawRoughText, isRoughAt } from "./roughText.ts";

/** What an item is drawn with, the same for every item of one redraw. */
export interface Paint {
  readonly theme: BoardTheme;
  readonly look: WhiteboardLook;
  readonly zoom: number;
  /** Many items while the zoom moves: small words are drawn as lines (`roughText.ts`). */
  readonly isRough: boolean;
  readonly pixelRatio: number;
}

/** How one item is drawn this time. */
export interface ItemState {
  readonly box: WhiteboardBox;
  /** In hand: it stands straight, off the board. */
  readonly lifted: boolean;
  /** Selected or typed in: it stands straight. */
  readonly straight: boolean;
  /** Its text is being typed, and shown by the text field instead. */
  readonly hidesText: boolean;
}

/** An item smaller than this on the screen is drawn as a plain patch, in screen pixels. */
const tinySize = 16;
const tinyStroke = 9;
/** Text smaller than this on the screen is not drawn. */
const smallestText = 4;
/** The sticky a shadow is drawn for, and stretched from, in board units. */
const shadowSize = 148;

interface Kept {
  outline?: { readonly key: string; readonly paths: ReadonlyArray<Path2D> };
  text?: { readonly key: string; readonly layout: TextLayout };
}

/** Draws items, keeping the outlines and line breaks that have not changed since the last redraw. */
export class ItemPainter {
  readonly #context: CanvasRenderingContext2D;
  readonly #measure: MeasureText;
  readonly #pictures: Pick<PictureStore, "get" | "startDrawing" | "finishDrawing">;
  readonly #kept = new Map<string, Kept>();
  readonly #strokes = new WeakMap<Uint8Array, { readonly key: string; readonly path: Path2D }>();
  #shadow: { readonly key: string; readonly image: HTMLCanvasElement } | null = null;
  readonly #baselines = new Map<string, number>();
  readonly #cards: CardPainter;
  readonly #cardOf: (card: WhiteboardCard) => BoardCard;

  constructor(
    context: CanvasRenderingContext2D,
    measure: MeasureText,
    pictures: Pick<PictureStore, "get" | "startDrawing" | "finishDrawing">,
    cards: {
      readonly cardOf: (card: WhiteboardCard) => BoardCard;
      /** A card can be drawn sharper than it was, in a drawing to come. */
      readonly onSharper: () => void;
    } = { cardOf: () => ({ status: "loading" }), onSharper: () => undefined },
  ) {
    this.#context = context;
    this.#measure = measure;
    this.#pictures = pictures;
    this.#cards = new CardPainter(context, measure, cards.onSharper);
    this.#cardOf = cards.cardOf;
  }

  forgetItem(id: string): void {
    this.#kept.delete(id);
    this.#cards.forget(id);
  }

  /** Lets go of what was drawn of cards that show something else by now. */
  keepCurrentCards(contentOf: (id: string) => BoardCardContent | null): void {
    this.#cards.keepCurrent(contentOf);
  }

  forgetCards(): void {
    this.#cards.clear();
  }

  /** Lays out every text again: the fonts arrived. */
  forgetText(): void {
    this.#baselines.clear();
    this.#cards.clear();
    for (const kept of this.#kept.values()) delete kept.text;
  }

  /** A new drawing of the whole board begins. */
  startDrawing(): void {
    this.#pictures.startDrawing();
    this.#cards.startDrawing();
  }

  /** All that shows is drawn. */
  finishDrawing(): void {
    this.#pictures.finishDrawing();
  }

  draw(item: WhiteboardItem, state: ItemState, paint: Paint, curve: ArrowCurve | null): void {
    if (item.type === "arrow") {
      if (curve !== null) this.#drawArrow(item.id, curve, paint, paint.theme.strokes[item.color]);
      return;
    }
    const [x, y, width, height] = state.box;
    const context = this.#context;
    // A stroke is as wide as its pen even where its points span nothing: a dot.
    const inked = item.type === "pen" ? item.width : 0;
    const size = (Math.max(width, height) + inked) * paint.zoom;
    if (size < (item.type === "pen" ? tinyStroke : tinySize)) {
      this.#drawTiny(item, state.box, paint);
      return;
    }
    context.save();
    context.translate(x, y);
    switch (item.type) {
      case "pen":
        context.fillStyle = paint.theme.strokes[item.color];
        context.fill(this.#strokePath(item, width, height));
        break;
      case "text":
        this.#drawHeading(item, state, paint);
        break;
      case "frame":
        this.#drawFrame(item, state, paint);
        break;
      case "sticky":
      case "shape":
        this.#drawTextBox(item, state, paint);
        break;
      case "picture":
        this.#drawPicture(item, state, paint);
        break;
      case "card": {
        const card = this.#cardOf(item);
        this.#drawBox(item.id, "rect", state, paint, {
          fill: card.status === "locked" ? paint.theme.lockedFill : paint.theme.cardFill,
          outline: paint.theme.cardOutline,
          radius: 12,
        });
        if (paint.zoom > 0.2) this.#cards.draw(item.id, state.box, card, paint);
        break;
      }
    }
    context.restore();
  }

  /** The text of an item as it is laid out now, for the text field to match. */
  textLayoutOf(item: WhiteboardItem, box: WhiteboardBox, look: WhiteboardLook): TextLayout | null {
    if (item.type === "sticky" || item.type === "shape") {
      const shape = item.type === "shape" ? item.shape : "";
      const key = `${look} ${shape} ${box[2]} ${box[3]} ${item.text}`;
      return this.#keptText(item.id, key, () => boxTextLayout(item, box, look, this.#measure));
    }
    if (item.type === "text") {
      const key = `${look} ${item.fontSize} ${item.text}`;
      return this.#keptText(item.id, key, () =>
        headingLayout(item.text, item.fontSize, look, this.#measure),
      );
    }
    return null;
  }

  #keptText(id: string, key: string, layOut: () => TextLayout): TextLayout {
    const kept = this.#keptFor(id);
    if (kept.text?.key !== key) kept.text = { key, layout: layOut() };
    return kept.text.layout;
  }

  #keptFor(id: string): Kept {
    let kept = this.#kept.get(id);
    if (kept === undefined) {
      kept = {};
      this.#kept.set(id, kept);
    }
    return kept;
  }

  #drawTiny(
    item: Exclude<WhiteboardItem, { type: "arrow" }>,
    [x, y, width, height]: WhiteboardBox,
    { theme }: Paint,
  ) {
    const context = this.#context;
    context.fillStyle =
      item.type === "pen"
        ? theme.strokes[item.color]
        : item.type === "text"
          ? theme.mutedText
          : item.type === "sticky"
            ? theme.fills[item.color]
            : theme.tinyShape;
    if (item.type === "pen") {
      const { width: pen } = item;
      context.fillRect(x - pen / 2, y - pen / 2, width + pen, height + pen);
      return;
    }
    context.fillRect(x, y, width, item.type === "text" ? height * 0.4 : height);
  }

  #drawArrow(id: string, curve: ArrowCurve, { look }: Paint, color: string) {
    const context = this.#context;
    context.strokeStyle = color;
    if (look === "clean") {
      context.lineWidth = 2;
      context.stroke(new Path2D(cleanArrow(curve)));
      return;
    }
    const [first, second] = sketchyArrow(curve, id);
    context.lineWidth = 1.7;
    context.stroke(new Path2D(first));
    context.lineWidth = 1.1;
    context.stroke(new Path2D(second));
  }

  #outline(
    id: string,
    shape: WhiteboardShape,
    width: number,
    height: number,
    radius: number,
    look: WhiteboardLook,
  ): ReadonlyArray<Path2D> {
    const key = `${look} ${shape} ${width} ${height} ${radius}`;
    const kept = this.#keptFor(id);
    if (kept.outline?.key !== key) {
      const paths =
        look === "clean"
          ? [cleanOutline(shape, width, height, radius)]
          : sketchyOutline(shape, width, height, id);
      kept.outline = { key, paths: paths.map((path) => new Path2D(path)) };
    }
    return kept.outline.paths;
  }

  /** The outline of an item filled, with its lines and shadow in the board's look. */
  #drawBox(
    id: string,
    shape: WhiteboardShape,
    { box: [, , width, height], lifted }: ItemState,
    { theme, look, zoom, pixelRatio }: Paint,
    drawn: { readonly fill: string; readonly outline: string | null; readonly radius: number },
  ) {
    const context = this.#context;
    const paths = this.#outline(id, shape, width, height, drawn.radius, look);
    const [first, second] = paths;
    if (first === undefined) return;
    if (lifted) {
      context.shadowColor = theme.liftedShadow;
      context.shadowBlur = 22 * zoom * pixelRatio;
      context.shadowOffsetY = 12 * zoom * pixelRatio;
    }
    context.fillStyle = drawn.fill;
    context.fill(first);
    context.shadowColor = "transparent";
    if (second !== undefined) {
      context.strokeStyle = theme.outline;
      context.lineWidth = 1.6;
      context.stroke(first);
      if (zoom > 0.3) {
        context.lineWidth = 0.9;
        context.stroke(second);
      }
    } else if (drawn.outline !== null) {
      context.strokeStyle = drawn.outline;
      context.lineWidth = drawn.outline === theme.outline ? 2 : 1;
      context.stroke(first);
    }
  }

  #drawTextBox(
    item: Extract<WhiteboardItem, { type: "sticky" | "shape" }>,
    state: ItemState,
    paint: Paint,
  ) {
    const context = this.#context;
    const [, , width, height] = state.box;
    if (item.type === "sticky") {
      if (!state.straight) {
        context.translate(width / 2, height / 2);
        context.rotate(stickyTilt(item.id));
        context.translate(-width / 2, -height / 2);
      }
      if (paint.look === "clean" && !state.lifted && paint.zoom > 0.2) {
        this.#drawShadow(width, height, paint);
      }
    }
    this.#drawBox(item.id, item.type === "shape" ? item.shape : "rect", state, paint, {
      fill: paint.theme.fills[item.color],
      outline: item.type === "shape" ? paint.theme.outline : null,
      radius: item.type === "sticky" ? 4 : 10,
    });
    if (state.hidesText || item.text === "") return;
    const layout = this.textLayoutOf(item, state.box, paint.look);
    if (layout === null) return;
    const color = paint.theme.textOnFills[item.color];
    if (item.type === "sticky") {
      this.#drawLines(layout, color, paint, boxTextPadding, boxTextPadding, height);
      return;
    }
    const top = Math.max(0, (height - layout.lines.length * layout.lineHeight) / 2);
    context.textAlign = "center";
    this.#drawLines(layout, color, paint, width / 2, top, height);
    context.textAlign = "left";
  }

  /**
   * The soft edge under a sticky. Blurring for each sticky at each redraw
   * would be slow, so it is drawn once and stretched.
   */
  #drawShadow(width: number, height: number, { theme }: Paint) {
    const margin = 24;
    const scale = 2;
    if (this.#shadow?.key !== theme.shadow) {
      const image = document.createElement("canvas");
      image.width = (shadowSize + 2 * margin) * scale;
      image.height = image.width;
      // Kept in memory, not on the GPU: Android's emulator loses what was painted around a
      // picture that comes from another canvas on the GPU.
      const context = image.getContext("2d", { willReadFrequently: true });
      if (context === null) return;
      context.scale(scale, scale);
      // 6px down, 12px of blur, 6px smaller on each side: only the lower edge shows.
      const away = 2 * (shadowSize + 2 * margin);
      context.shadowColor = theme.shadow;
      context.shadowBlur = 12 * scale;
      context.shadowOffsetX = away * scale;
      context.shadowOffsetY = 6 * scale;
      context.fillStyle = "#000";
      context.fillRect(margin + 6 - away, margin + 6, shadowSize - 12, shadowSize - 12);
      this.#shadow = { key: theme.shadow, image };
    }
    const across = width / shadowSize;
    const down = height / shadowSize;
    this.#context.drawImage(
      this.#shadow.image,
      -margin * across,
      -margin * down,
      (shadowSize + 2 * margin) * across,
      (shadowSize + 2 * margin) * down,
    );
  }

  /** Draws lines from `top`, those that would leave the box at `bottom` left out. */
  #drawLines(
    { lines, size, lineHeight, font }: TextLayout,
    color: string,
    paint: Paint,
    x: number,
    top: number,
    bottom: number,
  ) {
    if (size * paint.zoom < smallestText) return;
    const context = this.#context;
    const isRough = isRoughAt(paint, size);
    context.font = cssFont(font, size);
    context.letterSpacing = `${font.spacing * size}px`;
    context.fillStyle = color;
    const baseline = top + this.#baselineOf(font) * size + (lineHeight - size) / 2;
    lines.forEach((line, index) => {
      const at = index * lineHeight;
      if (line !== "" && top + at + lineHeight <= bottom + 1) {
        if (isRough) drawRoughText(context, line, size, x, baseline + at);
        else context.fillText(line, x, baseline + at);
      }
    });
  }

  /**
   * From the top of a line as tall as its size to its baseline, as a share
   * of the size: where a browser puts text in a line box.
   */
  #baselineOf(font: BoardFont): number {
    const known = this.#baselines.get(font.family);
    if (known !== undefined) return known;
    const context = this.#context;
    context.save();
    context.font = cssFont(font, 100);
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } =
      context.measureText("x");
    context.restore();
    const baseline = (100 - (ascent + descent)) / 200 + ascent / 100;
    this.#baselines.set(font.family, baseline);
    return baseline;
  }

  #drawHeading(
    item: Extract<WhiteboardItem, { type: "text" }>,
    { box, hidesText }: ItemState,
    paint: Paint,
  ) {
    if (hidesText) return;
    const { theme, look } = paint;
    const [, , width, height] = item.box;
    // While its size is dragged the whole text grows with it, breaks and all.
    this.#context.scale(box[2] / (width || 1), box[3] / (height || 1));
    const layout = this.textLayoutOf(item, item.box, look);
    if (layout !== null) this.#drawLines(layout, theme.texts[item.color], paint, 0, 0, Infinity);
  }

  #drawFrame(item: Extract<WhiteboardItem, { type: "frame" }>, state: ItemState, paint: Paint) {
    const { theme, look, zoom } = paint;
    const context = this.#context;
    this.#drawBox(item.id, "rect", { ...state, lifted: false }, paint, {
      fill: item.color === "white" ? theme.frameFill : `${theme.fills[item.color]}66`,
      outline: theme.frameOutline,
      radius: 8,
    });
    if (state.hidesText) return;
    const font = frameTitleFonts[look];
    const size = frameTitleFontSize(zoom);
    const isUntitled = item.text.trim() === "";
    const title = oneLine(
      isUntitled ? untitledFrame : item.text,
      state.box[2],
      size,
      font,
      this.#measure,
    );
    context.font = cssFont(font, size);
    context.letterSpacing = "0px";
    context.fillStyle = isUntitled ? theme.mutedText : theme.texts.ink;
    const line = frameTitleHeight(zoom);
    const baseline = this.#baselineOf(font) * size + (line - size) / 2;
    context.fillText(title, 0, baseline - line - frameTitleGap);
  }

  #drawPicture(item: Extract<WhiteboardItem, { type: "picture" }>, state: ItemState, paint: Paint) {
    const { theme, look, zoom } = paint;
    const context = this.#context;
    const [, , width, height] = state.box;
    const picture = this.#pictures.get(item.assetId);
    const outline = this.#outline(item.id, "rect", width, height, 6, look);
    if (picture.status === "ready") {
      context.save();
      if (state.lifted) this.#drawBox(item.id, "rect", state, paint, blankPicture(theme));
      context.clip(outline[0]!);
      context.drawImage(picture.image, 0, 0, width, height);
      context.restore();
    } else {
      this.#drawBox(item.id, "rect", state, paint, blankPicture(theme));
      if (picture.status === "failed" && zoom * Math.min(width, height) > 60) {
        context.fillStyle = theme.mutedText;
        context.font = cssFont(frameTitleFonts.clean, 13);
        context.letterSpacing = "0px";
        context.textAlign = "center";
        context.fillText("Picture not available", width / 2, height / 2 + 4, width - 16);
        context.textAlign = "left";
      }
    }
    if (look === "sketchy") {
      context.strokeStyle = theme.outline;
      context.lineWidth = 1.6;
      context.stroke(outline[0]!);
    }
  }

  #strokePath(
    item: Extract<WhiteboardItem, { type: "pen" }>,
    width: number,
    height: number,
  ): Path2D {
    const key = `${width} ${height} ${item.width}`;
    const known = this.#strokes.get(item.points);
    if (known?.key === key) return known.path;
    const path = new Path2D(strokeOutline(pointsInBox(item.points, width, height), item.width));
    this.#strokes.set(item.points, { key, path });
    return path;
  }
}

const blankPicture = (theme: BoardTheme) => ({
  fill: theme.placeholder,
  outline: theme.cardOutline,
  radius: 6,
});
