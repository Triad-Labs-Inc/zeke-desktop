import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardTool } from "../src/tools.ts";
import { BoardStage } from "../src/boardStage.ts";
import { boardWith, sticky } from "./helpers.ts";

const closing: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const close of closing.splice(0)) close();
  vi.useRealTimers();
});

type Phase = "Down" | "Move" | "Up" | "Cancel";

/** A board at 100% with its origin in the corner, and fingers to touch it with. */
const open = (items: ReadonlyArray<NewWhiteboardItem> = [], canEdit = true) => {
  const ydoc = boardWith(items);
  const root = document.createElement("div");
  const surface = document.createElement("div");
  surface.tabIndex = 0;
  const field = document.createElement("textarea");
  field.hidden = true;
  const [scene, over] = [document.createElement("canvas"), document.createElement("canvas")];
  surface.append(scene, over, field);
  root.append(surface);
  document.body.append(root);
  const stage = new BoardStage({
    elements: { root, surface, scene, over, field },
    ydoc,
    boardId: "board",
    canEdit,
    onCursor: () => undefined,
    onDrawn: () => undefined,
    onComment: () => undefined,
  });
  const { controller } = stage;
  controller.setView({ x: 0, y: 0, zoom: 1 });
  closing.push(() => {
    stage.destroy();
    root.remove();
  });
  const send = (pointerType: string) => {
    return (phase: Phase, id: number, x: number, y: number, target: Element = surface) =>
      fireEvent[`pointer${phase}`](target, {
        pointerId: id,
        pointerType,
        button: phase === "Move" ? -1 : 0,
        buttons: phase === "Up" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
  };
  const finger = send("touch");
  const readItems = () => readWhiteboardFromYDoc(ydoc).items;
  return {
    stage,
    controller,
    surface,
    field,
    finger,
    stylus: send("pen"),
    mouse: send("mouse"),
    tap: (x: number, y: number) => {
      finger("Down", 1, x, y);
      finger("Up", 1, x, y);
    },
    /** One finger from place to place, `ms` between them. */
    drag: (places: ReadonlyArray<readonly [number, number]>, ms = 100) => {
      const [[x, y] = [0, 0], ...rest] = places;
      finger("Down", 1, x, y);
      for (const [nextX, nextY] of rest) {
        vi.advanceTimersByTime(ms);
        finger("Move", 1, nextX, nextY);
      }
      const [lastX, lastY] = places.at(-1)!;
      finger("Up", 1, lastX, lastY);
    },
    items: readItems,
    boxOf: (id: string) => {
      const item = readItems().find((each) => each.id === id);
      return item === undefined || item.type === "arrow" ? undefined : item.box;
    },
  };
};

describe("one finger", () => {
  it("drags the item it starts on, in one step to undo, without picking it first", () => {
    const board = open([sticky("a", 100, 100)]);
    board.drag([
      [150, 150],
      [170, 160],
      [250, 190],
    ]);
    expect(board.boxOf("a")).toEqual([200, 140, 100, 100]);
    expect(board.controller.view).toEqual({ x: 0, y: 0, zoom: 1 });
    board.controller.undo();
    expect(board.boxOf("a")).toEqual([100, 100, 100, 100]);
    expect(board.controller.snapshot().canUndo).toBe(false);
  });

  it("moves the view from the bare board, changing nothing on it", () => {
    const board = open([sticky("a", 100, 100)]);
    board.drag([
      [400, 400],
      [390, 400],
      [300, 350],
    ]);
    // The first pixels tell a drag from a tap, and are not made up for with a jump.
    expect(board.controller.view).toEqual({ x: 90, y: 50, zoom: 1 });
    expect(board.controller.snapshot().canUndo).toBe(false);
  });

  it("throws the view when it lets go moving, and the next touch holds it still", () => {
    const board = open();
    board.drag(
      [
        [400, 400],
        [380, 400],
        [340, 400],
        [300, 400],
      ],
      16,
    );
    vi.advanceTimersByTime(200);
    const { x } = board.controller.view;
    expect(x).toBeGreaterThan(150);
    vi.advanceTimersByTime(50);
    expect(board.controller.view.x).toBeGreaterThan(x);
    board.finger("Down", 1, 200, 200);
    const held = board.controller.view;
    vi.advanceTimersByTime(1_000);
    expect(board.controller.view).toEqual(held);
  });

  it("leaves the view where a finger rested before it let go", () => {
    const board = open();
    board.finger("Down", 1, 400, 400);
    board.finger("Move", 1, 380, 400);
    vi.advanceTimersByTime(16);
    board.finger("Move", 1, 300, 400);
    vi.advanceTimersByTime(200);
    board.finger("Up", 1, 300, 400);
    const { view } = board.controller;
    vi.advanceTimersByTime(1_000);
    expect(board.controller.view).toEqual(view);
  });

  it("picks an item with a tap, and types in it with the next", () => {
    const board = open([sticky("a", 100, 100), sticky("b", 300, 100)]);
    board.tap(150, 150);
    expect([...board.controller.selected]).toEqual(["a"]);
    expect(board.controller.editing).toBeNull();
    board.tap(150, 150);
    expect(board.controller.editing).toBe("a");
    expect(document.activeElement).toBe(board.field);
    board.tap(350, 150);
    expect(board.controller.editing).toBeNull();
    expect([...board.controller.selected]).toEqual(["b"]);
  });

  it("adds a sticky with a double tap on the bare board, and with nothing slower or further apart", () => {
    const board = open();
    board.tap(400, 300);
    vi.advanceTimersByTime(400);
    board.tap(400, 300);
    vi.advanceTimersByTime(400);
    board.tap(400, 300);
    board.tap(500, 300);
    expect(board.items()).toHaveLength(0);
    vi.advanceTimersByTime(400);
    board.tap(400, 300);
    vi.advanceTimersByTime(100);
    board.tap(402, 301);
    // What the browser makes up after two taps adds no second one.
    fireEvent.doubleClick(board.surface, { clientX: 402, clientY: 301 });
    expect(board.items()).toHaveLength(1);
    expect(board.controller.editing).toBe(board.items()[0]!.id);
  });

  it("only closes the text field with a tap beside it", () => {
    const board = open([sticky("a", 100, 100)]);
    board.controller.editText("a");
    board.tap(500, 500);
    vi.advanceTimersByTime(100);
    board.tap(500, 500);
    expect(board.controller.editing).toBeNull();
    expect(board.items()).toHaveLength(1);
  });

  it("draws a selection after resting on the bare board", () => {
    const board = open([sticky("a", 100, 100), sticky("b", 300, 100), sticky("c", 700, 600)]);
    board.finger("Down", 1, 50, 50);
    vi.advanceTimersByTime(600);
    board.finger("Move", 1, 420, 220);
    board.finger("Up", 1, 420, 220);
    expect([...board.controller.selected].toSorted()).toEqual(["a", "b"]);
    expect(board.controller.view.x).toBe(0);
  });

  it("takes an item into the selection after resting on it, and then drags all of it", () => {
    const board = open([sticky("a", 100, 100), sticky("b", 300, 100)]);
    board.tap(150, 150);
    board.finger("Down", 1, 350, 150);
    vi.advanceTimersByTime(600);
    expect([...board.controller.selected]).toEqual(["a", "b"]);
    board.finger("Move", 1, 380, 150);
    board.finger("Up", 1, 380, 150);
    expect(board.boxOf("a")?.[0]).toBe(130);
    expect(board.boxOf("b")?.[0]).toBe(330);
    board.finger("Down", 1, 380, 150);
    vi.advanceTimersByTime(600);
    board.finger("Up", 1, 380, 150);
    expect([...board.controller.selected]).toEqual(["a"]);
  });

  it("takes hold of a corner from further away than a mouse", () => {
    const board = open([sticky("a", 100, 100)]);
    board.tap(150, 150);
    board.drag([
      [215, 215],
      [230, 230],
      [265, 265],
    ]);
    expect(board.boxOf("a")).toEqual([100, 100, 150, 150]);
  });

  it("draws with the pen from where it lands, in one step to undo", () => {
    const board = open([sticky("a", 100, 100)]);
    board.controller.setTool("pen");
    board.drag([
      [120, 120],
      [160, 130],
      [200, 180],
    ]);
    expect(board.items().map(({ type }) => type)).toEqual(["sticky", "pen"]);
    expect(board.controller.tool).toBe("pen");
    board.controller.undo();
    expect(board.items()).toHaveLength(1);
  });

  it.each([
    ["sticky", "sticky"],
    ["text", "text"],
    ["frame", "frame"],
    ["shape", "shape"],
  ] as const)("puts a %s where it taps, once the finger lifts", (tool: BoardTool, type) => {
    const board = open();
    board.controller.setTool(tool);
    board.finger("Down", 1, 400, 300);
    expect(board.items()).toHaveLength(0);
    board.finger("Up", 1, 400, 300);
    expect(board.items().map((item) => item.type)).toEqual([type]);
  });

  it("draws arrows and shapes by dragging", () => {
    const board = open();
    board.controller.setTool("arrow");
    board.drag([
      [100, 100],
      [200, 200],
    ]);
    expect(board.items()[0]).toMatchObject({ type: "arrow", from: { at: [100, 100] } });
    board.controller.setTool("shape");
    board.drag([
      [300, 100],
      [500, 200],
    ]);
    expect(board.items()[1]).toMatchObject({ type: "shape", box: [300, 100, 200, 100] });
  });

  it("only looks around for someone who may not edit", () => {
    const board = open([sticky("a", 100, 100)], false);
    board.drag([
      [150, 150],
      [140, 150],
      [100, 150],
    ]);
    board.tap(110, 150);
    board.tap(110, 150);
    expect(board.controller.view.x).toBe(40);
    expect(board.controller.editing).toBeNull();
    expect(board.boxOf("a")).toEqual([100, 100, 100, 100]);
  });
});

describe("two fingers", () => {
  it("move and zoom the view together, the board staying under them", () => {
    const board = open();
    board.finger("Down", 1, 400, 300);
    board.finger("Down", 2, 500, 300);
    board.finger("Move", 1, 350, 320);
    board.finger("Move", 2, 550, 320);
    const { x, y, zoom } = board.controller.view;
    expect(zoom).toBeCloseTo(2);
    expect(350 / zoom + x).toBeCloseTo(400);
    expect(550 / zoom + x).toBeCloseTo(500);
    expect(320 / zoom + y).toBeCloseTo(300);
  });

  it.each(["pen", "select"] as const)(
    "give up what the first finger only just began with the %s tool",
    (tool) => {
      const board = open([sticky("a", 100, 100)]);
      board.controller.setTool(tool);
      board.finger("Down", 1, 150, 150);
      vi.advanceTimersByTime(60);
      board.finger("Move", 1, 165, 150);
      board.finger("Down", 2, 300, 150);
      board.finger("Move", 2, 320, 150);
      board.finger("Up", 1, 165, 150);
      board.finger("Up", 2, 320, 150);
      expect(board.items()).toHaveLength(1);
      expect(board.boxOf("a")).toEqual([100, 100, 100, 100]);
      expect(board.controller.snapshot().canUndo).toBe(false);
    },
  );

  it("keep the stroke the first finger was well into, and move the view after it", () => {
    const board = open();
    board.controller.setTool("pen");
    board.finger("Down", 1, 100, 100);
    for (let x = 120; x <= 300; x += 20) {
      vi.advanceTimersByTime(40);
      board.finger("Move", 1, x, 100);
    }
    board.finger("Down", 2, 500, 100);
    expect(board.items()).toHaveLength(1);
    board.finger("Move", 2, 500, 200);
    board.finger("Up", 2, 500, 200);
    // The one that stays goes on moving the view, and draws nothing.
    const before = board.controller.view.x;
    board.finger("Move", 1, 260, 100);
    board.finger("Up", 1, 260, 100);
    expect(board.controller.view.x).toBeGreaterThan(before);
    expect(board.items()).toHaveLength(1);
    board.controller.undo();
    expect(board.items()).toHaveLength(0);
  });

  it("give up an arrow half drawn, and any tap", () => {
    const board = open();
    board.controller.setTool("arrow");
    board.finger("Down", 1, 100, 100);
    vi.advanceTimersByTime(400);
    board.finger("Move", 1, 200, 200);
    board.finger("Down", 2, 400, 200);
    board.finger("Up", 1, 200, 200);
    board.finger("Up", 2, 400, 200);
    board.controller.setTool("sticky");
    board.finger("Down", 1, 100, 100);
    board.finger("Down", 2, 200, 100);
    board.finger("Up", 1, 100, 100);
    board.finger("Up", 2, 200, 100);
    expect(board.items()).toHaveLength(0);
  });

  it("leave the text field open, even when they land on it", () => {
    const board = open([sticky("a", 100, 100)]);
    board.controller.editText("a");
    board.finger("Down", 1, 150, 150, board.field);
    board.finger("Move", 1, 150, 170, board.field);
    expect(board.controller.view.zoom).toBe(1);
    board.finger("Down", 2, 250, 170, board.field);
    board.finger("Move", 2, 350, 170, board.field);
    board.finger("Up", 1, 150, 170, board.field);
    board.finger("Up", 2, 350, 170, board.field);
    expect(board.controller.view.zoom).toBeCloseTo(2);
    expect(board.controller.editing).toBe("a");
  });
});

describe("a touch that is taken away", () => {
  it("puts a dragged item back, and does nothing for a tap", () => {
    const board = open([sticky("a", 100, 100)]);
    board.finger("Down", 1, 150, 150);
    vi.advanceTimersByTime(400);
    board.finger("Move", 1, 250, 150);
    board.finger("Cancel", 1, 250, 150);
    board.finger("Up", 1, 250, 150);
    board.finger("Down", 1, 150, 150);
    board.finger("Cancel", 1, 150, 150);
    expect(board.boxOf("a")).toEqual([100, 100, 100, 100]);
    expect(board.controller.gestureKind).toBeNull();
    expect(board.controller.selected.has("a")).toBe(true);
    expect(board.controller.editing).toBeNull();
  });

  it("keeps a long stroke and drops the mark of a palm", () => {
    const board = open();
    board.controller.setTool("pen");
    board.finger("Down", 1, 100, 100);
    vi.advanceTimersByTime(100);
    board.finger("Cancel", 1, 100, 100);
    expect(board.items()).toHaveLength(0);
    board.finger("Down", 1, 100, 100);
    vi.advanceTimersByTime(400);
    board.finger("Move", 1, 200, 100);
    board.finger("Cancel", 1, 200, 100);
    expect(board.items()).toHaveLength(1);
  });

  it("leaves nothing half done when the app goes away", () => {
    const board = open([sticky("a", 100, 100)]);
    board.finger("Down", 1, 150, 150);
    vi.advanceTimersByTime(400);
    board.finger("Move", 1, 250, 150);
    board.stage.interrupt();
    expect(board.boxOf("a")).toEqual([100, 100, 100, 100]);
    board.finger("Move", 1, 260, 150);
    board.finger("Up", 1, 260, 150);
    expect(board.controller.view).toEqual({ x: 0, y: 0, zoom: 1 });
    board.controller.setTool("pen");
    board.finger("Down", 2, 400, 400);
    board.finger("Move", 2, 450, 400);
    board.stage.interrupt();
    expect(board.items()).toHaveLength(2);
  });
});

describe("a stylus", () => {
  it("draws while the hand that holds it rests on the screen", () => {
    const board = open();
    board.controller.setTool("pen");
    board.finger("Down", 1, 500, 500);
    board.stylus("Down", 7, 100, 100);
    board.finger("Move", 1, 520, 500);
    board.finger("Down", 2, 540, 520);
    board.stylus("Move", 7, 200, 100);
    board.finger("Up", 2, 540, 520);
    board.stylus("Up", 7, 200, 100);
    vi.advanceTimersByTime(200);
    board.finger("Down", 3, 500, 500);
    board.finger("Up", 3, 500, 500);
    expect(board.items()).toHaveLength(1);
    expect(board.controller.view).toEqual({ x: 0, y: 0, zoom: 1 });
  });
});

describe("a mouse", () => {
  it("still draws a selection from the bare board, and adds at once", () => {
    const board = open([sticky("a", 100, 100)]);
    board.mouse("Down", 1, 50, 50);
    board.mouse("Move", 1, 220, 220);
    board.mouse("Up", 1, 220, 220);
    expect([...board.controller.selected]).toEqual(["a"]);
    expect(board.controller.view.x).toBe(0);
    board.controller.setTool("sticky");
    board.mouse("Down", 1, 500, 500);
    expect(board.items()).toHaveLength(2);
  });
});

describe("on a phone", () => {
  const room = { around: { across: 40, down: 130, lift: 40 }, writingBar: 56 };

  it("brings what is typed in above the keyboard, and goes back after", () => {
    const board = open([sticky("a", 2_000, 2_000)]);
    const { controller } = board;
    controller.setReducedMotion(true);
    controller.setPhone(room);
    controller.setSize({ width: 390, height: 730 });
    const before = controller.view;
    controller.editText("a");
    controller.setSize({ width: 390, height: 430 });
    const { x, y, zoom } = controller.view;
    expect((2_050 - x) * zoom).toBeCloseTo(195);
    expect((2_050 - y) * zoom).toBeCloseTo((430 - 56) / 2);
    expect(controller.restingView).toEqual(before);
    board.stage.finishTyping();
    controller.setSize({ width: 390, height: 730 });
    expect(controller.view).toEqual(before);
  });

  it("stays where the person moved it while typing, and in the middle when turned", () => {
    const board = open([sticky("a", 0, 0)]);
    const { controller } = board;
    controller.setReducedMotion(true);
    controller.setPhone(room);
    controller.setSize({ width: 400, height: 800 });
    controller.editText("a");
    controller.panBy(30, 0);
    const moved = controller.view;
    controller.stopEditing();
    expect(controller.view).toEqual(moved);
    controller.setView({ x: 0, y: 0, zoom: 2 });
    controller.setSize({ width: 800, height: 400 });
    expect(controller.view).toEqual({ x: -100, y: 100, zoom: 2 });
  });
});
