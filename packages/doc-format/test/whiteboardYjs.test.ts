import type { WhiteboardItem } from "@zeke/shared/whiteboard";
import {
  whiteboardMaxItems,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
} from "@zeke/shared/whiteboard";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  readWhiteboardFromYDoc,
  reorderWhiteboardItems,
  setWhiteboardArrowEnd,
  setWhiteboardCardTarget,
  setWhiteboardItemBoxes,
  setWhiteboardLook,
  styleWhiteboardItems,
  whiteboardFromYjsUpdate,
  whiteboardItemText,
  whiteboardRootNames,
  whiteboardToYjsUpdate,
  whiteboardUndoScope,
  writeWhiteboardText,
} from "../src/whiteboardEditing.ts";
import { yMapAt } from "../src/yjsEntries.ts";
import { boardOf, cardDocId, docOfBoard, everyItemBoard } from "./whiteboardFixtures.ts";

/** Writing and reading a whiteboard's Yjs layout, alone and by two people at once. */

type ItemOf<Type> = Extract<WhiteboardItem, { type: Type }>;

const isOfType = <Type extends WhiteboardItem["type"]>(
  item: WhiteboardItem | undefined,
  type: Type,
): item is ItemOf<Type> => item?.type === type;

const itemOf = <Type extends WhiteboardItem["type"]>(
  ydoc: Y.Doc,
  id: string,
  type: Type,
): ItemOf<Type> => {
  const item = readWhiteboardFromYDoc(ydoc).items.find((one) => one.id === id);
  if (!isOfType(item, type)) throw new Error(`No ${type} ${id}.`);
  return item;
};

const idsOf = (ydoc: Y.Doc) => readWhiteboardFromYDoc(ydoc).items.map((item) => item.id);

const itemsMap = (ydoc: Y.Doc) => ydoc.getMap<unknown>(whiteboardRootNames.items);

/** Two copies of a board, and `sync`, which gives each the other's edits. */
const twoPeople = (board = everyItemBoard) => {
  const ada = docOfBoard(board);
  const ben = docOfBoard({ look: "clean", items: [], unreadable: 0 });
  const sync = () => {
    const [fromAda, fromBen] = [Y.encodeStateAsUpdate(ada), Y.encodeStateAsUpdate(ben)];
    Y.applyUpdate(ada, fromBen);
    Y.applyUpdate(ben, fromAda);
    expect(readWhiteboardFromYDoc(ada)).toEqual(readWhiteboardFromYDoc(ben));
  };
  Y.applyUpdate(ben, Y.encodeStateAsUpdate(ada));
  return { ada, ben, sync };
};

/** An arrow whose ends name `from` and `to`, whatever those are. */
const loose = (id: string, from: string, to: string) => ({
  id,
  type: "arrow" as const,
  color: "ink" as const,
  from: { itemId: from, at: [10, 10] as const },
  to: { itemId: to, at: [50, 50] as const },
});

