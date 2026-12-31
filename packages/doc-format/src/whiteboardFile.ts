import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import {
  isNewerStudioFrozenCard,
  readStudioFrozenCard,
  type StudioBoardBody,
  studioBoardFrozenKey,
  type StudioBoardItem,
  studioBoardVersion,
} from "@zeke/shared/studioBoards";
import { isSafeAssetRefId } from "@zeke/shared/studioSlidesElementValidation";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { isWellFormedText } from "@zeke/shared/wellFormedText";
import {
  isWhiteboardCoordinate,
  isWhiteboardItemId,
  readWhiteboardCardTarget,
  type WhiteboardItemType,
  whiteboardMaxFontSize,
  whiteboardMaxItems,
  whiteboardMaxPenWidth,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
  whiteboardMinFontSize,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { compareWhiteboardOrder, isWhiteboardOrderKey } from "./whiteboardOrder.ts";
import { isPackedWhiteboardPoints } from "./whiteboardPen.ts";
import { whiteboardToYjsUpdate, writeWhiteboardText } from "./whiteboardYjs.ts";
import {
  whiteboardFormatVersionKey,
  whiteboardItemKeys,
  whiteboardLookKey,
  whiteboardRootNames,
} from "./whiteboardYjsLayout.ts";
import { readWhiteboardFromYDoc, type Whiteboard } from "./whiteboardYjsRead.ts";
import { isYArray, isYMap, isYText, sameValue } from "./yjsEntries.ts";

/**
 * A Studio whiteboard's file (`studioBoards.ts`) to and from the Yjs
 * document the canvas edits. The two hold the same entries under the same
 * names, so nothing is read through the item types: what this app does not
 * know goes over as it is.
 *
 * Yjs keeps some entries as more than JSON. An item's `text` is a Y.Text
 * and its `points` are bytes, written in the file as a string and as
 * base64. Any other such entry, only in an item from a newer app, is
 * written under the one key that says what it is (`{ "$text": "…" }`).
 */

type Json = Readonly<Record<string, unknown>>;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);

const tags = ["$text", "$bytes", "$map", "$array", "$value"] as const;
type Tag = (typeof tags)[number];

/** The tag of a value written under one, with what it holds. */
const taggedOf = (value: unknown): { readonly tag: Tag; readonly held: unknown } | null => {
  if (!isPlainRecord(value)) return null;
  const [key, ...others] = Object.keys(value);
  const tag = others.length === 0 ? tags.find((known) => known === key) : undefined;
  return tag === undefined ? null : { tag, held: value[tag] };
};

export const boardBytesToBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
};

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const base64ToBytes = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

/**
 * What is nested deeper than a file may hold is left empty: that still nests too deep to be saved,
 * so nothing is lost unseen, and a board someone made to break this can be read.
 */
const encodeValue = (key: string, value: unknown, depth = 0): unknown => {
  const encodeHeld = (held: unknown) => encodeValue("", held, depth + 1);
  if (isYText(value)) {
    const text = value.toJSON();
    return key === whiteboardItemKeys.text ? text : { $text: text };
  }
  if (value instanceof Uint8Array) {
    const text = boardBytesToBase64(value);
    return key === whiteboardItemKeys.points ? text : { $bytes: text };
  }
  if (isYMap(value)) {
    return {
      $map: Object.fromEntries(
        depth > maxDepth
          ? []
          : [...value.entries()].map(([name, held]) => [name, encodeHeld(held)]),
      ),
    };
  }
  if (isYArray(value)) return { $array: depth > maxDepth ? [] : value.toArray().map(encodeHeld) };
  const readsAsMore =
    typeof value === "string" &&
    (key === whiteboardItemKeys.text || key === whiteboardItemKeys.points);
  return readsAsMore || taggedOf(value) !== null ? { $value: value } : value;
};

