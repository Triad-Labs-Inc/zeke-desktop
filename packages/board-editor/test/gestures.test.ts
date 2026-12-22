import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import {
  whiteboardMaxCoordinate,
  whiteboardMaxItems,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardRefusals, typingPauseMs } from "../src/boardEdits.ts";
import { writeWhiteboardText } from "@zeke/doc-format/whiteboardEditing";
import {
  arrow,
  at,
  boardWith,
  click,
  drag,
  itemOf,
  openBoard,
  pen,
  press,
  sticky,
  type TestBoard,
} from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const type = (board: TestBoard, id: string, next: string) => {
  board.controller.edits.type(id, (text: Y.Text, origin) =>
    writeWhiteboardText(text, next, origin),
  );
};

/** Whether one undo takes the board back to `before`, and one redo brings `after` again. */
const expectOneStep = (board: TestBoard, before: unknown) => {
  const after = board.items();
  board.controller.undo();
  expect(board.items()).toEqual(before);
  board.controller.redo();
  expect(board.items()).toEqual(after);
};

const two = () => boardWith([sticky("a", 100, 100), sticky("b", 300, 100)]);

describe("dragging", () => {
  it("writes once, when it ends, as one undo step", () => {
    const board = openBoard(two());
    const before = board.items();
    press(board.controller, [150, 150], [250, 350]);
    expect(board.writes()).toBe(0);
    expect(board.controller.placement().boxes.get("a")).toEqual([200, 300, 100, 100]);
    board.controller.pointerUp(at(250, 350));
    expect(board.writes()).toBe(1);
    expect(board.box("a")).toEqual([200, 300, 100, 100]);
    expect(board.controller.placement().boxes.size).toBe(0);
    expectOneStep(board, before);
  });

  it("brings forward what was grabbed and touches nothing else", () => {
    const board = openBoard(two());
    const other = board.item("b");
    drag(board.controller, [150, 150], [320, 150]);
    expect(board.items().map(({ id }) => id)).toEqual(["b", "a"]);
    expect(board.item("b")).toEqual(other);
  });

  it("is a click when it hardly moves, and writes nothing", () => {
    const board = openBoard(two());
    drag(board.controller, [150, 150], [151, 151]);
    expect(board.writes()).toBe(0);
    expect([...board.controller.selected]).toEqual(["a"]);
  });

  it("moves the whole selection, and an arrow follows the items it holds", () => {
    const board = openBoard(
      boardWith([sticky("a", 100, 100), sticky("b", 300, 100), arrow("arrow", "a", "b")]),
    );
    const arrowBefore = board.controller.model.get("arrow")!.bounds;
    board.controller.selectAll();
    drag(board.controller, [150, 150], [150, 250]);
    expect(board.box("a")).toEqual([100, 200, 100, 100]);
    expect(board.box("b")).toEqual([300, 200, 100, 100]);
    expect(board.item("arrow")).toMatchObject({ from: { itemId: "a" }, to: { itemId: "b" } });
    expect(board.controller.model.get("arrow")!.bounds.top).toBeCloseTo(arrowBefore.top + 100);
  });

  it("stays on the board, keeping the selection's shape", () => {
    const edge = whiteboardMaxCoordinate;
    const board = openBoard(boardWith([sticky("a", edge - 300, 0), sticky("b", edge - 150, 0)]));
    board.controller.setView({ x: edge - 500, y: -200, zoom: 1 });
    board.controller.selectAll();
    drag(board.controller, [250, 250], [900, 250]);
    const [a, b] = [board.box("a")!, board.box("b")!];
    expect(b[0] - a[0]).toBe(150);
    expect(b[0] + b[2]).toBeLessThanOrEqual(edge);
  });

  it("leaves copies with alt, writing them once", () => {
    const board = openBoard(two());
    const before = board.items();
    drag(board.controller, [150, 150], [150, 450], { alt: true });
    expect(board.writes()).toBe(1);
    expect(board.box("a")).toEqual([100, 100, 100, 100]);
    expect(board.items()).toHaveLength(3);
    expect(board.items().at(-1)).toMatchObject({ box: [100, 400, 100, 100] });
    expectOneStep(board, before);
  });

  it("adds up with a move someone else made meanwhile", () => {
    const board = openBoard(two());
    press(board.controller, [150, 150], [250, 150]);
    board.ydoc.transact(() => {
      board.ydoc.getMap<Y.Map<unknown>>("items").get("a")!.set("box", [100, 500, 100, 100]);
    }, "someone else");
    board.controller.pointerUp(at(250, 150));
    expect(board.box("a")).toEqual([200, 500, 100, 100]);
  });

  it("ends quietly when someone deleted the item meanwhile", () => {
    const board = openBoard(two());
    press(board.controller, [150, 150], [250, 150]);
    board.ydoc.getMap("items").delete("a");
    board.controller.pointerUp(at(250, 150));
    expect(board.items().map(({ id }) => id)).toEqual(["b"]);
    expect(board.controller.selected.size).toBe(0);
  });
});