describe("a whiteboard's Yjs layout", () => {
  it("reads back every item type as written", () => {
    expect(whiteboardFromYjsUpdate(whiteboardToYjsUpdate(everyItemBoard))).toEqual(everyItemBoard);
  });

  it("is an empty clean board when nothing was written", () => {
    expect(readWhiteboardFromYDoc(new Y.Doc())).toEqual({
      look: "clean",
      items: [],
      unreadable: 0,
    });
  });

  it("adds items in front, in order, each with its own id", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const { id: _id, order: _order, ...sticky } = itemOf(ydoc, "sticky", "sticky");
    const ids = addWhiteboardItems(ydoc, [sticky, { ...sticky, text: "Second" }]);
    expect(ids).toHaveLength(2);
    expect(idsOf(ydoc).slice(-2)).toEqual(ids);
    expect(itemOf(ydoc, ids![1]!, "sticky").text).toBe("Second");
  });

  it("stores only where a card points, whatever else came with its target", () => {
    const target = { kind: "doc" as const, docId: cardDocId, title: "Secret", excerpt: "Frozen" };
    const ydoc = new Y.Doc();
    addWhiteboardItems(ydoc, [{ id: "new", type: "card", box: [0, 0, 1, 1], target }]);
    const copy = docOfBoard(boardOf([{ id: "copy", type: "card", box: [0, 0, 1, 1], target }]));
    for (const [board, id] of [
      [ydoc, "new"],
      [copy, "copy"],
    ] as const) {
      expect(yMapAt(itemsMap(board), id)?.get("target")).toEqual({ kind: "doc", docId: cardDocId });
    }
  });

  it("points a card elsewhere in one step, and stores only ids then too", () => {
    const ydoc = new Y.Doc();
    const docId = "11111111-1111-4111-8111-111111111111";
    const [id, other] = addWhiteboardItems(ydoc, [
      { type: "card", box: [0, 0, 300, 200], target: { kind: "slides", docId } },
      { type: "sticky", box: [0, 0, 100, 100], color: "yellow", text: "" },
    ])!;
    const frozen = { kind: "slides", docId, slideId: "s2", title: "Secret" } as const;
    setWhiteboardCardTarget(ydoc, id!, frozen);
    setWhiteboardCardTarget(ydoc, other!, frozen);
    const [card, sticky] = readWhiteboardFromYDoc(ydoc).items;
    expect(card).toMatchObject({ target: { kind: "slides", docId, slideId: "s2" } });
    expect(sticky).not.toHaveProperty("target");
    expect(JSON.stringify(ydoc.getMap("items").toJSON())).not.toContain("Secret");
  });

  it("adds none past the most items a board holds", () => {
    const ydoc = new Y.Doc();
    const sticky = { type: "sticky", box: [0, 0, 1, 1], color: "yellow", text: "" } as const;
    expect(
      addWhiteboardItems(
        ydoc,
        Array.from({ length: whiteboardMaxItems }, () => sticky),
      ),
    ).toHaveLength(whiteboardMaxItems);
    expect(addWhiteboardItems(ydoc, [sticky])).toBeNull();
    expect(itemsMap(ydoc).size).toBe(whiteboardMaxItems);
  });

  it("adds nothing for no items, also on a board that is over full", () => {
    const ydoc = new Y.Doc();
    for (let index = 0; index <= whiteboardMaxItems; index += 1) itemsMap(ydoc).set(`i${index}`, 1);
    const transactions = vi.fn<() => void>();
    ydoc.on("beforeTransaction", transactions);
    expect(addWhiteboardItems(ydoc, [])).toEqual([]);
    expect(transactions).not.toHaveBeenCalled();
  });

  it("goes over the board once to add in front, and not at all for items with their own order", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const items = itemsMap(ydoc);
    const passes = (["entries", "values", "keys", "forEach"] as const).map((name) =>
      vi.spyOn(items, name),
    );
    const passCount = () => passes.reduce((total, pass) => total + pass.mock.calls.length, 0);
    const sticky = { type: "sticky", box: [0, 0, 1, 1], color: "yellow", text: "" } as const;
    addWhiteboardItems(ydoc, [{ ...sticky, id: "back", order: "0" }]);
    expect(passCount()).toBe(0);
    addWhiteboardItems(ydoc, [{ ...sticky, id: "front" }, sticky]);
    expect(passCount()).toBe(1);
    expect(idsOf(ydoc)[0]).toBe("back");
    expect(idsOf(ydoc).at(-2)).toBe("front");
  });

  it("writes a move as one entry per item, and nothing when nothing changes", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const updates: Array<Uint8Array> = [];
    ydoc.on("update", (update: Uint8Array) => updates.push(update));
    moveWhiteboardItems(ydoc, ["sticky"], 10.1, -5);
    expect(itemOf(ydoc, "sticky", "sticky").box).toEqual([30, 15, 160, 160]);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.length).toBeLessThan(80);
    moveWhiteboardItems(ydoc, ["sticky", "gone"], 0, 0);
    styleWhiteboardItems(ydoc, ["sticky"], { color: "yellow" });
    reorderWhiteboardItems(ydoc, ["card"], "front");
    deleteWhiteboardItems(ydoc, ["gone"]);
    expect(updates).toHaveLength(1);
  });

  it("moves an arrow's free ends and leaves those at an item", () => {
    const ydoc = docOfBoard(everyItemBoard);
    setWhiteboardArrowEnd(ydoc, "arrow", "to", { itemId: null, at: [500, 500] });
    moveWhiteboardItems(ydoc, ["arrow"], 10, 10);
    const arrow = itemOf(ydoc, "arrow", "arrow");
    expect(arrow.from).toEqual({ itemId: "sticky", at: [180, 100] });
    expect(arrow.to).toEqual({ itemId: null, at: [510, 510] });
  });

  it("moves an arrow's ends the reader frees: at nothing, at an arrow, at an item that does not read", () => {
    const ydoc = docOfBoard(
      boardOf([
        { id: "note", type: "sticky", box: [0, 0, 10, 10], color: "yellow", text: "" },
        loose("a", "gone", "b"),
        loose("b", "broken", "note"),
      ]),
    );
    itemsMap(ydoc).set("broken", new Y.Map([["type", "hologram"]]));
    moveWhiteboardItems(ydoc, ["a", "b"], 5, 5);
    expect(itemOf(ydoc, "a", "arrow")).toMatchObject({
      from: { itemId: null, at: [15, 15] },
      to: { itemId: null, at: [55, 55] },
    });
    expect(itemOf(ydoc, "b", "arrow")).toMatchObject({
      from: { itemId: null, at: [15, 15] },
      to: { itemId: "note", at: [50, 50] },
    });
  });

  it("gives items new boxes, within the board, and leaves arrows alone", () => {
    const ydoc = docOfBoard(everyItemBoard);
    const arrow = JSON.stringify(yMapAt(itemsMap(ydoc), "arrow"));
    setWhiteboardItemBoxes(
      ydoc,
      new Map([
        ["sticky", [1, 2, 30, 40]],
        ["pen", [5.1, 5.1, 60, 1e9]],
        ["arrow", [1, 2, 3, 4]],
        ["gone", [1, 2, 3, 4]],
      ]),
    );
    expect(itemOf(ydoc, "sticky", "sticky").box).toEqual([1, 2, 30, 40]);
    expect(itemOf(ydoc, "pen", "pen").box).toEqual([5, 5, 60, whiteboardMaxSize]);
    expect(JSON.stringify(yMapAt(itemsMap(ydoc), "arrow"))).toBe(arrow);
    expect(itemsMap(ydoc).has("gone")).toBe(false);
  });

  it("restyles only the items that have the property", () => {
    const ydoc = docOfBoard(everyItemBoard);
    styleWhiteboardItems(ydoc, ["shape", "text", "pen", "picture"], {
      color: "ink",
      shape: "ellipse",
      fontSize: 40,
      width: 12,
    });
    expect(itemOf(ydoc, "shape", "shape")).toMatchObject({ color: "ink", shape: "ellipse" });
    expect(itemOf(ydoc, "text", "text")).toMatchObject({ color: "ink", fontSize: 40 });
    expect(itemOf(ydoc, "pen", "pen")).toMatchObject({ color: "ink", width: 12 });
    expect(new Set(yMapAt(itemsMap(ydoc), "picture")?.keys())).toEqual(
      new Set(["type", "order", "box", "assetId"]),
    );
  });

  it("frees an arrow's end where it touched the deleted item", () => {
    const ydoc = docOfBoard(
      boardOf([
        { id: "a", type: "sticky", box: [0, 0, 100, 100], color: "yellow", text: "" },
        { id: "b", type: "sticky", box: [300, 0, 100, 100], color: "yellow", text: "" },
        {
          id: "arrow",
          type: "arrow",
          color: "ink",
          from: { itemId: "a", at: [0, 0] },
          to: { itemId: "b", at: [0, 0] },
        },
      ]),
    );
    deleteWhiteboardItems(ydoc, ["b"]);
    expect(itemOf(ydoc, "arrow", "arrow")).toMatchObject({
      from: { itemId: "a" },
      to: { itemId: null, at: [300, 50] },
    });
  });

  it("changes only what differs in a text, never half a character", () => {
    const ydoc = docOfBoard(
      boardOf([{ id: "a", type: "sticky", box: [0, 0, 1, 1], color: "yellow", text: "ab 😀 cd" }]),
    );
    const text = whiteboardItemText(ydoc, "a")!;
    const deltas: Array<unknown> = [];
    text.observe((event) => deltas.push(event.delta));
    writeWhiteboardText(text, "ab 😃 cd");
    expect(text.toJSON()).toBe("ab 😃 cd");
    expect(deltas).toEqual([[{ retain: 3 }, { delete: 2 }, { insert: "😃" }]]);
    for (const next of ["", "aa", "aaa", "😃😀", "😀", "😀😀", "x".repeat(20)]) {
      writeWhiteboardText(text, next);
      expect(text.toJSON()).toBe(next);
    }
    writeWhiteboardText(text, "y".repeat(whiteboardMaxTextLength + 5));
    expect(text.length).toBe(whiteboardMaxTextLength);
  });

  it("undoes one person's own edits only", () => {
    const { ada, ben, sync } = twoPeople();
    const me = {};
    const undo = new Y.UndoManager(whiteboardUndoScope(ada), { trackedOrigins: new Set([me]) });
    deleteWhiteboardItems(ada, ["shape"], me);
    moveWhiteboardItems(ben, ["sticky"], 50, 0);
    sync();
    undo.undo();
    sync();
    expect(itemOf(ben, "shape", "shape").text).toBe("Ready?");
    expect(itemOf(ben, "arrow", "arrow").to.itemId).toBe("shape");
    expect(itemOf(ben, "sticky", "sticky").box[0]).toBe(70);
  });
});