const decodeValue = (key: string, value: unknown): unknown => {
  if (typeof value === "string") {
    if (key === whiteboardItemKeys.text) return new Y.Text(value);
    return key === whiteboardItemKeys.points ? base64ToBytes(value) : value;
  }
  const tagged = taggedOf(value);
  if (tagged === null) return value;
  const { tag, held } = tagged;
  switch (tag) {
    case "$text":
      return new Y.Text(String(held));
    case "$bytes":
      return base64ToBytes(String(held));
    case "$map":
      return new Y.Map(
        Object.entries(isPlainRecord(held) ? held : {}).map(([name, each]) => [
          name,
          decodeValue("", each),
        ]),
      );
    case "$array": {
      const array = new Y.Array<unknown>();
      array.insert(
        0,
        (Array.isArray(held) ? held : []).map((each: unknown) => decodeValue("", each)),
      );
      return array;
    }
    default:
      return held;
  }
};

/** An item of a board's document as the file holds it. */
export const encodeItem = (id: string, map: Y.Map<unknown>): StudioBoardItem => {
  const item: Record<string, unknown> & { id: string } = { id };
  for (const [key, value] of map.entries()) {
    if (key !== "id") item[key] = encodeValue(key, value);
  }
  return item;
};

const decodeItem = (item: StudioBoardItem): Y.Map<unknown> => {
  const map = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(item)) {
    if (key !== "id") map.set(key, decodeValue(key, value));
  }
  return map;
};

const byId = (a: StudioBoardItem, b: StudioBoardItem) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The entries of the body that are the board's own, not an item's or the format's. */
const boardEntriesOf = ({ version: _version, items: _items, ...entries }: StudioBoardBody): Json =>
  entries;

/** An empty board, as New whiteboard makes one. */
export const emptyStudioBoardBody: StudioBoardBody = {
  version: studioBoardVersion,
  look: "clean",
  items: [],
};

const formatMarkerPattern = /^formatVersion\.([1-9][0-9]{0,8})$/;

/** The file's body for the board `ydoc` holds. `itemOf` may answer an item from an earlier reading. */
export const studioBoardFromYDoc = (
  ydoc: Y.Doc,
  itemOf: (id: string, map: Y.Map<unknown>) => StudioBoardItem = encodeItem,
): StudioBoardBody => {
  let version = studioBoardVersion;
  const entries: Record<string, unknown> = {};
  for (const [key, value] of ydoc.getMap<unknown>(whiteboardRootNames.meta).entries()) {
    const marked = formatMarkerPattern.exec(key)?.[1];
    if (marked !== undefined && value === true) version = Math.max(version, Number(marked));
    else if (key !== "version" && key !== "items") entries[key] = encodeValue("", value);
  }
  const items: Array<StudioBoardItem> = [];
  for (const [id, map] of ydoc.getMap<unknown>(whiteboardRootNames.items).entries()) {
    if (isYMap(map)) items.push(itemOf(id, map));
  }
  const { [whiteboardLookKey]: look, ...others } = entries;
  return {
    ...others,
    version,
    look: typeof look === "string" ? look : "clean",
    items: items.sort(byId),
  };
};

/**
 * The board of a file as the canvas edits it. `body` must have passed
 * {@link checkStudioBoardBody}. `clientId` is Yjs's own random one when left out.
 */
export const studioBoardToYDoc = (body: StudioBoardBody, clientId?: number): Y.Doc => {
  const ydoc = new Y.Doc();
  if (clientId !== undefined) ydoc.clientID = clientId;
  ydoc.transact(() => {
    const meta = ydoc.getMap<unknown>(whiteboardRootNames.meta);
    for (const [key, value] of Object.entries(boardEntriesOf(body))) {
      meta.set(key, decodeValue("", value));
    }
    if (body.version > studioBoardVersion) {
      meta.set(whiteboardFormatVersionKey(body.version), true);
    }
    const items = ydoc.getMap<unknown>(whiteboardRootNames.items);
    for (const item of body.items) items.set(item.id, decodeItem(item));
  });
  return ydoc;
};

/** `board` as a file's body, with only what an item has. */
export const studioBoardFromWhiteboard = (
  board: Pick<Whiteboard, "look" | "items">,
): StudioBoardBody => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, whiteboardToYjsUpdate(board));
    return studioBoardFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/** What reads of a checked `body`, as a Space's board does. */
