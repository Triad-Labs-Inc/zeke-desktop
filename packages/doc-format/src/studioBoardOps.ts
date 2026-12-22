import type { StudioBoardBody, StudioBoardItem } from "@zeke/shared/studioBoards";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { studioBoardOpFields, type StudioBoardOpName } from "@zeke/shared/studioBoardOpRules";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { isWellFormedText } from "@zeke/shared/wellFormedText";
import {
  isWhiteboardCoordinate,
  isWhiteboardItemId,
  type WhiteboardArrowEnd,
  type WhiteboardBox,
  type WhiteboardColor,
  whiteboardColors,
  whiteboardDefaultFontSize,
  type WhiteboardItem,
  whiteboardMaxCoordinate,
  whiteboardMaxFontSize,
  whiteboardMaxItems,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
  whiteboardMinFontSize,
  type WhiteboardPoint,
  whiteboardShapes,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import {
  boxAround,
  inRows,
  liesIn,
  placeOf,
  StudioBoardDraft,
  withContents,
} from "./studioBoardDraft.ts";
import { boardItemLine } from "./studioBoardText.ts";
import { studioBoardFromYDoc, studioBoardToYDoc } from "./whiteboardFile.ts";
import { whiteboardOrderKeysBetween } from "./whiteboardOrder.ts";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  newWhiteboardItemId,
  type NewWhiteboardItem,
  reorderWhiteboardItems,
  setWhiteboardItemBoxes,
  styleWhiteboardItems,
  whiteboardItemText,
  writeWhiteboardText,
} from "./whiteboardYjs.ts";

/**
 * An agent's edits of a private whiteboard: a list of plain operations
 * applied to the board as it is now, all of them or none. Each names only
 * what it is about, so an agent never writes an item's fields itself: what
 * a card points at and kept, a picture's file and what a newer app wrote
 * stay out of its reach.
 */

export const maxBoardOps = 200;
const maxItemsNamed = 2_000;
/** What `tidy` may push apart at once; each is compared with those before it. */
const maxTidied = 500;
const maxProblems = 20;
/** The changed items one refused operation describes. */
const maxLines = 8;
/** Kept free for the person: past it their window takes no more either (`fullness.ts`). */
const boardCapacityBytes = docMaxEncodedBytes - 30_000;

const stickySide = 148;
const shapeSize = [160, 100] as const;
const frameSize = [480, 320] as const;
const framePadding = 24;
const defaultGap = 16;
const besideGap = 24;
/** From what is on the board to what was given no place. */
const newRowGap = 80;
const newRowWidth = 1_600;
const minSide = 8;

export interface StudioBoardOpProblem {
  /** Which operation, counted from 0; `null` for the list itself or the board as a whole. */
  readonly index: number | null;
  readonly op: string | null;
  readonly code: "invalid_payload" | "limit_exceeded" | "not_found" | "version_conflict";
  readonly message: string;
}

export type StudioBoardOpsAnswer =
  | {
      readonly ok: true;
      readonly body: StudioBoardBody;
      /** The id each item an operation named got on the board. */
      readonly ids: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly problems: ReadonlyArray<StudioBoardOpProblem>;
      /** The items the problems describe as they are now. */
      readonly shownIds: ReadonlyArray<string>;
    };

