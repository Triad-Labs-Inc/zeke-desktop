import {
  deleteWhiteboardItems,
  moveWhiteboardItems,
  readWhiteboardFromYDoc,
  reorderWhiteboardItems,
  whiteboardFormatVersionKey,
} from "@zeke/doc-format/whiteboardEditing";
import { whiteboardMaxItems } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { type BoardChange, BoardModel } from "../src/boardModel.ts";
import { arrow, boardWith, copyOf, itemOf, sticky } from "./helpers.ts";

const idsOf = (model: BoardModel) => model.ordered.map(({ id }) => id);

/** The model holds exactly what a fresh reading of the document gives. */
const expectInStep = (model: BoardModel) => {
  expect(idsOf(model)).toEqual(readWhiteboardFromYDoc(model.ydoc).items.map(({ id }) => id));
  expect(model.ordered.map(({ rank }) => rank)).toEqual(model.ordered.map((_, index) => index));
};

describe("the board's items", () => {
  it("reads only what changed", () => {
    const ydoc = boardWith(Array.from({ length: 300 }, (_, i) => sticky(`s${i}`, i * 120, 0)));
    const model = new BoardModel(ydoc);
    expect(model.readCount).toBe(300);
    moveWhiteboardItems(ydoc, ["s7"], 10, 0);
    ydoc.getMap<Y.Map<unknown>>("items").get("s9")!.set("color", "blue");
    expect(model.readCount).toBe(302);
    expect(model.item("s7")).toMatchObject({ box: [850, 0, 100, 100] });
    expect(model.item("s9")).toMatchObject({ color: "blue" });
  });

  it("stays in step through adding, moving, reordering, deleting and others' edits", () => {
    const ydoc = boardWith([sticky("a", 0, 0), sticky("b", 200, 0), sticky("c", 400, 0)]);
    const model = new BoardModel(ydoc);
    const { other, sync } = copyOf(ydoc);
    reorderWhiteboardItems(ydoc, ["a"], "front");
    expectInStep(model);
    expect(idsOf(model)).toEqual(["b", "c", "a"]);
    reorderWhiteboardItems(other, ["c"], "back");
    deleteWhiteboardItems(other, ["b"]);
    sync();
    expectInStep(model);
    expect(model.get("b")).toBeUndefined();
    moveWhiteboardItems(ydoc, ["a"], 5_000, 5_000);
    expect(model.within({ left: 0, top: 0, right: 100, bottom: 100 })).toEqual([]);
    expect(
      model.within({ left: 5_000, top: 5_000, right: 5_001, bottom: 5_001 }).map(({ id }) => id),
    ).toEqual(["a"]);
  });

  it("keeps an arrow at the items it points to, whoever moves them", () => {
    const ydoc = boardWith([sticky("a", 0, 0), sticky("b", 400, 0), arrow("arrow", "a", "b")]);
    const model = new BoardModel(ydoc);
    moveWhiteboardItems(ydoc, ["b"], 0, 1_000);
    expect(model.get("arrow")!.bounds.bottom).toBeGreaterThan(900);
    deleteWhiteboardItems(ydoc, ["b"]);
    expect(model.item("arrow")).toMatchObject({ to: { itemId: null } });
  });

  it("frees an arrow whose item someone else deleted at the same moment", () => {
    const ydoc = boardWith([sticky("a", 0, 0), arrow("arrow", "a", [300, 300])]);
    const model = new BoardModel(ydoc);
    const { other, sync } = copyOf(ydoc);
    ydoc.getMap("items").delete("a");
    expect(model.get("arrow")!.bounds.left).toBeLessThanOrEqual(0);
    moveWhiteboardItems(other, ["arrow"], 10, 10);
    sync();
    const { start } = model.curveOf(
      itemOf({ items: () => model.ordered.map(({ item }) => item) }, "arrow", "arrow"),
    );
    expect(start).toEqual([0, 0]);
    const { left, right } = model.get("arrow")!.bounds;
    expect(left).toBeLessThanOrEqual(0);
    expect(right).toBeGreaterThanOrEqual(310);
  });

  it("leaves alone what it cannot read", () => {
    const ydoc = boardWith([sticky("a", 0, 0)]);
    const newer = new Y.Map<unknown>([
      ["type", "hologram"],
      ["order", "zz"],
    ]);
    ydoc.getMap("items").set("future", newer);
    const model = new BoardModel(ydoc);
    expect(idsOf(model)).toEqual(["a"]);
    expect(model.storedCount).toBe(2);
    expect(newer.get("type")).toBe("hologram");
  });

  it("says who made a change", () => {
    const ydoc = boardWith([sticky("a", 0, 0)]);
    const model = new BoardModel(ydoc);
    const changes: Array<BoardChange> = [];
    model.subscribe((change) => changes.push(change));
    const { other, sync } = copyOf(ydoc);
    moveWhiteboardItems(ydoc, ["a"], 1, 0);
    sync();
    moveWhiteboardItems(other, ["a"], 1, 0);
    sync();
    expect(changes.map(({ local }) => local)).toEqual([true, false]);
  });

  it("knows a board of a newer format", () => {
    const ydoc = boardWith([]);
    const model = new BoardModel(ydoc);
    expect(model.isNewerFormat).toBe(false);
    ydoc.getMap("whiteboard").set(whiteboardFormatVersionKey(99), true);
    expect(model.isNewerFormat).toBe(true);
  });

  it("shows the same items as every client when two people overfill the board", () => {
    const ydoc = boardWith(
      Array.from({ length: whiteboardMaxItems - 1 }, (_, i) => sticky(`s${i}`, i, 0)),
    );
    const model = new BoardModel(ydoc);
    const { other, sync } = copyOf(ydoc);
    const one = boardWith([sticky("extra1", 0, 0)])
      .getMap<Y.Map<unknown>>("items")
      .get("extra1")!;
    const two = boardWith([sticky("extra2", 0, 0)])
      .getMap<Y.Map<unknown>>("items")
      .get("extra2")!;
    one.set("order", "zzzzz1");
    two.set("order", "zzzzz2");
    ydoc.getMap("items").set("extra1", one.clone());
    other.getMap("items").set("extra2", two.clone());
    sync();
    expect(model.size).toBe(whiteboardMaxItems);
    expect(model.get("extra1")).toBeDefined();
    expect(model.get("extra2")).toBeUndefined();
    deleteWhiteboardItems(ydoc, ["s0"]);
    expect(model.get("extra2")).toBeDefined();
  });
});