export const whiteboardFromStudioBoard = (body: StudioBoardBody): Whiteboard => {
  const ydoc = studioBoardToYDoc(body);
  try {
    return readWhiteboardFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/** A reader of `ydoc`'s body that reads an item again only once it changed. */
export class StudioBoardReader {
  readonly #ydoc: Y.Doc;
  readonly #items: Y.Map<unknown>;
  readonly #read = new Map<string, StudioBoardItem>();

  constructor(ydoc: Y.Doc) {
    this.#ydoc = ydoc;
    this.#items = ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.#items.observeDeep(this.#onItems);
  }

  body(): StudioBoardBody {
    return studioBoardFromYDoc(this.#ydoc, (id, map) => {
      const known = this.#read.get(id) ?? encodeItem(id, map);
      this.#read.set(id, known);
      return known;
    });
  }

  destroy(): void {
    this.#items.unobserveDeep(this.#onItems);
  }

  readonly #onItems = (events: ReadonlyArray<Y.YEvent<Y.AbstractType<unknown>>>) => {
    for (const { path, target, keys } of events) {
      if (target !== this.#items) this.#read.delete(String(path[0]));
      else for (const id of keys.keys()) this.#read.delete(id);
    }
  };
}

/** Whether two boards hold the same; each unchanged item a {@link StudioBoardReader} read is one comparison. */
export const sameStudioBoard = (a: StudioBoardBody, b: StudioBoardBody): boolean => {
  if (a.items.length !== b.items.length || a.version !== b.version) return false;
  if (!sameValue(boardEntriesOf(a), boardEntriesOf(b))) return false;
  const items = new Map(b.items.map((item) => [item.id, item]));
  return a.items.every((item) => sameValue(item, items.get(item.id)));
};

/** `base` as two people changed it at once, both changes kept; `null` when that is too long. */
const mergedText = (base: string, ours: string, theirs: string): string | null => {
  // The same change twice is one change: merged, what it put in would be there twice.
  if (ours === theirs) return ours;
  const start = new Y.Doc();
  const [mine, other] = [new Y.Doc(), new Y.Doc()];
  try {
    // Fixed, so a merge always comes out the same way.
    [start.clientID, mine.clientID, other.clientID] = [1, 2, 3];
    start.getText().insert(0, base);
    const state = Y.encodeStateAsUpdate(start);
    for (const [ydoc, text] of [
      [mine, ours],
      [other, theirs],
    ] as const) {
      Y.applyUpdate(ydoc, state);
      writeWhiteboardText(ydoc.getText(), text);
    }
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(other));
    const merged = mine.getText().toJSON();
    return merged.length > whiteboardMaxTextLength ? null : merged;
  } finally {
    for (const ydoc of [start, mine, other]) ydoc.destroy();
  }
};

/** Puts what `theirs` changed of `base` into the entries of `map`; one changed here too stays as it is here. */
const mergeEntries = (
  map: Y.Map<unknown>,
  keyOf: (name: string) => string,
  base: Json,
  theirs: Json,
) => {
  for (const name of new Set([...Object.keys(base), ...Object.keys(theirs)])) {
    const [before, after] = [base[name], theirs[name]];
    if (name === "id" || sameValue(before, after)) continue;
    const stored = map.get(name);
    const ours = stored === undefined ? undefined : encodeValue(keyOf(name), stored);
    if (isYText(stored) && keyOf(name) === whiteboardItemKeys.text && typeof after === "string") {
      const from = typeof before === "string" ? before : "";
      const now = stored.toJSON();
      const next = now === from ? after : mergedText(from, now, after);
      if (next !== null) writeWhiteboardText(stored, next);
    } else if (sameValue(ours, before)) {
      if (after === undefined) map.delete(name);
      else map.set(name, decodeValue(keyOf(name), after));
    }
  }
};

