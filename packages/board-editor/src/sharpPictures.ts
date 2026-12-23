import type { BoardCardPicture } from "./cards.ts";
import type { Bounds } from "./geometry.ts";

/** The most pixels kept of drawn pictures, about 100 MB. */
const maxPixels = 24_000_000;
const smallestSide = 160;
const largestSide = 2_560;

interface Drawn {
  readonly canvas: HTMLCanvasElement;
  drawing: number;
  /** The widest it was asked for in `drawing`, and in the drawing before. */
  widest: number;
  widestBefore: number;
}

const pixelsOf = ({ canvas }: Drawn) => canvas.width * canvas.height;

/** How many pixels wide a picture shown `pixels` wide is drawn: in steps, so a zoom draws it few times. */
export const drawnWidth = (pixels: number): number => {
  const steps = Math.ceil(Math.log2(Math.max(1, pixels / smallestSide)) * 2);
  return Math.min(largestSide, Math.round(smallestSide * 2 ** (steps / 2)));
};

/**
 * Whether the page runs on Android, whose emulator loses what was painted around a picture that
 * comes from another canvas on the GPU: there these are kept in memory.
 */
const isAndroid = () => /Android/.test(navigator.userAgent);

/**
 * Pictures made of lines (a deck's slide), drawn once at the size they show
 * and then only copied: drawing fifty slides anew for each frame of a pan
 * would be slow. One is drawn per frame; until its turn a picture shows as
 * it was drawn before. Several cards may show one slide at different sizes:
 * it is drawn once, for the largest of them.
 */
export class SharpPictures {
  readonly #drawn = new Map<BoardCardPicture, Drawn>();
  readonly #onSharper: () => void;
  #drawing = 0;
  #hasDrawn = false;
  #isWaiting = false;

  constructor(onSharper: () => void) {
    this.#onSharper = onSharper;
  }

  startDrawing(): void {
    this.#drawing += 1;
    this.#hasDrawn = false;
    this.#isWaiting = false;
  }

  forget(picture: BoardCardPicture): void {
    this.#drawn.delete(picture);
  }

  clear(): void {
    this.#drawn.clear();
  }

  draw(
    context: CanvasRenderingContext2D,
    picture: BoardCardPicture,
    { left, top, right, bottom }: Bounds,
    scale: number,
  ): void {
    let wanted = drawnWidth((right - left) * scale);
    let known = this.#drawn.get(picture);
    if (known !== undefined) {
      if (known.drawing !== this.#drawing) {
        known.widestBefore = known.drawing === this.#drawing - 1 ? known.widest : 0;
        known.widest = 0;
        known.drawing = this.#drawing;
      }
      known.widest = Math.max(known.widest, wanted);
      wanted = Math.max(known.widest, known.widestBefore);
    }
    if (known?.canvas.width !== wanted) {
      if (this.#hasDrawn) this.#drawLater();
      else {
        this.#hasDrawn = true;
        known = this.#drawAt(picture, wanted, known) ?? known;
      }
    }
    if (known === undefined) return;
    // Used last: a Map keeps its order, so the first is the one longest unused.
    this.#drawn.delete(picture);
    this.#drawn.set(picture, known);
    context.drawImage(known.canvas, left, top, right - left, bottom - top);
  }

  #drawLater() {
    if (this.#isWaiting) return;
    this.#isWaiting = true;
    this.#onSharper();
  }

  #drawAt(
    picture: BoardCardPicture,
    width: number,
    { widest, widestBefore }: Pick<Drawn, "widest" | "widestBefore"> = {
      widest: width,
      widestBefore: 0,
    },
  ): Drawn | undefined {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = Math.max(1, Math.round((width * picture.height) / picture.width));
    const context = canvas.getContext("2d", { willReadFrequently: isAndroid() });
    if (context === null) return undefined;
    context.drawImage(picture.image, 0, 0, canvas.width, canvas.height);
    const drawn = { canvas, drawing: this.#drawing, widest, widestBefore };
    this.#drawn.set(picture, drawn);
    this.#trim();
    return drawn;
  }

  #trim() {
    let pixels = [...this.#drawn.values()].reduce((sum, drawn) => sum + pixelsOf(drawn), 0);
    for (const [picture, drawn] of this.#drawn) {
      if (pixels <= maxPixels) return;
      // What shows stays, or it would be drawn again at once.
      if (drawn.drawing >= this.#drawing - 1) continue;
      this.#drawn.delete(picture);
      pixels -= pixelsOf(drawn);
    }
  }
}
