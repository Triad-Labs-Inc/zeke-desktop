import type { Bounds } from "./geometry.ts";

/** Something with a place, as {@link SpatialGrid} keeps it. */
export interface Placed {
  readonly bounds: Bounds;
}

const cellSize = 512;
/** An item over more cells than this is kept in a list of its own. */
const maxCellsPerItem = 64;
const cellsPerRow = 1 << 20;

const cellAt = (value: number) => Math.floor(value / cellSize);

const cellCount = (bounds: Bounds) =>
  (cellAt(bounds.right) - cellAt(bounds.left) + 1) *
  (cellAt(bounds.bottom) - cellAt(bounds.top) + 1);

/**
 * The board's items by the squares they touch, so finding what is under a
 * point looks at a handful of items, not at all of them.
 */
export class SpatialGrid<Item extends Placed> {
  readonly #cells = new Map<number, Set<Item>>();
  readonly #large = new Set<Item>();
  /** The bounds each item was put in with: its own may have changed since. */
  readonly #placed = new Map<Item, Bounds>();

  get size(): number {
    return this.#placed.size;
  }

  add(item: Item): void {
    this.delete(item);
    this.#placed.set(item, item.bounds);
    if (cellCount(item.bounds) > maxCellsPerItem) {
      this.#large.add(item);
      return;
    }
    for (const key of this.#keys(item.bounds)) {
      const cell = this.#cells.get(key);
      if (cell === undefined) this.#cells.set(key, new Set([item]));
      else cell.add(item);
    }
  }

  delete(item: Item): void {
    const bounds = this.#placed.get(item);
    if (bounds === undefined) return;
    this.#placed.delete(item);
    if (this.#large.delete(item)) return;
    for (const key of this.#keys(bounds)) {
      const cell = this.#cells.get(key);
      if (cell === undefined) continue;
      cell.delete(item);
      if (cell.size === 0) this.#cells.delete(key);
    }
  }

  /** Whether an area is so large that looking at every item is quicker. */
  coversMost(bounds: Bounds): boolean {
    return cellCount(bounds) > this.#cells.size;
  }

  /** The items whose squares `bounds` touches, each once, in no order: check their own bounds. */
  near(bounds: Bounds): Set<Item> {
    const found = new Set(this.#large);
    for (const key of this.#keys(bounds)) {
      const cell = this.#cells.get(key);
      if (cell !== undefined) for (const item of cell) found.add(item);
    }
    return found;
  }

  *#keys(bounds: Bounds): Generator<number> {
    const lastRow = cellAt(bounds.bottom);
    const lastColumn = cellAt(bounds.right);
    for (let row = cellAt(bounds.top); row <= lastRow; row += 1) {
      for (let column = cellAt(bounds.left); column <= lastColumn; column += 1) {
        yield row * cellsPerRow + column;
      }
    }
  }
}