/** A short fingerprint (cyrb53) of `text`. */
const markOf = (text: string): string => {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(b >>> 0).toString(36)}.${(a >>> 0).toString(36)}`;
};

/** What tells whether an item changed since an agent saw it. Being behind or in front is no change. */
export const studioBoardItemMark = ({ order: _order, ...item }: StudioBoardItem): string =>
  markOf(canonicalJsonStringify(item));

class OpProblem extends Error {
  readonly code: StudioBoardOpProblem["code"];
  readonly itemIds: ReadonlyArray<string>;
  constructor(
    code: StudioBoardOpProblem["code"],
    message: string,
    itemIds: ReadonlyArray<string> = [],
  ) {
    super(message);
    this.code = code;
    this.itemIds = itemIds;
  }
}

const wrong = (message: string) => new OpProblem("invalid_payload", message);
const over = (message: string) => new OpProblem("limit_exceeded", message);

type Json = Readonly<Record<string, unknown>>;
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

const readNumber = (op: Json, key: string, min: number, max: number): number | undefined => {
  const value = op[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw wrong(`${key} must be a number from ${min} to ${max}, not ${shown(value)}.`);
  }
  return value;
};

const readPair = (op: Json, key: string, what: string): readonly [number, number] | undefined => {
  const value = op[key];
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !value.every((part) => typeof part === "number" && Number.isFinite(part))
  ) {
    throw wrong(`${key} must be ${what}, not ${shown(value)}.`);
  }
  const [first, second] = value as ReadonlyArray<number>;
  return [first!, second!];
};

const readPoint = (op: Json, key: string): WhiteboardPoint | undefined => {
  const point = readPair(op, key, "[x, y]");
  if (point !== undefined && !point.every(isWhiteboardCoordinate)) {
    throw over(
      `${key} is too far out: x and y go from -${whiteboardMaxCoordinate} to ${whiteboardMaxCoordinate}.`,
    );
  }
  return point;
};

const readSize = (op: Json): readonly [number, number] | undefined => {
  const size = readPair(op, "size", "[width, height]");
  if (size !== undefined && !size.every((side) => side >= minSide && side <= whiteboardMaxSize)) {
    throw over(`size must be from ${minSide} to ${whiteboardMaxSize} each way.`);
  }
  return size;
};

const readText = (op: Json, key: string): string | undefined => {
  const value = op[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw wrong(`${key} must be text, not ${shown(value)}.`);
  if (value.length > whiteboardMaxTextLength) {
    throw over(
      `${key} cannot be over ${whiteboardMaxTextLength} characters; this one has ${value.length}.`,
    );
  }
  if (!isWellFormedText(value)) throw wrong(`${key} is not whole text.`);
  return value;
};

const readChoice = <Choice extends string>(
  op: Json,
  key: string,
  choices: ReadonlyArray<Choice>,
): Choice | undefined => {
  const value = op[key];
  if (value === undefined) return undefined;
  const choice = choices.find((known) => known === value);
  if (choice === undefined) {
    throw wrong(`${key} must be one of ${choices.join(", ")}, not ${shown(value)}.`);
  }
  return choice;
};

const needed = <Value>(value: Value | undefined, key: string): Value => {
  if (value === undefined) throw wrong(`${key} is missing.`);
  return value;
};

/**
 * About how wide a letter is, as a share of its size, on the wide side:
 * there is no canvas here to measure with, and room left over looks better
 * than words cut off. The canvas measures again when a person edits.
 */
const letterWidth = 0.6;
const wideLetter =
  /[\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffe6\ud800-\udbff]/;
const lineHeight = 1.3125;

const widthOf = (text: string): number => {
  let width = 0;
  for (const letter of text) width += wideLetter.test(letter) ? 1.05 : letterWidth;
  return width;
};

/** How many lines `text` takes when a line holds `room` times its size. */
const linesOf = (text: string, room: number): number =>
  text.split("\n").reduce((lines, line) => {
    let count = 1;
    let used = 0;
    for (const word of line.split(/(?<=\s)/)) {
      const width = widthOf(word);
      if (used > 0 && used + width > room) {
        count += 1;
        used = 0;
      }
      count += Math.max(0, Math.ceil(width / room) - 1);
      used += width % room;
    }
    return lines + count;
  }, 0);

const headingLine = 30;

/** The size of standing text, which has no other than its words give it. */
const textItemSize = (text: string, fontSize: number): readonly [number, number] => {
  const widest = text.split("\n").reduce((most, line) => Math.max(most, widthOf(line)), 1);
  return [
    Math.min(whiteboardMaxSize, Math.ceil(Math.min(headingLine, widest) * fontSize) + 2),
    Math.min(whiteboardMaxSize, Math.ceil(linesOf(text, headingLine) * fontSize * 1.25)),
  ];
};

const readableBoxText = 12;

/** `height`, or as much more as a sticky or a shape this wide needs to keep its words readable. */
const heightHolding = (
  item: { readonly type: string; readonly shape?: string },
  text: string,
  width: number,
  height: number,
) => {
  const share = item.shape === "ellipse" ? 0.75 : item.shape === "diamond" ? 0.6 : 1;
  const room = Math.max(1, (width * share - 28) / readableBoxText);
  const holding = (linesOf(text, room) * readableBoxText * lineHeight + 28) / share;
  return Math.min(whiteboardMaxSize, Math.max(height, Math.ceil(holding)));
};

const overlaps = (a: WhiteboardBox, b: WhiteboardBox) =>
  a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

class BoardPatch {
  readonly #draft: StudioBoardDraft;
  /** How each item was when the agent saw it. */
  readonly #seen: ReadonlyMap<string, string>;
  readonly #before: ReadonlyMap<string, StudioBoardItem>;
  /** Items made in this patch by the name an operation gave them. */
  readonly names = new Map<string, string>();
  readonly #made = new Set<string>();
  /** Items already found to be as the agent saw them; what the patch itself changes stays so. */
  readonly #fresh = new Set<string>();
  /** Where the next item without a place goes. */
  #free: { readonly left: number; x: number; y: number; rowBottom: number } | null = null;

  constructor(body: StudioBoardBody, seen: ReadonlyMap<string, string>) {
    this.#draft = new StudioBoardDraft(body);
    this.#before = new Map(body.items.map((item) => [item.id, item]));
    this.#seen = seen;
  }

  body(): StudioBoardBody {
    return studioBoardFromYDoc(this.#draft.ydoc);
  }

  destroy(): void {
    this.#draft.ydoc.destroy();
  }

  /** What stands in the way of changing the items an operation names, told for all of them at once. */
  requireUnchanged(refs: Iterable<string>): void {
    const lines: Array<string> = [];
    const ids: Array<string> = [];
    let others = 0;
    for (const ref of refs) {
      const id = this.names.get(ref) ?? ref;
      if (this.#made.has(id) || this.#fresh.has(id)) continue;
      const stored = this.#before.get(id);
      const seen = this.#seen.get(id);
      if (stored === undefined) {
        if (seen === undefined) continue;
        if (lines.length >= maxLines) {
          others += 1;
          continue;
        }
        lines.push(`${id} was deleted since you read it; leave it out.`);
        continue;
      }
      if (seen === studioBoardItemMark(stored)) {
        this.#fresh.add(id);
        continue;
      }
      if (lines.length >= maxLines) {
        others += 1;
        continue;
      }
      ids.push(id);
      const item = this.#draft.items.get(id);
      const now =
        item === undefined ? "" : ` Now: ${boardItemLine(this.#draft.items, item, stored)}`;
      lines.push(
        seen === undefined
          ? `you have not read ${id} yet.${now}`
          : `${id} changed since you read it.${now}`,
      );
    }
    if (lines.length === 0) return;
    throw new OpProblem(
      "version_conflict",
      `${lines.join(" ")}${others === 0 ? "" : ` ${others} more are not as you read them either: read the board again.`}${ids.length === 0 ? "" : " Nothing was changed: if the operation still makes sense, send it again."}`,
      ids,
    );
  }

  /** The item an operation names, by its id or the name an earlier operation gave it. */
  #item(ref: unknown, key: string): WhiteboardItem {
    if (typeof ref !== "string") throw wrong(`${key} must be an item's id, not ${shown(ref)}.`);
    const id = this.names.get(ref) ?? ref;
    const item = this.#draft.items.get(id);
    if (item !== undefined) return item;
    if (this.#draft.stored.has(id)) {
      throw wrong(`${shown(ref)} is an item this version of Zeke cannot change.`);
    }
    if (this.#seen.has(id)) {
      throw new OpProblem(
        "version_conflict",
        `${shown(ref)} is no longer on the board: leave it out.`,
      );
    }
    throw new OpProblem(
      "not_found",
      `There is no item ${shown(ref)}. Use an id from studio_document_read, or the id an earlier operation of this patch gave an item it added.`,
    );
  }

  #items(op: Json, key = "items"): Array<WhiteboardItem> {
    const refs = needed(op[key], key);
    if (!Array.isArray(refs) || refs.length === 0) {
      throw wrong(`${key} must be a list of item ids with at least one in it.`);
    }
    if (refs.length > maxItemsNamed) throw over(`${key} can name at most ${maxItemsNamed} items.`);
    const all = new Map<string, WhiteboardItem>();
    for (const ref of refs as ReadonlyArray<unknown>) {
      const item = this.#item(ref, `Each of ${key}`);
      all.set(item.id, item);
    }
    return [...all.values()];
  }

  /** The items of an operation that lays them out: an arrow follows what it joins. */
  #placed(op: Json): Array<Exclude<WhiteboardItem, { type: "arrow" }>> {
    return this.#items(op).map((item) => {
      if (item.type === "arrow") {
        throw wrong(`${item.id} is an arrow: arrows follow the items they join, so leave it out.`);
      }
      return item;
    });
  }

  run(name: StudioBoardOpName, op: Json): void {
    switch (name) {
      case "add_sticky": {
        const text = needed(readText(op, "text"), "text");
        const [width, height] = readSize(op) ?? [stickySide, stickySide];
        const size = [width, heightHolding({ type: "sticky" }, text, width, height)] as const;
        this.#add(op, { type: "sticky", text, color: this.#color(op, "yellow") }, size);
        return;
      }
      case "add_text": {
        const text = needed(readText(op, "text"), "text");
        const fontSize = this.#fontSize(op) ?? whiteboardDefaultFontSize;
        const color = this.#color(op, "ink");
        this.#add(op, { type: "text", text, fontSize, color }, textItemSize(text, fontSize));
        return;
      }
      case "add_shape": {
        const text = readText(op, "text") ?? "";
        const shape = readChoice(op, "shape", whiteboardShapes) ?? "rect";
        const [width, height] = readSize(op) ?? shapeSize;
        const size = [
          width,
          text === "" ? height : heightHolding({ type: "shape", shape }, text, width, height),
        ] as const;
        this.#add(op, { type: "shape", shape, text, color: this.#color(op, "white") }, size);
        return;
      }
      case "add_frame": {
        const text = readText(op, "title") ?? "";
        const color = this.#color(op, "white");
        const id = this.#add(op, { type: "frame", text, color }, readSize(op) ?? frameSize);
        if (op["items"] !== undefined) this.#putInFrame(id, op);
        return;
      }
      case "add_arrow":
        this.#addArrow(op);
        return;
      case "move":
        this.#move(op);
        return;
      case "resize":
        this.#resize(op);
        return;
      case "set_text":
        this.#setText(op);
        return;
      case "set_color": {
        const color = needed(readChoice(op, "color", whiteboardColors), "color");
        const items = this.#items(op);
        const plain = items.find((item) => !("color" in item));
        if (plain !== undefined) throw wrong(`${plain.id} is a ${plain.type}, which has no color.`);
        styleWhiteboardItems(
          this.#draft.ydoc,
          items.map(({ id }) => id),
          { color },
        );
        this.#draft.reread(items.map(({ id }) => id));
        return;
      }
      case "reorder": {
        const to = needed(readChoice(op, "to", ["front", "back"] as const), "to");
        reorderWhiteboardItems(
          this.#draft.ydoc,
          this.#items(op).map(({ id }) => id),
          to,
        );
        this.#draft.reread([...this.#draft.items.keys()]);
        return;
      }
      case "delete": {
        const ids = this.#items(op).map(({ id }) => id);
        const gone = new Set(ids);
        const freed = [...this.#draft.items.values()].flatMap((item) =>
          item.type === "arrow" &&
          [item.from, item.to].some(({ itemId }) => itemId !== null && gone.has(itemId))
            ? [item.id]
            : [],
        );
        deleteWhiteboardItems(this.#draft.ydoc, ids);
        this.#draft.reread([...ids, ...freed]);
        return;
      }
      case "arrange":
        this.#arrange(op);
        return;
      case "place":
        this.#place(op);
        return;
      case "put_in_frame": {
        const frame = this.#item(needed(op["frame"], "frame"), "frame");
        if (frame.type !== "frame") throw wrong(`${frame.id} is a ${frame.type}, not a frame.`);
        this.#putInFrame(frame.id, op);
        return;
      }
      default:
        this.#tidy(op);
    }
  }

  #color(op: Json, fallback: WhiteboardColor): WhiteboardColor {
    return readChoice(op, "color", whiteboardColors) ?? fallback;
  }

  #fontSize(op: Json): number | undefined {
    return readNumber(op, "fontSize", whiteboardMinFontSize, whiteboardMaxFontSize);
  }

  #gap(op: Json, fallback = defaultGap): number {
    return readNumber(op, "gap", 0, 5_000) ?? fallback;
  }

  #columns(op: Json, count: number, fallback: number): number {
    const columns = readNumber(op, "columns", 1, maxItemsNamed) ?? fallback;
    if (!Number.isInteger(columns)) throw wrong("columns must be a whole number.");
    return Math.min(columns, count);
  }

  /** The id a new item gets, remembered under the name the operation gives it. */
  #newId(op: Json): string {
    const id = newWhiteboardItemId();
    const name = op["id"];
    if (name !== undefined) {
      if (!isWhiteboardItemId(name)) {
        throw wrong(`id must be 1 to 64 letters, digits, - or _, not ${shown(name)}.`);
      }
      if (this.names.has(name) || this.#draft.stored.has(name)) {
        throw wrong(`${shown(name)} already names an item; pick another id for the new one.`);
      }
      this.names.set(name, id);
    }
    this.#made.add(id);
    return id;
  }

  #write(item: NewWhiteboardItem & { readonly id: string }): void {
    if (this.#draft.stored.size >= whiteboardMaxItems) {
      throw over(`A whiteboard holds at most ${whiteboardMaxItems} items. Delete some first.`);
    }
    addWhiteboardItems(this.#draft.ydoc, [item]);
    this.#draft.reread([item.id]);
  }

  #add(
    op: Json,
    item:
      | { readonly type: "sticky"; readonly text: string; readonly color: WhiteboardColor }
      | { readonly type: "frame"; readonly text: string; readonly color: WhiteboardColor }
      | {
          readonly type: "text";
          readonly text: string;
          readonly color: WhiteboardColor;
          readonly fontSize: number;
        }
      | {
          readonly type: "shape";
          readonly text: string;
          readonly color: WhiteboardColor;
          readonly shape: (typeof whiteboardShapes)[number];
        },
    size: readonly [number, number],
  ): string {
    const [x, y] = readPoint(op, "at") ?? this.#freePlace(size);
    const id = this.#newId(op);
    const box: WhiteboardBox = [x, y, size[0], size[1]];
    // Behind everything, so a frame never covers what it is drawn around.
    const order = item.type === "frame" ? { order: this.#backOrder() } : {};
    this.#write({ ...item, id, box, ...order });
    return id;
  }

  #backOrder(): string {
    let lowest: string | null = null;
    for (const { order } of this.#draft.items.values()) {
      if (lowest === null || order < lowest) lowest = order;
    }
    return whiteboardOrderKeysBetween(null, lowest, 1)[0]!;
  }

  /** Below everything, one new item beside the other. */
  #freePlace([width, height]: readonly [number, number]): WhiteboardPoint {
    if (this.#free === null) {
      const { items } = this.#draft;
      const around = boxAround([...items.values()].map((item) => placeOf(items, item)));
      const left = around?.[0] ?? 0;
      const y = around === null ? 0 : around[1] + around[3] + newRowGap;
      this.#free = { left, x: left, y, rowBottom: y };
    }
    const free = this.#free;
    if (free.x > free.left && free.x + width > free.left + newRowWidth) {
      free.x = free.left;
      free.y = free.rowBottom + defaultGap;
    }
    const at: WhiteboardPoint = [free.x, free.y];
    free.x += width + defaultGap;
    free.rowBottom = Math.max(free.rowBottom, free.y + height);
    return at;
  }

  #addArrow(op: Json): void {
    const end = (key: "from" | "to"): WhiteboardArrowEnd => {
      const value = needed(op[key], key);
      if (Array.isArray(value)) return { itemId: null, at: readPoint(op, key)! };
      const item = this.#item(value, `${key} (an item's id, or [x, y])`);
      if (item.type === "arrow") throw wrong(`${key} is an arrow; an arrow joins other items.`);
      const [x, y, width, height] = item.box;
      return { itemId: item.id, at: [x + width / 2, y + height / 2] };
    };
    const [from, to] = [end("from"), end("to")];
    if (from.itemId !== null && from.itemId === to.itemId) {
      throw wrong("from and to are the same item.");
    }
    const color = this.#color(op, "ink");
    this.#write({ id: this.#newId(op), type: "arrow", color, from, to });
  }

  /**
   * What each of `ids` takes along when each goes its own way: what lies in
   * a frame, once, and never another of `ids`. Asked before anything moves,
   * or a frame would sweep up what was just put where it still is.
   */
  #loads(ids: ReadonlyArray<string>): ReadonlyMap<string, ReadonlyArray<string>> {
    const taken = new Set(ids);
    return new Map(
      ids.map((id) => {
        const load = [...withContents(this.#draft.items, [id])].filter((each) => !taken.has(each));
        for (const each of load) taken.add(each);
        return [id, [id, ...load]];
      }),
    );
  }

  /** Moves exactly `moved`. */
  #shift(moved: ReadonlyArray<string>, dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    const { ydoc, items } = this.#draft;
    for (const id of moved) {
      const [x, y] = placeOf(items, items.get(id)!);
      if (!isWhiteboardCoordinate(x + dx) || !isWhiteboardCoordinate(y + dy)) {
        throw over(`This would put ${id} too far from the middle of the board.`);
      }
    }
    moveWhiteboardItems(ydoc, moved, dx, dy);
    this.#draft.reread(moved);
  }

  #move(op: Json): void {
    const items = this.#items(op);
    const [to, by] = [readPoint(op, "to"), readPair(op, "by", "[dx, dy]")];
    if ((to === undefined) === (by === undefined)) {
      throw wrong("Give either to, [x, y] for the top left corner of the items, or by, [dx, dy].");
    }
    const ids = [
      ...withContents(
        this.#draft.items,
        items.map(({ id }) => id),
      ),
    ];
    if (by !== undefined) {
      this.#shift(ids, by[0], by[1]);
      return;
    }
    const around = boxAround(items.map((item) => placeOf(this.#draft.items, item)))!;
    this.#shift(ids, to![0] - around[0], to![1] - around[1]);
  }

  #setBox(id: string, box: WhiteboardBox): void {
    if (box[2] > whiteboardMaxSize || box[3] > whiteboardMaxSize) {
      throw over(`An item is at most ${whiteboardMaxSize} wide or high.`);
    }
    setWhiteboardItemBoxes(this.#draft.ydoc, new Map([[id, box]]));
    this.#draft.reread([id]);
  }

  #resize(op: Json): void {
    const item = this.#item(needed(op["item"], "item"), "item");
    if (item.type === "text") {
      const fontSize = this.#fontSize(op);
      if (fontSize === undefined || op["size"] !== undefined) {
        throw wrong(
          `${item.id} is a text, which is as large as its words: give fontSize, not size.`,
        );
      }
      styleWhiteboardItems(this.#draft.ydoc, [item.id], { fontSize });
      this.#setBox(item.id, [item.box[0], item.box[1], ...textItemSize(item.text, fontSize)]);
      return;
    }
    if (item.type === "arrow") throw wrong(`${item.id} is an arrow, which has no size.`);
    if (op["fontSize"] !== undefined) {
      throw wrong(
        `${item.id} is a ${item.type}: give size, not fontSize. Its words fit themselves.`,
      );
    }
    const [width, height] = needed(readSize(op), "size");
    this.#setBox(item.id, [
      item.box[0],
      item.box[1],
      width,
      (item.type === "sticky" || item.type === "shape") && item.text !== ""
        ? heightHolding(item, item.text, width, height)
        : height,
    ]);
  }

  #setText(op: Json): void {
    const item = this.#item(needed(op["item"], "item"), "item");
    const text = needed(readText(op, "text"), "text");
    const stored = whiteboardItemText(this.#draft.ydoc, item.id);
    if (stored === undefined || !("text" in item)) {
      throw wrong(`${item.id} is a ${item.type}, which has no text of its own.`);
    }
    writeWhiteboardText(stored, text);
    this.#draft.reread([item.id]);
    const [x, y, width, height] = item.box;
    if (item.type === "text") {
      this.#setBox(item.id, [x, y, ...textItemSize(text, item.fontSize)]);
    } else if (item.type !== "frame" && text !== "") {
      this.#setBox(item.id, [x, y, width, heightHolding(item, text, width, height)]);
    }
  }

  /** Lays `items` out in rows of `columns` from `at`, and answers the box they then take. */
  #inGrid(
    items: ReadonlyArray<Exclude<WhiteboardItem, { type: "arrow" }>>,
    [left, top]: WhiteboardPoint,
    columns: number,
    gap: number,
  ): WhiteboardBox {
    const widths = Array.from({ length: columns }, () => 0);
    items.forEach(({ box }, index) => {
      widths[index % columns] = Math.max(widths[index % columns]!, box[2]);
    });
    const loads = this.#loads(items.map(({ id }) => id));
    let y = top;
    let bottom = top;
    for (let start = 0; start < items.length; start += columns) {
      const row = items.slice(start, start + columns);
      let x = left;
      row.forEach(({ id, box }, column) => {
        this.#shift(loads.get(id)!, x - box[0], y - box[1]);
        x += widths[column]! + gap;
      });
      bottom = y + Math.max(...row.map(({ box }) => box[3]));
      y = bottom + gap;
    }
    const width = widths.reduce((sum, each) => sum + each, 0) + gap * (columns - 1);
    return [left, top, width, bottom - top];
  }

  #arrange(op: Json): void {
    const items = this.#placed(op);
    const around = boxAround(items.map(({ box }) => box))!;
    const at = readPoint(op, "at") ?? ([around[0], around[1]] as const);
    const columns = this.#columns(op, items.length, Math.ceil(Math.sqrt(items.length)));
    this.#inGrid(items, at, columns, this.#gap(op));
  }

  #place(op: Json): void {
    const items = this.#placed(op);
    const [beside, below] = [op["beside"], op["below"]];
    if ((beside === undefined) === (below === undefined)) {
      throw wrong("Give either beside or below, the id of the item to place these next to.");
    }
    const target = this.#item(beside ?? below, beside === undefined ? "below" : "beside");
    const ids = [
      ...withContents(
        this.#draft.items,
        items.map(({ id }) => id),
      ),
    ];
    if (ids.includes(target.id)) {
      throw wrong(`${target.id} is one of the items to place, or lies in one of them.`);
    }
    const [x, y, width, height] = placeOf(this.#draft.items, target);
    const around = boxAround(items.map(({ box }) => box))!;
    const gap = this.#gap(op, besideGap);
    const to: WhiteboardPoint = beside === undefined ? [x, y + height + gap] : [x + width + gap, y];
    this.#shift(ids, to[0] - around[0], to[1] - around[1]);
  }

  /** Puts items below what already lies in the frame, which grows to hold them and never shrinks. */
  #putInFrame(frameId: string, op: Json): void {
    const frame = this.#draft.items.get(frameId);
    if (frame?.type !== "frame") return;
    const items = this.#placed(op);
    const gap = this.#gap(op);
    const added = new Set(items.map(({ id }) => id));
    if (withContents(this.#draft.items, added).has(frameId)) {
      throw wrong(`${frameId} cannot go into itself or into a frame that lies in it.`);
    }
    const inside = [...withContents(this.#draft.items, [frameId])].flatMap((id) => {
      const item = this.#draft.items.get(id)!;
      return id === frameId || item.type === "arrow" ? [] : [item];
    });
    // What the listed frames bring along is theirs, not in the way.
    const brought = withContents(this.#draft.items, added);
    const others = boxAround(inside.flatMap(({ id, box }) => (brought.has(id) ? [] : [box])));
    const [x, y, width, height] = frame.box;
    const widest = items.reduce((most, { box }) => Math.max(most, box[2]), 1);
    const fitting = Math.max(1, Math.floor((width - 2 * framePadding + gap) / (widest + gap)));
    const columns = this.#columns(op, items.length, fitting);
    const top = others === null ? y + framePadding : others[1] + others[3] + gap;
    const grid = this.#inGrid(items, [x + framePadding, top], columns, gap);
    this.#setBox(frameId, [
      x,
      y,
      Math.max(width, grid[0] + grid[2] + framePadding - x),
      Math.max(height, grid[1] + grid[3] + framePadding - y),
    ]);
  }

  /** Pushes what overlaps apart, right or down, whichever is less; what overlaps nothing stays. */
  #tidy(op: Json): void {
    const { items } = this.#draft;
    const gap = this.#gap(op);
    if (op["items"] !== undefined && op["frame"] !== undefined) {
      throw wrong("Give items, or frame for what lies in it, or neither for the whole board.");
    }
    const frame = op["frame"] === undefined ? null : this.#item(op["frame"], "frame");
    if (frame !== null && frame.type !== "frame") {
      throw wrong(`${frame.id} is a ${frame.type}, not a frame.`);
    }
    const among =
      op["items"] !== undefined
        ? this.#placed(op)
        : (frame === null ? [...items.keys()] : [...withContents(items, [frame.id])]).flatMap(
            (id) => {
              const item = items.get(id)!;
              // A drawing usually lies over something on purpose.
              return item.type === "arrow" || item.type === "pen" || id === frame?.id ? [] : [item];
            },
          );
    // A label on a shape or a picture, like what lies in a frame, goes where that goes.
    const holders = among.filter(
      ({ type }) => type === "frame" || type === "shape" || type === "picture",
    );
    const riders = new Map<string, Array<string>>();
    const blocks = among.filter((item) => {
      const holder = holders.find(
        (each) =>
          each.id !== item.id &&
          each.box[2] * each.box[3] > item.box[2] * item.box[3] &&
          liesIn(item.box, each.box),
      );
      if (holder !== undefined) riders.set(holder.id, [...(riders.get(holder.id) ?? []), item.id]);
      return holder === undefined;
    });
    if (blocks.length > maxTidied) {
      throw over(`tidy pushes at most ${maxTidied} items apart at once: name some with items.`);
    }
    const placed: Array<WhiteboardBox> = [];
    const pushed: Array<{ readonly id: string; readonly dx: number; readonly dy: number }> = [];
    for (const { id, box } of inRows(blocks)) {
      let [x, y] = box;
      const [, , width, height] = box;
      for (;;) {
        const other = placed.find((each) => overlaps([x, y, width, height], each));
        if (other === undefined) break;
        const right = other[0] + other[2] + gap;
        const down = other[1] + other[3] + gap;
        if (right - x < down - y) x = right;
        else y = down;
      }
      placed.push([x, y, width, height]);
      if (x !== box[0] || y !== box[1]) pushed.push({ id, dx: x - box[0], dy: y - box[1] });
    }
    this.requireUnchanged(pushed.map(({ id }) => id));
    const taken = new Set(blocks.map(({ id }) => id));
    const loads = blocks.map(({ id }) => {
      const load = new Set([id]);
      for (const each of load) for (const rider of riders.get(each) ?? []) load.add(rider);
      const own = [...withContents(items, load)].filter((each) => each === id || !taken.has(each));
      for (const each of own) taken.add(each);
      return [id, own] as const;
    });
    const loadOf = new Map(loads);
    for (const { id, dx, dy } of pushed) this.#shift(loadOf.get(id)!, dx, dy);
    if (frame !== null) {
      const [x, y, width, height] = frame.box;
      const around = boxAround(placed);
      if (around === null) return;
      const [right, bottom] = [around[0] + around[2], around[1] + around[3]];
      const grown: WhiteboardBox = [
        x,
        y,
        right > x + width ? right + framePadding - x : width,
        bottom > y + height ? bottom + framePadding - y : height,
      ];
      if (grown[2] !== width || grown[3] !== height) this.#setBox(frame.id, grown);
    }
  }
}