describe("a frame", () => {
  const frame: NewWhiteboardItem = {
    id: "frame",
    type: "frame",
    box: [50, 50, 400, 300],
    color: "white",
    text: "Ideas",
  };

  it("takes what lies in it along, frames within it too, and stays behind them", () => {
    const inner = { ...frame, id: "inner", box: [80, 80, 200, 200] } as const;
    const board = openBoard(
      boardWith([
        frame,
        inner,
        sticky("in", 100, 100),
        sticky("edge", 420, 100),
        sticky("out", 600, 100),
      ]),
    );
    const before = board.items();
    drag(board.controller, [50, 200], [50, 400]);
    expect(board.writes()).toBe(1);
    expect(board.box("frame")).toEqual([50, 250, 400, 300]);
    expect(board.box("inner")).toEqual([80, 280, 200, 200]);
    expect(board.box("in")).toEqual([100, 300, 100, 100]);
    expect(board.box("edge")).toEqual([420, 100, 100, 100]);
    expect(board.box("out")).toEqual([600, 100, 100, 100]);
    expect(board.items().map(({ id }) => id)).toEqual(["frame", "inner", "in", "edge", "out"]);
    expectOneStep(board, before);
  });

  it("is drawn behind what is there", () => {
    const board = openBoard(two());
    board.controller.setTool("frame");
    drag(board.controller, [80, 80], [500, 400]);
    expect(board.items()[0]).toMatchObject({ type: "frame", box: [80, 80, 420, 320] });
    expect(board.controller.editing).toBe(board.items()[0]!.id);
  });
});

const resized = (item: NewWhiteboardItem, to: readonly [number, number], shift = false) => {
  const board = openBoard(boardWith([item]));
  const before = board.items();
  const [x, y, width, height] = board.box(item.id!)!;
  board.controller.select([item.id!]);
  drag(board.controller, [x + width, y + height], to, { shift });
  expect(board.writes()).toBe(1);
  expectOneStep(board, before);
  return board.item(item.id!)!;
};