/**
 * Puts a change made to the file elsewhere into the open board `ydoc`:
 * `base` is the file as `ydoc` and it last agreed, `theirs` the file now.
 * Only what differs between those two is written, as one transaction with
 * `origin`, so everything else of the board, and what the person is doing
 * with it, stays:
 *
 * - An item's properties merge one by one. One changed on both sides stays
 *   as it is here; a text changed on both sides keeps both changes.
 * - An item deleted here stays deleted. One deleted there goes, unless it
 *   was changed here.
 */
export const mergeStudioBoard = (
  ydoc: Y.Doc,
  base: StudioBoardBody,
  theirs: StudioBoardBody,
  origin?: unknown,
): void => {
  const items = ydoc.getMap<unknown>(whiteboardRootNames.items);
  const before = new Map(base.items.map((item) => [item.id, item]));
  const after = new Map(theirs.items.map((item) => [item.id, item]));
  ydoc.transact(() => {
    const meta = ydoc.getMap<unknown>(whiteboardRootNames.meta);
    if (theirs.version !== base.version && theirs.version > studioBoardVersion) {
      meta.set(whiteboardFormatVersionKey(theirs.version), true);
    }
    if (theirs.version < base.version) {
      // An earlier state was put back, in a format from before.
      for (const key of meta.keys()) {
        if (Number(formatMarkerPattern.exec(key)?.[1] ?? 0) > theirs.version) meta.delete(key);
      }
    }
    mergeEntries(meta, () => "", boardEntriesOf(base), boardEntriesOf(theirs));
    for (const item of base.items) {
      const map = items.get(item.id);
      if (after.has(item.id) || !isYMap(map)) continue;
      if (sameValue(encodeItem(item.id, map), item)) items.delete(item.id);
    }
    for (const item of theirs.items) {
      const known = before.get(item.id);
      const map = items.get(item.id);
      if (isYMap(map)) mergeEntries(map, (name) => name, known ?? {}, item);
      else if (known === undefined) items.set(item.id, decodeItem(item));
    }
  }, origin);
};

/** Why a file is not a board this app takes. Never holds any of its content. */
export interface StudioBoardProblem {
  readonly code: "invalid_payload" | "limit_exceeded" | "unauthorized_asset";
  readonly message: string;
}

const invalid = (message: string): StudioBoardProblem => ({ code: "invalid_payload", message });
const over = (message: string): StudioBoardProblem => ({ code: "limit_exceeded", message });

const unsafeKeys: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const maxDepth = 16;
const maxNameLength = 128;
const maxBoardEntries = 64;

/** What is wrong with `value` wherever it is from: a key, a number or a text no board may hold. */
const plainProblem = (value: unknown, depth: number): StudioBoardProblem | null => {
  if (depth > maxDepth) return over(`A whiteboard's values nest at most ${maxDepth} deep.`);
  switch (typeof value) {
    case "string":
      return isWellFormedText(value) ? null : invalid("A text in the whiteboard is broken.");
    case "number":
      return Number.isFinite(value) ? null : invalid("A number in the whiteboard is not finite.");
    case "boolean":
      return null;
    case "object":
      break;
    default:
      return invalid("The whiteboard holds something that is not JSON.");
  }
  if (value === null) return null;
  if (Array.isArray(value)) {
    for (const each of value as ReadonlyArray<unknown>) {
      const problem = plainProblem(each, depth + 1);
      if (problem !== null) return problem;
    }
    return null;
  }
  for (const [key, each] of Object.entries(value)) {
    if (unsafeKeys.has(key)) return invalid("The whiteboard uses a forbidden property name.");
    if (key.length > maxNameLength || !isWellFormedText(key)) {
      return invalid("A property name in the whiteboard is too long or broken.");
    }
    const problem = plainProblem(each, depth + 1);
    if (problem !== null) return problem;
  }
  const tagged = taggedOf(value);
  return tagged === null || isTaggedWell(tagged.tag, tagged.held)
    ? null
    : invalid("The whiteboard holds a value it does not describe.");
};

const isTaggedWell = (tag: Tag, held: unknown): boolean => {
  switch (tag) {
    case "$text":
      return typeof held === "string";
    case "$bytes":
      return typeof held === "string" && base64Pattern.test(held);
    case "$map":
      return isPlainRecord(held);
    case "$array":
      return Array.isArray(held);
    default:
      return true;
  }
};