/** The items an operation changes itself, whose looks the agent must know. */
const changedRefs = (name: StudioBoardOpName, op: Json): ReadonlyArray<string> => {
  const refs = name === "resize" || name === "set_text" ? [op["item"]] : op["items"];
  return name === "add_arrow" || !Array.isArray(refs)
    ? []
    : refs.filter((ref): ref is string => typeof ref === "string").slice(0, maxItemsNamed);
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a constant's own keys
const opNames = Object.keys(studioBoardOpFields) as ReadonlyArray<StudioBoardOpName>;

const readOp = (raw: unknown): { readonly name: StudioBoardOpName; readonly op: Json } => {
  if (!isPlainRecord(raw))
    throw wrong('An operation is an object such as { op: "add_sticky", text: "…" }.');
  const name = opNames.find((known) => known === raw["op"]);
  if (name === undefined) {
    throw wrong(`There is no operation ${shown(raw["op"])}. There are ${opNames.join(", ")}.`);
  }
  const allowed = studioBoardOpFields[name];
  const unknown = Object.keys(raw).find((key) => key !== "op" && !(key in allowed));
  if (unknown !== undefined) {
    throw wrong(`${name} has no ${shown(unknown)}. It takes ${Object.keys(allowed).join(", ")}.`);
  }
  return { name, op: raw };
};

/** Yjs writes its document's id with every entry, a random one in one to five bytes. */
const longestClientId = 0xffff_ffff;

const bytesOf = (body: StudioBoardBody): number => {
  const ydoc = studioBoardToYDoc(body, longestClientId);
  const bytes = Y.encodeStateAsUpdate(ydoc).byteLength;
  ydoc.destroy();
  return bytes;
};

/**
 * Applies `ops`, from an agent, to the checked `body`: all of them, or none
 * and why. `seen` is each item's {@link studioBoardItemMark} when the agent
 * last saw it. An operation on an item that is no longer so is refused and
 * told what it is now; everything else on the board may have changed.
 *
 * What a moved frame carries along keeps its place in the frame, and a
 * frame that grows only grows, so neither asks for a fresh look.
 */
export const applyStudioBoardOps = (
  body: StudioBoardBody,
  ops: unknown,
  seen: ReadonlyMap<string, string>,
): StudioBoardOpsAnswer => {
  const refuse = (
    problems: ReadonlyArray<StudioBoardOpProblem>,
    shownIds: ReadonlyArray<string> = [],
  ) => ({ ok: false, problems, shownIds }) as const;
  const whole = (code: StudioBoardOpProblem["code"], message: string) =>
    refuse([{ index: null, op: null, code, message }]);
  if (!Array.isArray(ops) || ops.length === 0) {
    return whole("invalid_payload", "boardOps must be a list with at least one operation.");
  }
  if (ops.length > maxBoardOps) {
    return whole(
      "limit_exceeded",
      `A patch takes at most ${maxBoardOps} board operations; send the rest in another.`,
    );
  }
  const patch = new BoardPatch(body, seen);
  const problems: Array<StudioBoardOpProblem> = [];
  const shownIds: Array<string> = [];
  const attempt = (index: number, raw: unknown, work: () => void): boolean => {
    try {
      work();
      return true;
    } catch (error) {
      if (!(error instanceof OpProblem)) throw error;
      const name =
        isPlainRecord(raw) && typeof raw["op"] === "string" ? raw["op"].slice(0, 40) : null;
      problems.push({ index, op: name, code: error.code, message: error.message });
      shownIds.push(...error.itemIds);
      return false;
    }
  };
  try {
    // Whatever changed meanwhile is told at once, for every operation.
    (ops as ReadonlyArray<unknown>).forEach((raw, index) => {
      if (problems.length >= maxProblems) return;
      attempt(index, raw, () => {
        const { name, op } = readOp(raw);
        patch.requireUnchanged(changedRefs(name, op));
      });
    });
    if (problems.length > 0) return refuse(problems, shownIds);
    for (const [index, raw] of (ops as ReadonlyArray<unknown>).entries()) {
      const isDone = attempt(index, raw, () => {
        const { name, op } = readOp(raw);
        patch.run(name, op);
      });
      if (!isDone) return refuse(problems, shownIds);
    }
    const next = patch.body();
    const bytes = bytesOf(next);
    if (bytes > boardCapacityBytes && bytes > bytesOf(body)) {
      return whole(
        "limit_exceeded",
        "The whiteboard has no room for this. Delete something first, or use a new whiteboard.",
      );
    }
    return { ok: true, body: next, ids: Object.fromEntries(patch.names) };
  } finally {
    patch.destroy();
  }
};