describe("resizing", () => {
  it("keeps a picture's shape, whatever is held", () => {
    const picture = { id: "a", type: "picture", box: [0, 0, 200, 100], assetId: "p" } as const;
    expect(resized(picture, [400, 110])).toMatchObject({ box: [0, 0, 400, 200] });
    expect(resized(picture, [400, 110], true)).toMatchObject({ box: [0, 0, 400, 200] });
  });

  it("keeps a sticky square unless shift is held, and a shape free", () => {
    expect(resized(sticky("a", 0, 0), [200, 150])).toMatchObject({ box: [0, 0, 200, 200] });
    expect(resized(sticky("a", 0, 0), [200, 150], true)).toMatchObject({ box: [0, 0, 200, 150] });
    const shape = { type: "shape", shape: "rect", color: "white", text: "" } as const;
    expect(resized({ ...shape, id: "a", box: [0, 0, 100, 100] }, [200, 150])).toMatchObject({
      box: [0, 0, 200, 150],
    });
  });

  it("makes standing text larger", () => {
    const text = { id: "a", type: "text", box: [0, 0, 200, 40], color: "ink" } as const;
    const item = resized({ ...text, fontSize: 24, text: "Hello there" }, [400, 80]);
    expect(item).toMatchObject({ type: "text", fontSize: 48 });
  });

  it("scales a stroke without touching its points", () => {
    const stroke = pen("a", [
      [0, 0],
      [100, 50],
    ]);
    const item = resized(stroke, [200, 100]);
    expect(item).toMatchObject({ box: [0, 0, 200, 100], points: stroke.points });
  });

  it("keeps the opposite corner still, and a smallest size", () => {
    const board = openBoard(boardWith([sticky("a", 200, 200)]));
    board.controller.select(["a"]);
    drag(board.controller, [200, 200], [900, 900]);
    expect(board.box("a")).toEqual([252, 252, 48, 48]);
  });

  it("stops at the largest size", () => {
    const board = openBoard(boardWith([sticky("a", 0, 0, { size: 50_000 })]));
    board.controller.setView({ x: 0, y: 0, zoom: 0.03 });
    board.controller.select(["a"]);
    drag(board.controller, [1_500, 1_500], [9_000, 9_000]);
    expect(board.box("a")).toEqual([0, 0, whiteboardMaxSize, whiteboardMaxSize]);
  });
});

describe("arrows", () => {
  it("hold on to the items they are drawn between", () => {
    const board = openBoard(two());
    const before = board.items();
    board.controller.setTool("arrow");
    press(board.controller, [150, 150], [350, 150]);
    expect(board.controller.preview.target).toBe("b");
    expect(board.writes()).toBe(0);
    board.controller.pointerUp(at(350, 150));
    expect(board.items().at(-1)).toMatchObject({ from: { itemId: "a" }, to: { itemId: "b" } });
    expect(board.controller.snapshot().tool).toBe("select");
    expectOneStep(board, before);
  });

  it("are not made by a click on nothing", () => {
    const board = openBoard(two());
    board.controller.setTool("arrow");
    click(board.controller, 600, 600);
    expect(board.items()).toHaveLength(2);
  });

  it("let go of an item when their end is dragged away, once", () => {
    const board = openBoard(
      boardWith([sticky("a", 100, 100), sticky("b", 500, 100), arrow("arrow", "a", "b")]),
    );
    const before = board.items();
    board.controller.select(["arrow"]);
    const end = board.controller.handles().find((each) => each.kind === "end" && each.end === "to");
    drag(board.controller, end!.at, [480, 500]);
    expect(board.writes()).toBe(1);
    expect(board.item("arrow")).toMatchObject({
      from: { itemId: "a" },
      to: { itemId: null, at: [480, 500] },
    });
    expectOneStep(board, before);
  });
});

describe("drawing", () => {
  it("saves a stroke once, simplified, and goes on with the pen", () => {
    const board = openBoard(two());
    const before = board.items();
    board.controller.setTool("pen");
    board.controller.setPen({ color: "clay", width: 11 });
    board.controller.pointerDown(at(100, 400));
    for (let step = 1; step <= 300; step += 1) board.controller.pointerMove(at(100 + step, 400));
    expect(board.writes()).toBe(0);
    board.controller.pointerUp(at(400, 400));
    expect(board.writes()).toBe(1);
    const stroke = itemOf(board, board.items().at(-1)!.id, "pen");
    expect(stroke).toMatchObject({ type: "pen", color: "clay", width: 11 });
    expect(stroke.box[0]).toBe(100);
    expect(stroke.box[2]).toBe(300);
    // Six bytes a point: a straight line needs a handful, not three hundred.
    expect(stroke.points.length).toBeLessThan(6 * 20);
    expect(board.controller.snapshot().tool).toBe("pen");
    expectOneStep(board, before);
  });

  it("makes a dot of a press", () => {
    const board = openBoard(boardWith([]));
    board.controller.setTool("pen");
    click(board.controller, 100, 100);
    expect(board.items()).toMatchObject([{ type: "pen", box: [100, 100, 0, 0] }]);
  });

  it("adds a shape of the size drawn, or its usual size for a click", () => {
    const board = openBoard(boardWith([]));
    board.controller.setTool("shape");
    board.controller.setShape("diamond");
    drag(board.controller, [100, 100], [300, 180]);
    board.controller.setTool("shape");
    click(board.controller, 500, 500);
    expect(board.items()).toMatchObject([
      { shape: "diamond", box: [100, 100, 200, 80] },
      { shape: "diamond", box: [420, 450, 160, 100] },
    ]);
  });
});

