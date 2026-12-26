import type { WhiteboardBox } from "@zeke/shared/whiteboard";
import { boardThemes, type BoardThemeName } from "./boardTheme.ts";
import { cardFont, type CardLayout, cardLayout, placeholderBars } from "./cardLayout.ts";
import { type BoardCard, type BoardCardContent, cardWords } from "./cards.ts";
import type { Paint } from "./itemPainter.ts";
import { drawRoughText, isRoughAt } from "./roughText.ts";
import { SharpPictures } from "./sharpPictures.ts";
import { cssFont, type MeasureText, oneLine } from "./textLayout.ts";

/** A title smaller than this on the screen is drawn as a bar. */
const smallestTitle = 6;
const titleSize = 15;

interface Laid {
  readonly key: string;
  readonly content: BoardCardContent;
  readonly layout: CardLayout;
  readonly paths: ReadonlyArray<Path2D>;
}

/** Draws what is inside a card's outline, laid out anew only when it, its size or the look changed. */
export class CardPainter {
  readonly #context: CanvasRenderingContext2D;
  readonly #measure: MeasureText;
  readonly #pictures: SharpPictures;
  readonly #laid = new Map<string, Laid>();

  constructor(context: CanvasRenderingContext2D, measure: MeasureText, onSharper: () => void) {
    this.#context = context;
    this.#measure = measure;
    this.#pictures = new SharpPictures(onSharper);
  }

  startDrawing(): void {
    this.#pictures.startDrawing();
  }

  /**
   * Lets go of what was drawn of cards that show something else by now:
   * those off the screen too, whose next drawing may never come.
   */
  keepCurrent(contentOf: (id: string) => BoardCardContent | null): void {
    for (const [id, { content }] of this.#laid) {
      const now = contentOf(id);
      if (now !== content) this.forget(id, now);
    }
  }

  /** Lets go of what was drawn of card `id`, but the picture that `next` still shows. */
  forget(id: string, next: BoardCardContent | null = null): void {
    const was = this.#laid.get(id)?.layout.picture?.picture;
    this.#laid.delete(id);
    const isSame = next?.body.kind === "picture" && next.body.picture === was;
    if (was !== undefined && !isSame) this.#pictures.forget(was);
  }

  /** Lets go of everything drawn from what the cards showed. */
  clear(): void {
    this.#laid.clear();
    this.#pictures.clear();
  }

  draw(id: string, box: WhiteboardBox, card: BoardCard, paint: Paint): void {
    const [, , width, height] = box;
    if (card.status !== "ready") this.forget(id);
    if (card.status === "locked" || card.status === "failed") {
      this.#drawWords(card.status, width, height, paint);
    } else if (
      card.status === "loading" ||
      card.status === "blank" ||
      paint.zoom * titleSize < smallestTitle
    ) {
      this.#drawBars(width, height, paint);
    } else {
      this.#drawContent(this.#layoutOf(id, card.content, width, height, paint), paint);
    }
  }

  #layoutOf(
    id: string,
    content: BoardCardContent,
    width: number,
    height: number,
    { theme, look }: Paint,
  ): Laid {
    const themeName: BoardThemeName = theme === boardThemes.dark ? "dark" : "light";
    const key = `${themeName} ${look} ${width} ${height}`;
    const known = this.#laid.get(id);
    if (known?.key === key && known.content === content) return known;
    this.forget(id, content);
    const measure = this.#measure;
    const laid = cardLayout(content, width, height, { look, theme, themeName, measure });
    const layout: CardLayout = {
      ...laid,
      texts: laid.texts.map((text) => ({
        ...text,
        text:
          text.width === undefined
            ? text.text
            : oneLine(text.text, text.width, text.size, cardFont(look, text.weight), measure),
      })),
    };
    const next = {
      key,
      content,
      layout,
      paths: layout.shapes.map(({ path }) => new Path2D(path)),
    };
    this.#laid.set(id, next);
    return next;
  }

  #drawContent({ layout, paths }: Laid, paint: Paint) {
    const context = this.#context;
    const { picture } = layout;
    if (picture !== null) {
      this.#pictures.draw(context, picture.picture, picture, paint.zoom * paint.pixelRatio);
    }
    this.#drawShapes(layout, paths);
    for (const { text, x, y, size, weight, color, align } of layout.texts) {
      if (text === "") continue;
      context.font = cssFont(cardFont(paint.look, weight), size);
      context.letterSpacing = "0px";
      context.fillStyle = color;
      context.textAlign = align;
      if (isRoughAt(paint, size)) drawRoughText(context, text, size, x, y);
      else context.fillText(text, x, y);
    }
    context.textAlign = "left";
  }

  #drawShapes({ shapes }: Pick<CardLayout, "shapes">, paths: ReadonlyArray<Path2D>) {
    const context = this.#context;
    shapes.forEach(({ fill, stroke, width, alpha, place }, index) => {
      const path = paths[index]!;
      context.save();
      if (place !== undefined) {
        context.translate(place.x, place.y);
        context.scale(place.scale, place.scale);
      }
      if (alpha !== undefined) context.globalAlpha = alpha;
      if (fill !== undefined) {
        context.fillStyle = fill;
        context.fill(path);
      }
      if (stroke !== undefined) {
        context.strokeStyle = stroke;
        context.lineWidth = width ?? 1;
        context.stroke(path);
      }
      context.restore();
    });
  }

  #drawBars(width: number, height: number, { theme }: Paint) {
    const context = this.#context;
    context.fillStyle = theme.placeholder;
    const title = Math.max(0, (width - 34) * 0.45);
    if (height > 36) context.fillRect(17, 20, title, 9);
    const area = { left: 17, top: 46, right: width - 17, bottom: height - 12 };
    const shapes = placeholderBars(area, theme);
    this.#drawShapes(
      { shapes },
      shapes.map(({ path }) => new Path2D(path)),
    );
  }

  /** A card with nothing to show: its words, under a lock when it is locked. */
  #drawWords(status: "locked" | "failed", width: number, height: number, paint: Paint) {
    const { theme, look, zoom } = paint;
    const context = this.#context;
    const size = 15;
    const font = cardFont(look, 500);
    const words = cardWords[status];
    const hasWords =
      zoom * size >= smallestTitle &&
      this.#measure(words, font, size) * size <= width - 16 &&
      height >= 30;
    const hasLock = status === "locked" && width >= 24 && height >= (hasWords ? 76 : 28);
    const middle = height / 2;
    if (hasLock) {
      context.save();
      context.translate(width / 2, middle - (hasWords ? 18 : 0));
      context.strokeStyle = theme.mutedText;
      context.lineWidth = 1.7;
      context.stroke(new Path2D("M-7 -1.5h14v10h-14zM-4 -1.500v-3.500a4 4 0 0 1 8 0v3.500"));
      context.restore();
    }
    if (!hasWords) return;
    context.font = cssFont(font, size);
    context.letterSpacing = "0px";
    context.fillStyle = theme.mutedText;
    context.textAlign = "center";
    context.fillText(words, width / 2, middle + (hasLock ? 23 : 5));
    context.textAlign = "left";
  }
}
