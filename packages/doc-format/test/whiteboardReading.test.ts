import { docKindFormatVersions } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { whiteboardMaxItems, whiteboardSizeWarningShare } from "@zeke/shared/whiteboard";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addWhiteboardItems,
  applyWhiteboardCommentAnchorToYDoc,
  collectWhiteboardImageIdsFromYjsUpdate,
  deleteWhiteboardItems,
  extractWhiteboardBlocks,
  inspectWhiteboardUpdateFormat,
  moveWhiteboardItems,
  readWhiteboardCommentAnchors,
  readWhiteboardFromYDoc,
  rewriteWhiteboardImageIdsInYjsUpdate,
  stripWhiteboardCommentAnchorsFromYjsUpdate,
  storedWhiteboardCommentPlaces,
  whiteboardFormatVersionKey,
  whiteboardFromYjsUpdate,
  whiteboardRootNames,
  whiteboardSearchTextMaxLength,
  whiteboardToYjsUpdate,
  whiteboardUndoScope,
} from "../src/whiteboard.ts";
import { assetId, boardOf, busyBoard, docOfBoard, everyItemBoard } from "./whiteboardFixtures.ts";

/**
 * What the server and every client read out of a whiteboard's Yjs state:
 * nothing in it may crash a reader, whoever wrote it.
 */

const itemsOf = (ydoc: Y.Doc) => ydoc.getMap<unknown>(whiteboardRootNames.items);

/** A board with only the raw entries given. */
const rawBoard = (entries: Record<string, unknown>): Y.Doc => {
  const ydoc = new Y.Doc();
  for (const [id, value] of Object.entries(entries)) itemsOf(ydoc).set(id, value);
  return ydoc;
};

const raw = (entries: Record<string, unknown>) => new Y.Map(Object.entries(entries));
const sticky = (patch: Record<string, unknown> = {}) =>
  raw({
    type: "sticky",
    order: "V0001abc",
    box: [0, 0, 10, 10],
    color: "yellow",
    text: new Y.Text("Note"),
    ...patch,
  });

const picture = (imageId: string) => sticky({ type: "picture", assetId: imageId });

const end = (itemId: string) => ({ itemId, at: [1, 2] });