describe("two people editing one whiteboard at once", () => {
  it("both keep their moves of different items, and one move of the same item wins whole", () => {
    const { ada, ben, sync } = twoPeople();
    moveWhiteboardItems(ada, ["sticky", "text"], 100, 0);
    moveWhiteboardItems(ben, ["sticky", "shape"], 0, 100);
    sync();
    expect(itemOf(ada, "text", "text").box.slice(0, 2)).toEqual([300, 20]);
    expect(itemOf(ada, "shape", "shape").box.slice(0, 2)).toEqual([200, 200]);
    expect([
      [120, 20],
      [20, 120],
    ]).toContainEqual(itemOf(ada, "sticky", "sticky").box.slice(0, 2));
  });

  it("both keep what they type in one sticky", () => {
    const { ada, ben, sync } = twoPeople();
    writeWhiteboardText(whiteboardItemText(ada, "sticky")!, "Please Ship it");
    writeWhiteboardText(whiteboardItemText(ben, "sticky")!, "Ship it today");
    sync();
    expect(itemOf(ada, "sticky", "sticky").text).toBe("Please Ship it today");
  });

  it("both keep a move, a restyle and typing on one item", () => {
    const { ada, ben, sync } = twoPeople();
    moveWhiteboardItems(ada, ["shape"], 10, 10);
    writeWhiteboardText(whiteboardItemText(ada, "shape")!, "Ready now?");
    styleWhiteboardItems(ben, ["shape"], { color: "ink", shape: "rect" });
    sync();
    expect(itemOf(ben, "shape", "shape")).toMatchObject({
      box: [210, 110, 120, 80],
      color: "ink",
      shape: "rect",
      text: "Ready now?",
    });
  });

  it("a delete wins over another person's edits of the item", () => {
    const { ada, ben, sync } = twoPeople();
    deleteWhiteboardItems(ada, ["sticky"]);
    moveWhiteboardItems(ben, ["sticky"], 10, 10);
    writeWhiteboardText(whiteboardItemText(ben, "sticky")!, "Still here");
    setWhiteboardItemBoxes(ben, new Map([["sticky", [0, 0, 10, 10]]]));
    sync();
    expect(idsOf(ada)).not.toContain("sticky");
    expect(readWhiteboardFromYDoc(ada).unreadable).toBe(0);
  });

  it("an arrow pointed at an item as it is deleted stays, its end free", () => {
    const { ada, ben, sync } = twoPeople();
    deleteWhiteboardItems(ada, ["picture"]);
    setWhiteboardArrowEnd(ben, "arrow", "to", { itemId: "picture", at: [400, 175] });
    sync();
    expect(itemOf(ada, "arrow", "arrow").to).toEqual({ itemId: null, at: [400, 175] });
  });

  it("both bring items to the front, in one order for everyone, the rest untouched", () => {
    const { ada, ben, sync } = twoPeople();
    const before = new Map(readWhiteboardFromYDoc(ada).items.map((item) => [item.id, item.order]));
    reorderWhiteboardItems(ada, ["shape", "frame"], "front");
    reorderWhiteboardItems(ben, ["text"], "front");
    reorderWhiteboardItems(ben, ["card"], "back");
    sync();
    const ids = idsOf(ada);
    expect(ids[0]).toBe("card");
    expect(new Set(ids.slice(-3))).toEqual(new Set(["frame", "shape", "text"]));
    expect(ids.indexOf("frame")).toBeLessThan(ids.indexOf("shape"));
    const after = new Map(readWhiteboardFromYDoc(ada).items.map((item) => [item.id, item.order]));
    for (const id of ["sticky", "arrow", "pen", "picture"]) {
      expect(after.get(id)).toBe(before.get(id));
    }
  });

  it("one look wins for the whole board", () => {
    const { ada, ben, sync } = twoPeople();
    setWhiteboardLook(ada, "clean");
    setWhiteboardLook(ben, "sketchy");
    sync();
    expect(readWhiteboardFromYDoc(ada).look).toBe(readWhiteboardFromYDoc(ben).look);
  });
});