describe("selecting", () => {
  it("adds and takes away with shift, and clears on the empty board", () => {
    const { controller } = openBoard(two());
    click(controller, 150, 150);
    click(controller, 350, 150, { shift: true });
    expect([...controller.selected]).toEqual(["a", "b"]);
    click(controller, 150, 150, { shift: true });
    expect([...controller.selected]).toEqual(["b"]);
    click(controller, 700, 700);
    expect(controller.selected.size).toBe(0);
  });

  it("selects what an area touches, keeping what was selected with shift", () => {
    const { controller } = openBoard(two());
    drag(controller, [250, 50], [320, 300]);
    expect([...controller.selected]).toEqual(["b"]);
    drag(controller, [50, 50], [120, 120], { shift: true });
    expect([...controller.selected]).toEqual(["b", "a"]);
  });

  it("forgets an item someone else deleted", () => {
    const board = openBoard(two());
    board.controller.selectAll();
    board.ydoc.getMap("items").delete("a");
    expect([...board.controller.selected]).toEqual(["b"]);
  });

  it("can still drag an item too small on the screen for handles", () => {
    const board = openBoard(two());
    board.controller.setView({ x: 0, y: 0, zoom: 0.1 });
    click(board.controller, 15, 15);
    expect(board.controller.handles()).toEqual([]);
    drag(board.controller, [15, 15], [25, 15]);
    expect(board.box("a")).toEqual([200, 100, 100, 100]);
  });
});

describe("the arrow keys", () => {
  it("move the selection, a run of presses as one write and one undo step", () => {
    const board = openBoard(two());
    const before = board.items();
    board.controller.select(["a"]);
    for (let time = 0; time < 5; time += 1) board.controller.nudge(1, 0, false);
    board.controller.nudge(0, 1, true);
    expect(board.writes()).toBe(0);
    board.controller.settleNudge();
    expect(board.writes()).toBe(1);
    expect(board.box("a")).toEqual([120, 124, 100, 100]);
    expectOneStep(board, before);
  });

  it("are written by themselves when no key comes up", () => {
    const board = openBoard(two());
    board.controller.select(["a"]);
    board.controller.nudge(1, 0, false);
    vi.advanceTimersByTime(1_000);
    expect(board.box("a")).toEqual([104, 100, 100, 100]);
  });
});