describe("a whiteboard with entries that do not read", () => {
  const unreadable: Record<string, () => unknown> = {
    "not a map": () => "sticky",
    "a type nobody knows": () => sticky({ type: "hologram" }),
    "no type": () => raw({ order: "V", box: [0, 0, 1, 1] }),
    "no order": () => raw({ type: "sticky", box: [0, 0, 1, 1] }),
    "an order of other characters": () => sticky({ order: "V 1" }),
    "an endless order": () => sticky({ order: "V".repeat(1_001) }),
    "a box of text": () => sticky({ box: "0,0,1,1" }),
    "a short box": () => sticky({ box: [0, 0, 1] }),
    "a box that is no number": () => sticky({ box: [0, Number.NaN, 1, 1] }),
    "an endless box": () => sticky({ box: [0, 0, Number.POSITIVE_INFINITY, 1] }),
    "a box off the board": () => sticky({ box: [1e300, 0, 1, 1] }),
    "a negative size": () => sticky({ box: [0, 0, -1, 1] }),
    "a shape nobody knows": () => sticky({ type: "shape", shape: "blob" }),
    "a sticky with a plain string for text": () => sticky({ text: "a plain string" }),
    "a sticky with no text": () => raw({ type: "sticky", order: "V", box: [0, 0, 1, 1] }),
    "a text whose text is a map": () => sticky({ type: "text", text: new Y.Map() }),
    "a shape with no text": () => sticky({ type: "shape", shape: "rect", text: null }),
    "a frame with no title": () => sticky({ type: "frame", text: 7 }),
    "a stroke with no points": () => sticky({ type: "pen" }),
    "a stroke with half a point": () => sticky({ type: "pen", points: new Uint8Array(3) }),
    "a picture with a bad image id": () => sticky({ type: "picture", assetId: "../../secret" }),
    "a card with no target": () => sticky({ type: "card" }),
    "a card at a URL": () => sticky({ type: "card", target: { kind: "url", docId: "x" } }),
    "an arrow with one end": () => sticky({ type: "arrow", from: { at: [0, 0] } }),
    "an arrow to nowhere": () => sticky({ type: "arrow", from: { at: [0, 0] }, to: { at: [0] } }),
  };

  it.each(Object.entries(unreadable))("skips %s and leaves it stored", (_name, make) => {
    const ydoc = rawBoard({ bad: make(), good: sticky() });
    const before = Y.encodeStateVector(ydoc);
    const board = readWhiteboardFromYDoc(ydoc);
    expect(board.items.map((item) => item.id)).toEqual(["good"]);
    expect(board.unreadable).toBe(1);
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
    expect(itemsOf(ydoc).has("bad")).toBe(true);
  });

  it("skips an id that is not one, or names an object's own parts", () => {
    const ydoc = rawBoard({ "": sticky(), "a/b": sticky(), [`x${"y".repeat(200)}`]: sticky() });
    itemsOf(ydoc).set("constructor", sticky());
    expect(readWhiteboardFromYDoc(ydoc).items.map((item) => item.id)).toEqual([]);
  });

  it("falls back for a look that does not read", () => {
    const ydoc = rawBoard({
      a: sticky({ color: "javascript:" }),
      b: sticky({ type: "text", order: "W", fontSize: 1e9 }),
    });
    ydoc.getMap<unknown>(whiteboardRootNames.meta).set("look", 7);
    const board = readWhiteboardFromYDoc(ydoc);
    expect(board).toMatchObject({
      look: "clean",
      items: [{ color: "yellow" }, { fontSize: 24 }],
    });
  });

  it("takes the image ids a deck takes", () => {
    const ydoc = rawBoard({
      a: picture("image.v2:hero"),
      b: picture("x".repeat(100)),
      c: picture("https://example.com/a.png"),
      d: picture("a/b"),
    });
    const board = readWhiteboardFromYDoc(ydoc);
    expect(board.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(board.unreadable).toBe(2);
  });

  it("reads roots of another type as an empty board", () => {
    const ydoc = new Y.Doc();
    ydoc.getText("items").insert(0, "text");
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
    expect(readWhiteboardFromYDoc(copy).items).toEqual([]);
  });

  it("frees an arrow's end at an arrow, or at an item that does not read", () => {
    const ydoc = rawBoard({
      a: sticky({ type: "arrow", from: end("a"), to: end("bad") }),
      bad: sticky({ box: null }),
    });
    expect(readWhiteboardFromYDoc(ydoc).items).toMatchObject([
      { from: { itemId: null, at: [1, 2] }, to: { itemId: null, at: [1, 2] } },
    ]);
  });

  it("reads at most whiteboardMaxItems items, those at the back", () => {
    const entries = Object.fromEntries(
      Array.from({ length: whiteboardMaxItems + 3 }, (_, index) => [
        `i${index}`,
        sticky({ order: `V${String(index).padStart(6, "0")}` }),
      ]),
    );
    const board = readWhiteboardFromYDoc(rawBoard(entries));
    expect(board.items).toHaveLength(whiteboardMaxItems);
    expect(board.items.at(-1)!.id).toBe(`i${whiteboardMaxItems - 1}`);
  });
});

/** The blocks of a board of `readable` stickies and `broken` ones whose text does not read. */
const blocksWith = (readable: number, broken: number) => {
  const ydoc = new Y.Doc();
  for (let index = 0; index < readable; index += 1) itemsOf(ydoc).set(`good${index}`, sticky());
  for (let index = 0; index < broken; index += 1) {
    itemsOf(ydoc).set(`bad${index}`, sticky({ text: "a plain string" }));
  }
  return extractWhiteboardBlocks(readWhiteboardFromYDoc(ydoc))?.length ?? null;
};

describe("a whiteboard's readable copy", () => {
  it("is one block per item with text, back to front, and nothing of a card", () => {
    expect(extractWhiteboardBlocks(everyItemBoard)).toEqual([
      { blockId: "frame", kind: "heading2", position: 0, text: "Launch" },
      { blockId: "sticky", kind: "paragraph", position: 1, text: "Ship it" },
      { blockId: "text", kind: "paragraph", position: 2, text: "Plan" },
      { blockId: "shape", kind: "paragraph", position: 3, text: "Ready?" },
    ]);
  });

  it("is empty for an empty board, and null when nothing on it reads", () => {
    expect(extractWhiteboardBlocks(readWhiteboardFromYDoc(new Y.Doc()))).toEqual([]);
    const newer = rawBoard({ a: sticky({ type: "hologram" }) });
    expect(extractWhiteboardBlocks(readWhiteboardFromYDoc(newer))).toBeNull();
    itemsOf(newer).set("b", sticky());
    expect(extractWhiteboardBlocks(readWhiteboardFromYDoc(newer))).toEqual([
      { blockId: "b", kind: "paragraph", position: 0, text: "Note" },
    ]);
  });

  it("is null when under a fifth of ten or more entries read", () => {
    expect(blocksWith(1, 9)).toBeNull();
    expect(blocksWith(19, 81)).toBeNull();
    expect(blocksWith(2, 8)).toBe(2);
    expect(blocksWith(20, 80)).toBe(20);
    // Too few entries to tell a broken read from a few items of a newer app.
    expect(blocksWith(1, 8)).toBe(1);
    expect(blocksWith(100, 3)).toBe(100);
  });

  it("is empty for a board just cleared", () => {
    const ydoc = docOfBoard(busyBoard(20));
    deleteWhiteboardItems(ydoc, itemsOf(ydoc).keys());
    expect(extractWhiteboardBlocks(readWhiteboardFromYDoc(ydoc))).toEqual([]);
  });

  it("keeps at most whiteboardSearchTextMaxLength characters", () => {
    const board = boardOf(
      Array.from({ length: 15 }, (_, index) => ({
        id: `i${index}`,
        type: "sticky" as const,
        box: [0, 0, 1, 1] as const,
        color: "yellow" as const,
        text: "a".repeat(9_999),
      })),
    );
    const blocks = extractWhiteboardBlocks(board)!;
    expect(blocks.reduce((total, block) => total + block.text.length, 0)).toBe(
      whiteboardSearchTextMaxLength,
    );
  });

  it("leaves out an item whose first character does not fit whole", () => {
    const plain = { type: "sticky", box: [0, 0, 1, 1], color: "yellow" } as const;
    const board = boardOf([
      ...Array.from({ length: 10 }, (_, index) => ({
        ...plain,
        id: `i${index}`,
        text: "a".repeat(index === 0 ? 9_999 : 10_000),
      })),
      { ...plain, id: "last", text: "😀" },
    ]);
    const blocks = extractWhiteboardBlocks(board)!;
    expect(blocks).toHaveLength(10);
    expect(blocks.every((block) => block.text !== "")).toBe(true);
  });
});

/** What an update that marks format `version` needs. */
const marked = (version: number) => {
  const ydoc = new Y.Doc();
  const meta = ydoc.getMap<unknown>(whiteboardRootNames.meta);
  meta.set(whiteboardFormatVersionKey(version), true);
  return inspectWhiteboardUpdateFormat(Y.encodeStateAsUpdate(ydoc));
};

describe("a whiteboard's stored format", () => {
  it("is the first one, and an update that marks one nobody has is refused", () => {
    const first = {
      requiredFormatVersion: docKindFormatVersions.whiteboard,
      empty: false,
    };
    expect(inspectWhiteboardUpdateFormat(whiteboardToYjsUpdate(everyItemBoard))).toEqual(first);
    expect(marked(docKindFormatVersions.whiteboard)).toEqual(first);
    expect(marked(docKindFormatVersions.whiteboard + 1)).toBeNull();
  });

  it("is null for bytes that are no update", () => {
    expect(inspectWhiteboardUpdateFormat(new Uint8Array([255, 1, 2, 3]))).toBeNull();
  });
});

describe("a whiteboard's pictures", () => {
  const newId = "cccccccc-3333-4333-8333-333333333333";

  it("are collected, also from an item that does not read, and renamed for a copy", () => {
    const ydoc = docOfBoard(everyItemBoard);
    itemsOf(ydoc).set("odd", raw({ type: "hologram", assetId: "other-image" }));
    const update = Y.encodeStateAsUpdate(ydoc);
    expect(new Set(collectWhiteboardImageIdsFromYjsUpdate(update))).toEqual(
      new Set([assetId, "other-image"]),
    );
    const copy = rewriteWhiteboardImageIdsInYjsUpdate(update, new Map([[assetId, newId]]));
    expect(collectWhiteboardImageIdsFromYjsUpdate(copy)).toEqual([newId]);
    expect(whiteboardFromYjsUpdate(copy).items).toEqual(
      everyItemBoard.items.map((item) =>
        item.type === "picture" ? { ...item, assetId: newId } : item,
      ),
    );
  });
});

describe("a whiteboard's comment anchors", () => {
  it("stand on an item or a spot, are written once, and go with their item", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const update = applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "shape" }, "c1");
    expect(update).toBeInstanceOf(Uint8Array);
    expect(applyWhiteboardCommentAnchorToYDoc(ydoc, { x: 5, y: -5 }, "c2")).not.toBeNull();
    expect(applyWhiteboardCommentAnchorToYDoc(ydoc, { x: 0, y: 0 }, "c1")).toBeNull();
    expect(applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "gone" }, "c3")).toBeNull();
    expect(applyWhiteboardCommentAnchorToYDoc(ydoc, { x: Number.NaN, y: 0 }, "c4")).toBeNull();
    expect(applyWhiteboardCommentAnchorToYDoc(ydoc, { x: 0, y: 0 }, "")).toBeNull();
    expect([...readWhiteboardCommentAnchors(ydoc)]).toEqual([
      ["c1", { itemId: "shape" }],
      ["c2", { x: 5, y: -5 }],
    ]);
    deleteWhiteboardItems(ydoc, ["shape"]);
    expect([...readWhiteboardCommentAnchors(ydoc).keys()]).toEqual(["c2"]);
    expect([...storedWhiteboardCommentPlaces(ydoc).keys()]).toEqual(["c1", "c2"]);
  });

  it("are out of undo's reach and out of a copy", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const undo = new Y.UndoManager(whiteboardUndoScope(ydoc));
    applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "shape" }, "c1");
    undo.undo();
    expect(readWhiteboardCommentAnchors(ydoc).size).toBe(1);
    itemsOf(ydoc).set("newer", raw({ type: "hologram" }));
    const copy = new Y.Doc();
    Y.applyUpdate(copy, stripWhiteboardCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(ydoc)));
    expect(copy.getMap(whiteboardRootNames.commentAnchors).size).toBe(0);
    expect(readWhiteboardFromYDoc(copy)).toEqual(readWhiteboardFromYDoc(ydoc));
    expect(itemsOf(copy).has("newer")).toBe(true);
  });
});

