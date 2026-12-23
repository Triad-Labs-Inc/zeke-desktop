import type { WhiteboardPoint } from "@zeke/shared/whiteboard";

/** A picture the host stored for this board. */
export interface BoardUploadedPicture {
  /** The id a picture item keeps: one of the document's own images. */
  readonly assetId: string;
  /** Its size in pixels, which decides its shape on the board. */
  readonly width: number;
  readonly height: number;
}

/** What the host does for a board's pictures. */
export interface BoardPictureHost {
  /**
   * An address an `<img>` can load. Rejects when the picture is gone or
   * out of reach; it is asked for again when the picture is next shown.
   */
  readonly resolve: (assetId: string) => Promise<string>;
  /**
   * Stores a picture someone picked, dropped or pasted. `null` when it was
   * refused, once the host has said why. Without it none can be added.
   */
  readonly upload?: (file: File) => Promise<BoardUploadedPicture | null>;
}

export type PictureState =
  | { readonly status: "ready"; readonly image: CanvasImageSource }
  | { readonly status: "loading" }
  | { readonly status: "failed" };

type Kept =
  | { readonly status: "ready"; readonly image: HTMLImageElement }
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly retryAt: number };

/** The most pictures kept that no longer show; those shown longest ago go first. */
const maxKept = 200;
const retryMs = 15_000;

const loadImage = async (address: string): Promise<HTMLImageElement> => {
  const image = new Image();
  image.decoding = "async";
  image.src = address;
  await image.decode();
  return image;
};

/** Loads the pictures that are drawn, and only those. */
export class PictureStore {
  readonly #kept = new Map<string, Kept>();
  readonly #onLoad: () => void;
  readonly #load: (address: string) => Promise<HTMLImageElement>;
  /** The drawing each picture was last asked for in. */
  readonly #shownIn = new Map<string, number>();
  #drawing = 0;
  #host: BoardPictureHost | null = null;

  constructor(onLoad: () => void, load = loadImage) {
    this.#onLoad = onLoad;
    this.#load = load;
  }

  setHost(host: BoardPictureHost | null): void {
    this.#host = host;
  }

  /** A new drawing of the board begins. */
  startDrawing(): void {
    this.#drawing += 1;
  }

  /** The drawing is done: past {@link maxKept}, pictures it did not show are let go of. */
  finishDrawing(): void {
    for (const id of this.#kept.keys()) {
      // Those still showing stay, however many: letting one go would load it again at once.
      if (this.#kept.size <= maxKept || this.#shownIn.get(id) === this.#drawing) return;
      this.#kept.delete(id);
      this.#shownIn.delete(id);
    }
  }

  get(assetId: string): PictureState {
    const kept = this.#kept.get(assetId);
    if (kept !== undefined && (kept.status !== "failed" || kept.retryAt > performance.now())) {
      this.#keep(assetId, kept);
      return kept;
    }
    const host = this.#host;
    if (host === null) return { status: "loading" };
    const pending: Kept = { status: "loading" };
    this.#keep(assetId, pending);
    void host
      .resolve(assetId)
      .then(this.#load)
      .then(
        (image): Kept => ({ status: "ready", image }),
        (): Kept => ({ status: "failed", retryAt: performance.now() + retryMs }),
      )
      .then((next) => {
        // Forgotten meanwhile, and perhaps asked for anew.
        if (this.#kept.get(assetId) !== pending) return;
        this.#kept.set(assetId, next);
        this.#onLoad();
      });
    return { status: "loading" };
  }

  clear(): void {
    this.#kept.clear();
    this.#shownIn.clear();
  }

  /** Keeps a picture that is being drawn as the last: a Map keeps its order, so the first is the one longest unused. */
  #keep(assetId: string, picture: Kept) {
    this.#kept.delete(assetId);
    this.#kept.set(assetId, picture);
    this.#shownIn.set(assetId, this.#drawing);
  }
}

const longestSide = 480;

/** The box of a picture just added with its middle at `at`: its own shape, at a calm size. */
export const newPictureBox = (
  { width, height }: { readonly width: number; readonly height: number },
  [x, y]: WhiteboardPoint,
): readonly [number, number, number, number] => {
  const isSized = width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height);
  const [w, h] = isSized ? [width, height] : [longestSide, longestSide * 0.75];
  const scale = Math.min(1, longestSide / Math.max(w, h));
  const [shownWidth, shownHeight] = [Math.max(24, w * scale), Math.max(24, h * scale)];
  return [x - shownWidth / 2, y - shownHeight / 2, shownWidth, shownHeight];
};
