import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { whiteboardMaxItems, whiteboardSizeWarningShare } from "@zeke/shared/whiteboard";
import * as Y from "yjs";

export interface BoardFullness {
  /** How much of the board's room is used, 0 to 1: of its bytes or its items, whichever is more. */
  readonly share: number;
  readonly level: "roomy" | "nearly-full" | "full";
}

const levelOf = (share: number): BoardFullness["level"] =>
  share >= 1 ? "full" : share >= whiteboardSizeWarningShare ? "nearly-full" : "roomy";

/**
 * The bytes a board may fill by adding to it. The rest stays free: moving,
 * restyling and even deleting grow a document a little, and one past
 * `docMaxEncodedBytes` can no longer be edited by anyone.
 */
export const boardCapacityBytes = docMaxEncodedBytes - 30_000;

/** The bytes changes to what is there may use as well: all but what a delete needs. */
const changeCapacityBytes = docMaxEncodedBytes - 5_000;

/** How soon after an edit the board is weighed again, at the earliest. */
const weighAgainMs = 5_000;

/**
 * The bytes the server would keep of `ydoc`. The window's own copy holds on
 * to deleted content for undo, so by itself it only ever grows.
 */
export const storedBytesOf = (ydoc: Y.Doc): number => {
  const stored = new Y.Doc({ gc: true });
  Y.applyUpdate(stored, Y.encodeStateAsUpdate(ydoc));
  const bytes = Y.encodeStateAsUpdate(stored).byteLength;
  stored.destroy();
  return bytes;
};

/**
 * Follows how large the board's document is. Weighing it takes tens of
 * milliseconds on a large board, so between weighings the size of each edit
 * is added instead, which is always at least as much.
 */
export class FullnessGauge {
  readonly #ydoc: Y.Doc;
  readonly #countItems: () => number;
  readonly #onChange: () => void;
  #bytes: number;
  #edited = 0;
  #weighedItems: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #told: BoardFullness;

  constructor(ydoc: Y.Doc, countItems: () => number, onChange: () => void) {
    this.#ydoc = ydoc;
    this.#countItems = countItems;
    this.#onChange = onChange;
    this.#bytes = storedBytesOf(ydoc);
    this.#weighedItems = countItems();
    this.#told = this.#measure();
    ydoc.on("update", this.#onUpdate);
  }

  get current(): BoardFullness {
    return this.#told;
  }

  destroy(): void {
    clearTimeout(this.#timer);
    this.#ydoc.off("update", this.#onUpdate);
  }

  /** Whether the document has room for `more` bytes; weighs the board when it may not. */
  hasRoom(more: number): boolean {
    return this.#fits(more, boardCapacityBytes);
  }

  /** {@link hasRoom} for a change to items already there, which may use the part kept free. */
  hasRoomToChange(more: number): boolean {
    return this.#fits(more, changeCapacityBytes);
  }

  #fits(more: number, capacity: number): boolean {
    const fits = () => this.#bytes + this.#edited + more <= capacity;
    if (!fits() && this.#edited > 0) this.#weigh();
    return fits();
  }

  #measure(): BoardFullness {
    const share = Math.max(
      (this.#bytes + this.#edited) / boardCapacityBytes,
      this.#countItems() / whiteboardMaxItems,
    );
    // In whole percent, so a listener is not called for every letter typed.
    return { share: Math.min(1, Math.floor(share * 100) / 100), level: levelOf(share) };
  }

  #weigh() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#bytes = storedBytesOf(this.#ydoc);
    this.#weighedItems = this.#countItems();
    this.#edited = 0;
    this.#tell(this.#measure());
  }

  #tell(next: BoardFullness) {
    if (next.level === this.#told.level && next.share === this.#told.share) return;
    this.#told = next;
    this.#onChange();
  }

  readonly #onUpdate = (update: Uint8Array) => {
    this.#edited += update.byteLength;
    const next = this.#measure();
    // Room made by deleting shows only on the scale.
    const mayHaveShrunk =
      next.level === "full" ||
      (next.level === "nearly-full" && this.#countItems() < this.#weighedItems);
    if (next.level === this.#told.level) {
      this.#tell(next);
      if (!mayHaveShrunk) return;
    }
    // The sum may be too high: a new level is told only once it is weighed.
    this.#timer ??= setTimeout(() => this.#weigh(), weighAgainMs);
  };
}
