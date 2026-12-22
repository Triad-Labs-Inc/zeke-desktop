import {
  compareWhiteboardOrder,
  readWhiteboardItem,
  whiteboardFormatVersionKey,
  whiteboardLookKey,
  whiteboardRootNames,
} from "@zeke/doc-format/whiteboardEditing";
import { docKindFormatVersions } from "@zeke/shared/docRules";
import {
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardLooks,
  whiteboardMaxItems,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { arrowBounds, type ArrowCurve, arrowCurveOf, type ArrowTarget } from "./arrowCurve.ts";
import { type Bounds, boundsAround, boundsOfBox, intersects } from "./geometry.ts";
import { SpatialGrid } from "./spatialGrid.ts";

/** One item as the canvas holds it. */
export interface BoardEntry {
  readonly id: string;
  /** As stored: an arrow's end may name an item that is gone (`BoardModel.curveOf`). */
  readonly item: WhiteboardItem;
  readonly bounds: Bounds;
  /** Its place from back to front, counted from 0. */
  readonly rank: number;
}

type MutableEntry = { -readonly [Key in keyof BoardEntry]: BoardEntry[Key] };

export interface BoardItemChange {
  readonly id: string;
  readonly before: WhiteboardItem | null;
  readonly after: WhiteboardItem | null;
}

export interface BoardChange {
  readonly items: ReadonlyArray<BoardItemChange>;
  /** Made in this window, by whatever origin. */
  readonly local: boolean;
}

/** A change of more items than this sorts the board anew rather than placing each. */
const fewChanges = 64;

/** An outline an arrow stops at; `null` for an item none can touch. */
const arrowTargetOf = (item: WhiteboardItem): ArrowTarget | null =>
  item.type === "arrow"
    ? null
    : { box: item.box, shape: item.type === "shape" ? item.shape : "rect" };

/**
 * The board's items, read from the document once and then only where it
 * changes: a changed item costs its own reading, whatever the board holds.
 * Items the reader does not know are left out and never written to.
 */
export class BoardModel {
  readonly #ydoc: Y.Doc;
  readonly #items: Y.Map<unknown>;
  readonly #meta: Y.Map<unknown>;
  readonly #entries = new Map<string, MutableEntry>();
  readonly #grid = new SpatialGrid<MutableEntry>();
  readonly #frames = new Set<MutableEntry>();
  readonly #cards = new Set<MutableEntry>();
  /** For each item, the arrows whose ends name it, whether or not the board holds it. */
  readonly #arrowsAt = new Map<string, Set<string>>();
  readonly #listeners = new Set<(change: BoardChange) => void>();
  #ordered: Array<MutableEntry> = [];
  /** Items past the limit, which no client shows; almost always empty. */
  #beyondLimit: Array<WhiteboardItem> = [];
  #reads = 0;
  #version = 0;

  constructor(ydoc: Y.Doc) {
    this.#ydoc = ydoc;
    this.#items = ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.#meta = ydoc.getMap<unknown>(whiteboardRootNames.meta);
    this.#readAll();
    this.#items.observeDeep(this.#onItems);
    this.#meta.observe(this.#onMeta);
  }

  destroy(): void {
    this.#items.unobserveDeep(this.#onItems);
    this.#meta.unobserve(this.#onMeta);
    this.#listeners.clear();
  }

  subscribe(listener: (change: BoardChange) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  get look(): WhiteboardLook {
    const stored = this.#meta.get(whiteboardLookKey);
    return whiteboardLooks.find((look) => look === stored) ?? "clean";
  }

  /** Whether the board was written by an app newer than this one: then it is only shown. */
  get isNewerFormat(): boolean {
    const known = docKindFormatVersions.whiteboard;
    for (const [key, value] of this.#meta.entries()) {
      const version = Number(/^formatVersion\.([1-9][0-9]{0,8})$/.exec(key)?.[1] ?? Number.NaN);
      if (value === true && version > known && key === whiteboardFormatVersionKey(version)) {
        return true;
      }
    }
    return false;
  }

  get size(): number {
    return this.#ordered.length;
  }

  /** How many items the document stores, those that do not read included: what the limit counts. */
  get storedCount(): number {
    return this.#items.size;
  }

  /** Changes with every change of the items. */
  get version(): number {
    return this.#version;
  }

  /** How many items were read from the document so far. */
  get readCount(): number {
    return this.#reads;
  }

  /** Back to front. */
  get ordered(): ReadonlyArray<BoardEntry> {
    return this.#ordered;
  }

  get frames(): ReadonlySet<BoardEntry> {
    return this.#frames;
  }

  get cards(): ReadonlySet<BoardEntry> {
    return this.#cards;
  }

  get(id: string): BoardEntry | undefined {
    return this.#entries.get(id);
  }

  item(id: string): WhiteboardItem | null {
    return this.#entries.get(id)?.item ?? null;
  }

  arrowsAt(id: string): ReadonlySet<string> {
    return this.#arrowsAt.get(id) ?? noIds;
  }

  readonly targetOf = (id: string): ArrowTarget | null => {
    const item = this.item(id);
    return item === null ? null : arrowTargetOf(item);
  };

  curveOf(arrow: Extract<WhiteboardItem, { type: "arrow" }>): ArrowCurve {
    return arrowCurveOf(arrow, this.targetOf);
  }

  /** The items whose bounds touch `area`, back to front. */
  within(area: Bounds): Array<BoardEntry> {
    if (this.#grid.coversMost(area)) {
      return this.#ordered.filter((entry) => intersects(entry.bounds, area));
    }
    const found: Array<BoardEntry> = [];
    for (const entry of this.#grid.near(area)) {
      if (intersects(entry.bounds, area)) found.push(entry);
    }
    return found.toSorted((a, b) => a.rank - b.rank);
  }

  /** The bounds of `ids`, or of every item; `null` when there is none. */
  boundsOf(ids?: Iterable<string>): Bounds | null {
    if (ids === undefined) return boundsAround(this.#ordered.map((entry) => entry.bounds));
    const all: Array<Bounds> = [];
    for (const id of ids) {
      const entry = this.#entries.get(id);
      if (entry !== undefined) all.push(entry.bounds);
    }
    return boundsAround(all);
  }

  #readAll() {
    const read: Array<WhiteboardItem> = [];
    for (const id of this.#items.keys()) {
      const item = this.#read(id);
      if (item !== null) read.push(item);
    }
    this.#place(read);
  }

  #read(id: string): WhiteboardItem | null {
    this.#reads += 1;
    return readWhiteboardItem(id, this.#items.get(id));
  }

  /** Makes `items`, in any order, the whole board. */
  #place(all: ReadonlyArray<WhiteboardItem>) {
    const items = all.toSorted(compareWhiteboardOrder);
    this.#beyondLimit = items.splice(whiteboardMaxItems);
    const kept = new Set(items.map((item) => item.id));
    for (const entry of this.#ordered) if (!kept.has(entry.id)) this.#drop(entry);
    this.#ordered = items.map((item) => {
      const known = this.#entries.get(item.id);
      return known?.item === item ? known : this.#put(item);
    });
    this.#countRanks(0);
    // An arrow's bounds need the items at its ends, so they come last.
    for (const entry of this.#ordered) if (entry.item.type === "arrow") this.#measure(entry);
  }

  #countRanks(from: number) {
    for (let rank = from; rank < this.#ordered.length; rank += 1) this.#ordered[rank]!.rank = rank;
  }

  /** The entry of `item`, new or updated, in every index but the order. */
  #put(item: WhiteboardItem): MutableEntry {
    const known = this.#entries.get(item.id);
    if (known !== undefined) this.#unlink(known);
    const entry = known ?? { id: item.id, item, bounds: noBounds, rank: 0 };
    entry.item = item;
    this.#entries.set(item.id, entry);
    if (item.type === "arrow") {
      for (const { itemId } of [item.from, item.to]) {
        if (itemId === null) continue;
        const arrows = this.#arrowsAt.get(itemId);
        if (arrows === undefined) this.#arrowsAt.set(itemId, new Set([item.id]));
        else arrows.add(item.id);
      }
    }
    if (item.type === "frame") this.#frames.add(entry);
    if (item.type === "card") this.#cards.add(entry);
    this.#measure(entry);
    return entry;
  }

  #measure(entry: MutableEntry) {
    entry.bounds =
      entry.item.type === "arrow"
        ? arrowBounds(this.curveOf(entry.item))
        : boundsOfBox(entry.item.box);
    this.#grid.add(entry);
  }

  #unlink(entry: MutableEntry) {
    this.#frames.delete(entry);
    this.#cards.delete(entry);
    if (entry.item.type !== "arrow") return;
    for (const { itemId } of [entry.item.from, entry.item.to]) {
      const arrows = itemId === null ? undefined : this.#arrowsAt.get(itemId);
      if (itemId === null || arrows === undefined) continue;
      arrows.delete(entry.id);
      if (arrows.size === 0) this.#arrowsAt.delete(itemId);
    }
  }

  #drop(entry: MutableEntry) {
    this.#unlink(entry);
    this.#grid.delete(entry);
    this.#entries.delete(entry.id);
  }

  /** Where an item goes in the order, or is in it. */
  #rankFor(item: WhiteboardItem): number {
    let low = 0;
    let high = this.#ordered.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compareWhiteboardOrder(this.#ordered[middle]!.item, item) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  readonly #onItems = (events: Array<Y.YEvent<Y.AbstractType<unknown>>>, tr: Y.Transaction) => {
    const ids = new Set<string>();
    for (const event of events) {
      if (event.target === this.#items) {
        for (const id of event.keys.keys()) ids.add(id);
      } else {
        ids.add(String(event.path[0]));
      }
    }
    const beyond = new Map(this.#beyondLimit.map((item) => [item.id, item]));
    const changes = [...ids].map((id): BoardItemChange => ({
      id,
      before: this.item(id) ?? beyond.get(id) ?? null,
      after: this.#read(id),
    }));
    this.#apply(changes);
    this.#version += 1;
    this.#tell({ items: changes, local: tr.local });
  };

  #apply(changes: ReadonlyArray<BoardItemChange>) {
    const added = changes.filter(({ before, after }) => before === null && after !== null).length;
    if (
      changes.length > fewChanges ||
      this.#beyondLimit.length > 0 ||
      this.#ordered.length + added > whiteboardMaxItems
    ) {
      this.#applyMany(changes);
      return;
    }
    let lowest = this.#ordered.length;
    const measured = new Set<string>();
    for (const { id, after } of changes) {
      const entry = this.#entries.get(id);
      const moves = entry === undefined || after === null || entry.item.order !== after.order;
      if (entry !== undefined && moves) {
        const rank = this.#rankFor(entry.item);
        this.#ordered.splice(rank, 1);
        lowest = Math.min(lowest, rank);
      }
      if (after === null) {
        if (entry !== undefined) this.#drop(entry);
      } else {
        const next = this.#put(after);
        if (moves) {
          const rank = this.#rankFor(after);
          this.#ordered.splice(rank, 0, next);
          lowest = Math.min(lowest, rank);
        }
      }
      measured.add(id);
    }
    this.#countRanks(lowest);
    this.#followTargets(measured);
  }

  #applyMany(changes: ReadonlyArray<BoardItemChange>) {
    const items = new Map(
      [...this.#ordered.map((entry) => entry.item), ...this.#beyondLimit].map((item) => [
        item.id,
        item,
      ]),
    );
    for (const { id, after } of changes) {
      if (after === null) items.delete(id);
      else items.set(id, after);
    }
    this.#place([...items.values()]);
  }

  /** Measures the arrows at `ids` anew. */
  #followTargets(ids: ReadonlySet<string>) {
    for (const id of ids) {
      for (const arrowId of this.arrowsAt(id)) {
        const arrow = this.#entries.get(arrowId);
        if (arrow !== undefined) this.#measure(arrow);
      }
    }
  }

  readonly #onMeta = (_event: Y.YMapEvent<unknown>, tr: Y.Transaction) => {
    this.#tell({ items: [], local: tr.local });
  };

  #tell(change: BoardChange) {
    for (const listener of this.#listeners) listener(change);
  }

  get ydoc(): Y.Doc {
    return this.#ydoc;
  }
}

const noIds: ReadonlySet<string> = new Set();
const noBounds: Bounds = { left: 0, top: 0, right: 0, bottom: 0 };