describe("typing", () => {
  it("is one step until a pause, and never one with what came before", () => {
    let now = 0;
    const board = openBoard(two(), { now: () => now });
    drag(board.controller, [150, 150], [150, 350]);
    board.controller.editText("a");
    for (const text of ["H", "He", "Hel"]) {
      now += 100;
      type(board, "a", text);
    }
    now += typingPauseMs + 1;
    type(board, "a", "Hello");
    board.controller.undo();
    expect(board.item("a")).toMatchObject({ text: "Hel" });
    board.controller.undo();
    expect(board.item("a")).toMatchObject({ text: "", box: [100, 300, 100, 100] });
    board.controller.undo();
    expect(board.box("a")).toEqual([100, 100, 100, 100]);
  });

  it("takes back only this person's own words", () => {
    const board = openBoard(two());
    type(board, "a", "mine");
    board.ydoc.transact(() => {
      board.ydoc.getMap<Y.Map<Y.Text>>("items").get("a")!.get("text")!.insert(0, "theirs ");
    }, "someone else");
    board.controller.undo();
    expect(board.item("a")).toMatchObject({ text: "theirs " });
    expect(board.controller.edits.canUndo).toBe(false);
  });

  it("gives standing text the box it needs in either look", () => {
    const board = openBoard(boardWith([]));
    board.controller.addText([100, 100]);
    const { id } = board.items()[0]!;
    type(board, id, "Twenty letters here.");
    // 20 letters at 24: 0.55 wide each in the wider of the two test fonts.
    expect(board.box(id)![2]).toBeGreaterThanOrEqual(20 * 24 * 0.55);
    const box = board.box(id);
    board.controller.setLook("sketchy");
    expect(board.box(id)).toEqual(box);
  });

  it("makes a sticky taller rather than hide words", () => {
    const board = openBoard(two());
    type(board, "a", "word ".repeat(200));
    expect(board.box("a")![3]).toBeGreaterThan(100);
    expect(board.box("a")![2]).toBe(100);
  });

  it("takes a text left empty off the board, and undo passes over it", () => {
    const board = openBoard(two());
    drag(board.controller, [150, 150], [150, 350]);
    board.controller.addText([600, 600]);
    expect(board.items()).toHaveLength(3);
    board.controller.stopEditing();
    expect(board.items()).toHaveLength(2);
    board.controller.undo();
    expect(board.box("a")).toEqual([100, 100, 100, 100]);
  });

  it("leaves nothing to undo of a text that was never written in", () => {
    const board = openBoard(boardWith([]));
    board.controller.addText([600, 600]);
    board.controller.stopEditing();
    expect(board.items()).toEqual([]);
    expect(board.controller.snapshot().canUndo).toBe(false);
  });

  it("keeps the step of something else added while an empty text was open", () => {
    const board = openBoard(boardWith([]));
    board.controller.addText([600, 600]);
    board.controller.addPicture({ assetId: "p", width: 9, height: 9 }, [0, 0]);
    board.controller.stopEditing();
    expect(board.items()).toMatchObject([{ type: "picture" }]);
    board.controller.undo();
    expect(board.items()).toEqual([]);
  });

  it("says so when undo finds nothing left to take back", () => {
    const board = openBoard(boardWith([]));
    board.controller.addText([600, 600]);
    const { id } = board.items()[0]!;
    type(board, id, "Hm");
    type(board, id, "");
    board.controller.stopEditing();
    expect(board.controller.snapshot().canUndo).toBe(true);
    const heard = vi.fn<() => void>();
    board.controller.subscribe(heard);
    board.controller.undo();
    expect(heard).toHaveBeenCalled();
    expect(board.controller.snapshot().canUndo).toBe(false);
  });

  it("says so when redo finds nothing left to bring back", () => {
    const board = openBoard(two());
    board.controller.select(["a"]);
    board.controller.colorSelected("blue");
    board.controller.undo();
    board.ydoc.getMap("items").delete("a");
    expect(board.controller.snapshot().canRedo).toBe(true);
    board.controller.redo();
    expect(board.controller.snapshot().canRedo).toBe(false);
  });

  it("goes on in a sticky beside it with Tab, past one that is there", () => {
    const board = openBoard(boardWith([sticky("a", 0, 0), sticky("b", 116, 0)]));
    board.controller.editText("a");
    board.controller.addStickyBeside("a");
    const added = board.items().at(-1)!;
    expect(added).toMatchObject({ type: "sticky", box: [232, 0, 100, 100], color: "yellow" });
    expect(board.controller.editing).toBe(added.id);
  });

  it("closes when someone deletes the item", () => {
    const onEditText = vi.fn<(id: string | null) => void>();
    const board = openBoard(two(), { onEditText });
    board.controller.editText("a");
    board.ydoc.getMap("items").delete("a");
    expect(board.controller.editing).toBeNull();
    expect(onEditText).toHaveBeenLastCalledWith(null);
  });
});