const isPlace = (value: unknown, length: number): value is ReadonlyArray<number> =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((part) => typeof part === "number");

const isWithin = (value: unknown, min: number, max: number) =>
  typeof value !== "number" || (value >= min && value <= max);

const hasBoxWithin = (value: unknown) => {
  if (!isPlace(value, 4)) return true;
  const [x, y, width, height] = value;
  return (
    isWhiteboardCoordinate(x) &&
    isWhiteboardCoordinate(y) &&
    isWithin(width, 0, whiteboardMaxSize) &&
    isWithin(height, 0, whiteboardMaxSize)
  );
};

const hasEndWithin = (value: unknown) =>
  !isPlainRecord(value) || !isPlace(value["at"], 2) || value["at"].every(isWhiteboardCoordinate);

const itemTypes: ReadonlySet<unknown> = new Set([
  "sticky",
  "text",
  "shape",
  "arrow",
  "pen",
  "picture",
  "frame",
  "card",
] satisfies ReadonlyArray<WhiteboardItemType>);

const targetKinds: ReadonlySet<unknown> = new Set(["doc", "slides", "sheets", "message"]);

/** A target of a kind this app knows, without the ids it needs. */
const isBrokenTarget = (value: unknown) =>
  isPlainRecord(value) &&
  targetKinds.has(value["kind"]) &&
  readWhiteboardCardTarget(value) === null;

/**
 * What of an item of a known type is past a limit or names what it may
 * not. A field of another shape than this app's is a newer app's: the item
 * is kept, and not shown.
 */
const knownItemProblem = (
  item: StudioBoardItem,
  isDeclared: (assetId: string) => boolean,
): StudioBoardProblem | null => {
  const { order, box, text, fontSize, width, points, from, to, assetId, target } = item;
  const frozen = item[studioBoardFrozenKey];
  if (order !== undefined && !isWhiteboardOrderKey(order)) {
    return invalid("An item's order is not one a whiteboard sorts by.");
  }
  if (!hasBoxWithin(box) || !hasEndWithin(from) || !hasEndWithin(to)) {
    return over("An item is too large, or too far from the middle of the whiteboard.");
  }
  if (typeof text === "string" && text.length > whiteboardMaxTextLength) {
    return over(`An item's text cannot be over ${whiteboardMaxTextLength} characters.`);
  }
  if (
    !isWithin(fontSize, whiteboardMinFontSize, whiteboardMaxFontSize) ||
    !isWithin(width, 0.25, whiteboardMaxPenWidth)
  ) {
    return over("An item's text or line is too small or too large.");
  }
  if (typeof points === "string" && !isPackedWhiteboardPoints(base64ToBytes(points))) {
    return over("A pen stroke has no points, or too many.");
  }
  if (typeof assetId === "string" && !(isSafeAssetRefId(assetId) && isDeclared(assetId))) {
    return {
      code: "unauthorized_asset",
      message: "A picture on the whiteboard is not one of its declared assets.",
    };
  }
  if (isBrokenTarget(target)) return invalid("A card does not say what it shows.");
  if (frozen === undefined || isNewerStudioFrozenCard(frozen)) return null;
  const read = readStudioFrozenCard(frozen);
  if (read === null) return invalid("A card's copied content does not read, or is too long.");
  return read.body.kind === "picture" && !isDeclared(read.body.assetId)
    ? {
        code: "unauthorized_asset",
        message: "A card's copied picture is not one of the whiteboard's declared assets.",
      }
    : null;
};

export type StudioBoardCheck =
  | { readonly ok: true; readonly body: StudioBoardBody }
  | { readonly ok: false; readonly problem: StudioBoardProblem };

const refuse = (problem: StudioBoardProblem) => ({ ok: false, problem }) as const;

/**
 * Whether `body`, from a file anyone may have written, is a board: every
 * limit of `whiteboard.ts` holds, every id and key is safe, and each
 * picture is one of `declaredAssetIds`. What only a newer app would write
 * passes as long as it is safe to keep.
 */