describe("how much a whiteboard holds", () => {
  /**
   * A realistic board (`busyBoard`), written fresh, takes
   * about 260 bytes an item. An edited board keeps a small record of each
   * overwritten entry, so it fits somewhat fewer.
   */
  it("is 4,609 items when a board starts to warn, and 5,757 at the size limit", () => {
    const { items } = busyBoard(5_758);
    const ydoc = new Y.Doc();
    // The largest client id, so the size does not change from run to run.
    ydoc.clientID = 0xffffffff;
    /** The board's size once it holds the first `count` items. */
    const bytesAt = (count: number) => {
      addWhiteboardItems(ydoc, items.slice(itemsOf(ydoc).size, count));
      return Y.encodeStateAsUpdate(ydoc).length;
    };
    const warning = docMaxEncodedBytes * whiteboardSizeWarningShare;
    expect(bytesAt(4_609)).toBeLessThanOrEqual(warning);
    expect(bytesAt(4_610)).toBeGreaterThan(warning);
    expect(bytesAt(5_757)).toBeLessThanOrEqual(docMaxEncodedBytes);
    expect(bytesAt(5_758)).toBeGreaterThan(docMaxEncodedBytes);
  });

  it("grows by at most 25 bytes for each finished drag of an item", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const before = Y.encodeStateAsUpdate(ydoc).length;
    for (let drag = 0; drag < 1_000; drag += 1) moveWhiteboardItems(ydoc, ["sticky"], 1, 1);
    expect(Y.encodeStateAsUpdate(ydoc).length - before).toBeLessThan(25_000);
  });
});