describe("the look", () => {
  it("is the board's, changes no item, and is no step for undo to take back", () => {
    const board = openBoard(two());
    drag(board.controller, [150, 150], [150, 350]);
    const items = board.items();
    board.controller.setLook("sketchy");
    expect(board.controller.snapshot().look).toBe("sketchy");
    expect(board.items()).toEqual(items);
    board.controller.undo();
    expect(board.controller.snapshot().look).toBe("sketchy");
    expect(board.box("a")).toEqual([100, 100, 100, 100]);
  });
});

describe("other edits", () => {
  it.each<readonly [string, (board: TestBoard) => void]>([
    ["colouring", ({ controller }) => controller.colorSelected("blue")],
    ["bringing to front", ({ controller }) => controller.reorderSelected("front")],
    ["deleting", ({ controller }) => controller.deleteSelected()],
    ["duplicating", ({ controller }) => controller.duplicate(controller.selected)],
    ["adding a sticky", ({ controller }) => controller.addSticky([700, 700])],
    ["pasting text", ({ controller }) => controller.pasteText("Hello")],
    [
      "adding a picture",
      ({ controller }) => controller.addPicture({ assetId: "p", width: 9, height: 9 }, [0, 0]),
    ],
  ])("%s is one write and one undo step", (_name, edit) => {
    const board = openBoard(two());
    const before = board.items();
    board.controller.select(["a"]);
    edit(board);
    expect(board.writes()).toBe(1);
    expect(board.items()).not.toEqual(before);
    expectOneStep(board, before);
  });

  it("gives the next sticky the colour last chosen", () => {
    const board = openBoard(two());
    board.controller.select(["a"]);
    board.controller.colorSelected("pink");
    board.controller.addSticky([700, 700]);
    expect(board.items().at(-1)).toMatchObject({ color: "pink", box: [626, 626, 148, 148] });
  });
});

describe("limits", () => {
  it("adds nothing to a board of ten thousand items, and says so", () => {
    const board = openBoard(
      boardWith(Array.from({ length: whiteboardMaxItems }, (_, i) => sticky(`s${i}`, i, 0))),
    );
    board.controller.addSticky([0, 0]);
    expect(board.writes()).toBe(0);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooManyItems);
    expect(board.controller.snapshot().fullness.level).toBe("full");
  });

  it("adds nothing past what a document may hold, and warns before", () => {
    const text = "x".repeat(10_000);
    const board = openBoard(
      boardWith(Array.from({ length: 140 }, (_, i) => sticky(`s${i}`, 0, 0, { text }))),
    );
    expect(board.controller.snapshot().fullness.level).toBe("nearly-full");
    board.controller.duplicate(Array.from({ length: 10 }, (_, i) => `s${i}`));
    expect(board.writes()).toBe(0);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
  });

  it("refuses a long paste into a text of a nearly full board, and still takes a letter", () => {
    const text = "x".repeat(10_000);
    const board = openBoard(
      boardWith([
        ...Array.from({ length: 144 }, (_, i) => sticky(`s${i}`, 0, 0, { text })),
        sticky("short", 0, 0, { text: "hi" }),
      ]),
    );
    const { edits } = board.controller;
    expect(edits.allowsTextLength(10_000, 2)).toBe(false);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
    expect(edits.allowsTextLength(3, 2)).toBe(true);
  });

  it("weighs many small items as they are written, not by their text", () => {
    const id = "0190a7c4-7d3e-7a51-9c1f-2b6f4c8d9e10";
    const card = (i: number): NewWhiteboardItem => ({
      id: `card-${i}`,
      type: "card",
      box: [i + 0.3, 0.3, 280.5, 120.5],
      target: { kind: "sheets", docId: id, sheetId: id, range: "B2:D9" },
    });
    const board = openBoard(boardWith(Array.from({ length: 3_500 }, (_, i) => card(i))));
    const size = Y.encodeStateAsUpdate(board.ydoc).byteLength;
    // More than fit, by what those here take, though few enough items.
    const tooMany = Math.ceil((docMaxEncodedBytes - size) / (size / 3_500)) + 50;
    expect(tooMany).toBeLessThan(3_500);
    board.controller.duplicate(Array.from({ length: tooMany }, (_, i) => `card-${i}`));
    expect(board.writes()).toBe(0);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
  });

  it("moves thousands on a full board only while the document can take it, and always deletes", () => {
    const text = "x".repeat(90);
    const ids = Array.from({ length: 5_000 }, (_, i) => `s${i}`);
    const board = openBoard(boardWith(ids.map((id, i) => sticky(id, i, 0, { text }))));
    const { edits } = board.controller;
    const size = () => Y.encodeStateAsUpdate(board.ydoc).byteLength;
    for (let i = 0; i < 10; i += 1) edits.move(ids, 13.3, 7.7, ids);
    expect(size()).toBeLessThan(docMaxEncodedBytes);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
    edits.delete(ids.slice(0, 2_500));
    expect(board.items()).toHaveLength(2_500);
    expect(size()).toBeLessThan(docMaxEncodedBytes);
  });

  it("counts a pasted text's bytes, not its letters", () => {
    const text = "x".repeat(10_000);
    const board = openBoard(
      boardWith(Array.from({ length: 144 }, (_, i) => sticky(`s${i}`, 0, 0, { text }))),
    );
    board.controller.pasteText("語".repeat(10_000));
    expect(board.writes()).toBe(0);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.tooLarge);
  });
});