export const checkStudioBoardBody = (
  body: unknown,
  declaredAssetIds: ReadonlySet<string>,
): StudioBoardCheck => {
  if (!isPlainRecord(body)) return refuse(invalid("A whiteboard's body must be an object."));
  const { version, look, items } = body;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 1e8) {
    return refuse(invalid("The whiteboard does not say which format it has."));
  }
  if (typeof look !== "string" || look.length > maxNameLength) {
    return refuse(invalid("The whiteboard does not say how it looks."));
  }
  if (!Array.isArray(items)) return refuse(invalid("The whiteboard has no list of items."));
  if (items.length > whiteboardMaxItems) {
    return refuse(over(`A whiteboard holds at most ${whiteboardMaxItems} items.`));
  }
  if (Object.keys(body).length > maxBoardEntries) {
    return refuse(over("The whiteboard has too many properties."));
  }
  if (Object.keys(body).some((key) => formatMarkerPattern.test(key))) {
    return refuse(invalid("The whiteboard uses a forbidden property name."));
  }
  const problem = plainProblem(body, 0);
  if (problem !== null) return refuse(problem);
  const isDeclared = (assetId: string) => declaredAssetIds.has(assetId);
  const ids = new Set<string>();
  const read: Array<StudioBoardItem> = [];
  for (const item of items as ReadonlyArray<unknown>) {
    if (!isPlainRecord(item)) return refuse(invalid("An item of the whiteboard is not an object."));
    const { id, points } = item;
    if (!isWhiteboardItemId(id)) return refuse(invalid("An item's id is missing or not safe."));
    if (ids.has(id)) return refuse(invalid("Two items of the whiteboard have the same id."));
    ids.add(id);
    if (typeof points === "string" && !base64Pattern.test(points)) {
      return refuse(invalid("A pen stroke's points are not base64."));
    }
    const known: StudioBoardItem = { ...item, id };
    if (version <= studioBoardVersion && itemTypes.has(item["type"])) {
      const itemProblem = knownItemProblem(known, isDeclared);
      if (itemProblem !== null) return refuse(itemProblem);
    }
    read.push(known);
  }
  return { ok: true, body: { ...body, version, look, items: read.sort(byId) } };
};

/** The words on a board, back to front, for search. Never what a card shows. */
export const studioBoardTexts = (body: StudioBoardBody): ReadonlyArray<string> =>
  body.items
    .flatMap(({ id, order, text }) =>
      typeof text === "string" && text.trim() !== ""
        ? [{ id, order: typeof order === "string" ? order : "", text: text.trim() }]
        : [],
    )
    .sort(compareWhiteboardOrder)
    .map(({ text }) => text);

const lines = (entries: ReadonlyArray<string>, indent: string) =>
  entries.map((entry) => `${indent}${entry}`).join(",\n");

const property = (key: string, value: string) => `${JSON.stringify(key)}: ${value}`;

/**
 * The file of a whiteboard: sorted keys, and each item on a line of its
 * own, so a small edit is a small difference between two files.
 */
export const stringifyStudioBoardFile = (document: StudioDocumentEnvelope): string => {
  const sorted = (record: Json) =>
    Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
  const itemsOf = (items: unknown) =>
    Array.isArray(items) && items.length > 0
      ? `[\n${lines(items.map(canonicalJsonStringify), "      ")}\n    ]`
      : "[]";
  const bodyOf = (body: Json) =>
    `{\n${lines(
      sorted(body).map((key) =>
        property(key, key === "items" ? itemsOf(body[key]) : canonicalJsonStringify(body[key])),
      ),
      "    ",
    )}\n  }`;
  const whole: Json = { ...document };
  return `{\n${lines(
    sorted(whole).map((key) =>
      property(
        key,
        key === "body" && isPlainRecord(whole[key])
          ? bodyOf(whole[key])
          : canonicalJsonStringify(whole[key]),
      ),
    ),
    "  ",
  )}\n}\n`;
};