describe("pasting a very long text", () => {
  it("shortens it, and says so, however long it was", () => {
    const board = openBoard(boardWith([]));
    board.controller.pasteText("x".repeat(2_000_000));
    expect(itemOf(board, board.items()[0]!.id, "text").text).toHaveLength(whiteboardMaxTextLength);
    expect(board.controller.snapshot().notice).toBe(boardRefusals.textTooLong);
  });
});

describe("someone who may only look", () => {
  it("can select, copy and move around, and changes nothing", () => {
    const board = openBoard(two(), { canEdit: false });
    const { controller } = board;
    click(controller, 150, 150);
    expect([...controller.selected]).toEqual(["a"]);
    expect(controller.copied()?.items).toHaveLength(1);
    expect(controller.handles()).toEqual([]);
    controller.panBy(100, 0);
    expect(controller.view.x).toBe(100);
    controller.setTool("pen");
    expect(controller.snapshot().tool).toBe("select");
    drag(controller, [50, 150], [250, 350]);
    controller.doubleClick(at(600, 600));
    controller.editText("a");
    controller.deleteSelected();
    controller.nudge(1, 0, false);
    controller.colorSelected("blue");
    controller.reorderSelected("front");
    controller.duplicate(["a"]);
    controller.pasteText("Hi");
    controller.addPicture({ assetId: "p", width: 1, height: 1 }, [0, 0]);
    controller.setLook("sketchy");
    controller.undo();
    vi.runAllTimers();
    expect(board.writes()).toBe(0);
    expect(controller.editing).toBeNull();
  });

  it.each<readonly [string, (board: TestBoard) => void]>([
    ["a drag", ({ controller }) => press(controller, [150, 150], [300, 300])],
    [
      "a stroke",
      ({ controller }) => {
        controller.setTool("pen");
        press(controller, [500, 500], [600, 600]);
      },
    ],
    [
      "a resize",
      ({ controller }) => {
        controller.select(["a"]);
        press(controller, [200, 200], [300, 300]);
      },
    ],
    [
      "a nudge",
      ({ controller }) => {
        controller.select(["a"]);
        controller.nudge(1, 0, false);
      },
    ],
  ])("loses %s in progress with the right to edit", (_name, start) => {
    const board = openBoard(two());
    start(board);
    board.controller.setCanEdit(false);
    board.controller.pointerUp(at(300, 300));
    vi.runAllTimers();
    expect(board.writes()).toBe(0);
    expect(board.controller.placement().boxes.size).toBe(0);
    expect(board.controller.snapshot().tool).toBe("select");
  });
});
