import { moveWhiteboardItems, addWhiteboardItems } from "@zeke/doc-format/whiteboardEditing";
import {
  type DocBoardCursor,
  docMaxCursorBoardItems,
  docMaxCursorStrokePoints,
  isDocBoardCursor,
} from "@zeke/shared/docSyncProtocol";
import { whiteboardMaxCoordinate, type WhiteboardPenPoint } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardCursorOf, cursorIntervalMs, LocalCursor } from "../src/localCursor.ts";
import { earlyEditMs, landingWaitMs } from "../src/remotePeople.ts";
import { at, boardWith, copyOf, openBoard, pen, press, sticky, type TestBoard } from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const resting: DocBoardCursor = { pointer: null, itemIds: [], drag: null, stroke: null };

describe("this window's cursor", () => {
  it("is always one the others take, however far or much is done", () => {
    const wild: ReadonlyArray<WhiteboardPenPoint> = Array.from({ length: 5_000 }, (_, index) => [
      Math.sin(index) * 3e6 + index / 7,
      Math.cos(index * 1.3) * 3e6,
      0.5,
    ]);
    const cursor = boardCursorOf({
      pointer: [1e9 + 0.123, Number.NaN],
      selected: Array.from({ length: 400 }, (_, index) => `${index}`.padStart(64, "x")),
      drag: { dx: -1e9 / 3, dy: 1e9 / 3 },
      stroke: { points: wild, color: "clay", width: 11 },
    });
    expect(isDocBoardCursor(cursor)).toBe(true);
    expect(cursor.itemIds).toHaveLength(docMaxCursorBoardItems);
    expect(cursor.stroke!.points.length).toBeLessThanOrEqual(2 * docMaxCursorStrokePoints);
    expect(cursor.pointer).toEqual({ x: whiteboardMaxCoordinate, y: 0 });
    expect(new TextEncoder().encode(JSON.stringify(cursor)).byteLength).toBeLessThan(8_192);
  });

  it("is one the others take when a place could not be worked out", () => {
    const cursor = boardCursorOf({
      pointer: [Number.NaN, Number.NaN],
      selected: [],
      drag: { dx: Number.NaN, dy: Number.NaN },
      stroke: {
        points: [
          [0, 0, 0.5],
          [10, 10, 0.5],
        ],
        color: "ink",
        width: Number.NaN,
      },
    });
    expect(isDocBoardCursor(cursor)).toBe(true);
    expect(cursor.drag).toEqual({ dx: 0, dy: 0 });
    expect(cursor.stroke!.width).toBeGreaterThan(0);
  });

  it("goes out between ten and fifteen times a second, ending on the last place", () => {
    const sent: Array<{ at: number; cursor: DocBoardCursor | null }> = [];
    const cursor = new LocalCursor((next) => sent.push({ at: Date.now(), cursor: next }));
    for (let step = 0; step < 200; step += 1) {
      cursor.place(() => ({ pointer: [step, 0], selected: [], drag: null, stroke: null }));
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(1_000);
    expect(sent.length).toBeGreaterThanOrEqual(10);
    expect(sent.length).toBeLessThanOrEqual(15);
    sent.slice(1).forEach(({ at: time }, index) => {
      expect(time - sent[index]!.at).toBeGreaterThanOrEqual(cursorIntervalMs);
    });
    expect(sent.at(-1)!.cursor).toMatchObject({ pointer: { x: 199, y: 0 } });
  });

  it("is not sent again while nothing changes", () => {
    const send = vi.fn<(cursor: DocBoardCursor | null) => void>();
    const cursor = new LocalCursor(send);
    const place = { pointer: [1, 1], selected: ["a"], drag: null, stroke: null } as const;
    for (let step = 0; step < 5; step += 1) {
      cursor.place(() => place);
      vi.advanceTimersByTime(200);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("carries a drag, then its end, even when the next drag starts at once", () => {
    const { controller, sent } = openBoard(boardWith([sticky("a", 100, 100)]));
    press(controller, [150, 150], [250, 150]);
    vi.advanceTimersByTime(200);
    expect(sent.at(-1)).toMatchObject({ itemIds: ["a"], drag: { dx: 100, dy: 0 } });
    controller.pointerUp(at(250, 150));
    press(controller, [250, 150], [260, 150]);
    vi.advanceTimersByTime(500);
    const drags = sent.map((cursor) => cursor?.drag?.dx ?? null);
    expect(drags.slice(drags.indexOf(100))).toEqual([100, null, 10]);
  });

  it("carries a stroke while it is drawn, and only then", () => {
    const { controller, sent } = openBoard(boardWith([]));
    controller.setTool("pen");
    press(controller, [100, 100], [200, 200]);
    vi.advanceTimersByTime(200);
    expect(sent.at(-1)!.stroke).toMatchObject({ color: "ink", width: 5 });
    controller.pointerUp(at(200, 200));
    vi.advanceTimersByTime(200);
    expect(sent.at(-1)!.stroke).toBeNull();
  });

  it("loses its pointer when that leaves the board, and is gone when the board closes", () => {
    const { controller, sent } = openBoard(boardWith([sticky("a", 100, 100)]));
    controller.select(["a"]);
    controller.pointerMove(at(5, 5));
    controller.pointerLeave();
    vi.advanceTimersByTime(200);
    expect(sent.at(-1)).toMatchObject({ pointer: null, itemIds: ["a"] });
    controller.destroy();
    expect(sent.at(-1)).toBeNull();
  });
});

const person = (cursor: DocBoardCursor) => ({
  id: "priya",
  name: "Priya",
  color: "#2F7D4F",
  cursor,
});

/** Someone else's window on a copy of a board, and this window's clock. */
const watch = (options: { reduced?: boolean } = {}) => {
  const onRedraw = vi.fn<(scene: boolean) => void>();
  let now = 0;
  const theirs = boardWith([sticky("a", 100, 100), sticky("b", 300, 100)]);
  const { other: mine, sync } = copyOf(theirs);
  const board: TestBoard = openBoard(mine, { now: () => now, onRedraw });
  board.controller.setReducedMotion(options.reduced === true);
  const shownAt = (id: string) => {
    const box = board.controller.placement().boxes.get(id) ?? board.box(id)!;
    return [Math.round(box[0]), Math.round(box[1])];
  };
  return {
    board,
    onRedraw,
    theirs,
    sync,
    shownAt,
    say: (cursor: Partial<DocBoardCursor>) =>
      board.controller.setPeople([person({ ...resting, ...cursor })]),
    /** Runs `ms` of frames, answering every place `id` was shown at. */
    pass: (ms: number, id = "a") => {
      const places: Array<ReadonlyArray<number>> = [];
      for (const end = now + ms; now < end;) {
        now += 16;
        board.controller.advance(now);
        places.push(shownAt(id));
      }
      return places;
    },
  };
};

const dragBy = (dx: number) => ({ itemIds: ["a"], drag: { dx, dy: 0 } });

describe("someone else's drag", () => {
  it("is shown before it is saved, eased", () => {
    const { say, pass, shownAt, board } = watch();
    say(dragBy(100));
    const [first] = pass(16);
    expect(first![0]).toBeGreaterThan(100);
    expect(first![0]).toBeLessThan(150);
    pass(500);
    expect(shownAt("a")).toEqual([200, 100]);
    expect(board.box("a")).toEqual([100, 100, 100, 100]);
  });

  it.each(["the edit", "the end of the drag"])(
    "neither moves twice nor jumps back when %s arrives first",
    (first) => {
      const { say, pass, theirs, sync, shownAt, board } = watch();
      say(dragBy(100));
      pass(500);
      const edit = () => {
        moveWhiteboardItems(theirs, ["a"], 104, 0);
        sync();
      };
      const end = () => say({ itemIds: ["a"] });
      const steps = first === "the edit" ? [edit, end] : [end, edit];
      const places = steps.flatMap((step) => {
        step();
        return [shownAt("a"), ...pass(200)];
      });
      for (const [x] of places) {
        expect(x).toBeGreaterThanOrEqual(200);
        expect(x).toBeLessThanOrEqual(204);
      }
      expect(shownAt("a")).toEqual([204, 100]);
      expect(board.controller.advance(1e6).again).toBe(false);
    },
  );

  it.each([0, 100, 230])("is not shown on top of an edit %i ms ahead of it", (ahead) => {
    const { say, pass, theirs, sync } = watch();
    moveWhiteboardItems(theirs, ["a"], 100, 0);
    sync();
    pass(ahead);
    say(dragBy(96));
    const places = [...pass(100), ...(say({ itemIds: ["a"] }), pass(1_200))];
    expect(new Set(places.map(([x]) => x))).toEqual(new Set([200]));
  });

  it("shows when it follows a quick one that was saved without being shown", () => {
    const { say, pass, theirs, sync, shownAt } = watch();
    moveWhiteboardItems(theirs, ["a"], 100, 0);
    sync();
    say({ itemIds: ["a"] });
    pass(earlyEditMs + 20);
    say(dragBy(90));
    expect(pass(16)[0]![0]).toBeGreaterThan(200);
    pass(500);
    expect(shownAt("a")).toEqual([290, 100]);
  });

  it("shows for what lies in a frame too when it follows a quick one", () => {
    const { say, pass, theirs, sync, shownAt } = watch();
    addWhiteboardItems(theirs, [
      { id: "frame", type: "frame", box: [50, 50, 200, 200], color: "white", text: "" },
    ]);
    moveWhiteboardItems(theirs, ["frame", "a"], 0, 40);
    sync();
    moveWhiteboardItems(theirs, ["frame", "a"], 0, 40);
    sync();
    pass(earlyEditMs + 20);
    say({ itemIds: ["frame"], drag: { dx: 0, dy: 40 } });
    expect(pass(16)[0]![1]).toBeGreaterThan(180);
    pass(500);
    expect(shownAt("a")).toEqual([100, 220]);
    expect(shownAt("frame")).toEqual([50, 170]);
  });

  it("shows each of several like nudges, one after the other", () => {
    const { say, pass, theirs, sync, shownAt } = watch();
    for (let nudge = 0; nudge < 4; nudge += 1) {
      const from = shownAt("a")[0]!;
      say(dragBy(24));
      expect(pass(32).at(-1)![0]).toBeGreaterThan(from);
      moveWhiteboardItems(theirs, ["a"], 24, 0);
      sync();
      say({ itemIds: ["a"] });
      pass(100);
    }
    pass(500);
    expect(shownAt("a")).toEqual([196, 100]);
  });

  it("is told from the edit that overtook it, though someone else holds the item at rest", () => {
    const { board, pass, theirs, sync } = watch();
    moveWhiteboardItems(theirs, ["a"], 100, 0);
    sync();
    const other = { ...person({ ...resting, itemIds: ["a"] }), id: "sam" };
    board.controller.setPeople([other]);
    board.controller.setPeople([other, person({ ...resting, ...dragBy(100) })]);
    expect(new Set(pass(300).map(([x]) => x))).toEqual(new Set([200]));
  });

  it("goes back when it was given up", () => {
    const { say, pass, shownAt } = watch();
    say(dragBy(100));
    pass(500);
    say({ itemIds: ["a"] });
    pass(landingWaitMs - 100);
    expect(shownAt("a")).toEqual([200, 100]);
    pass(1_000);
    expect(shownAt("a")).toEqual([100, 100]);
  });

  it("starts from the new place when they take the item up again at once", () => {
    const { say, pass, theirs, sync, shownAt } = watch();
    say(dragBy(100));
    pass(500);
    say({ itemIds: ["a"] });
    say(dragBy(10));
    moveWhiteboardItems(theirs, ["a"], 100, 0);
    sync();
    pass(600);
    expect(shownAt("a")[0]).toBeGreaterThanOrEqual(200);
    expect(shownAt("a")[0]).toBeLessThanOrEqual(210);
  });

  it("takes along what lies in a frame, though only the frame is named", () => {
    const { say, pass, shownAt, theirs, sync } = watch();
    addWhiteboardItems(theirs, [
      { id: "frame", type: "frame", box: [50, 50, 200, 200], color: "white", text: "" },
    ]);
    sync();
    say({ itemIds: ["frame"], drag: { dx: 0, dy: 40 } });
    pass(500);
    expect(shownAt("a")).toEqual([100, 140]);
    expect(shownAt("b")).toEqual([300, 100]);
  });

  it("moves at once for someone who wants less motion", () => {
    const { say, shownAt, pass } = watch({ reduced: true });
    say(dragBy(100));
    pass(16);
    expect(shownAt("a")).toEqual([200, 100]);
  });

  it("ends when they leave", () => {
    const { say, pass, shownAt, board } = watch();
    say(dragBy(100));
    pass(500);
    board.controller.setPeople([]);
    pass(1_000);
    expect(shownAt("a")).toEqual([100, 100]);
  });

  it("is drawn back in its place at once for less motion when they leave", () => {
    const { say, pass, shownAt, board, onRedraw } = watch({ reduced: true });
    say(dragBy(100));
    pass(16);
    onRedraw.mockClear();
    board.controller.setPeople([]);
    expect(shownAt("a")).toEqual([100, 100]);
    expect(onRedraw).toHaveBeenCalledWith(true);
  });

  it("lets go of one item and takes up another when what they hold changes", () => {
    const { say, pass, shownAt } = watch();
    say(dragBy(100));
    pass(500);
    say({ itemIds: ["b"], drag: { dx: 0, dy: 60 } });
    expect(shownAt("a")).toEqual([200, 100]);
    expect(shownAt("b")).toEqual([300, 100]);
    pass(600);
    expect(shownAt("a")).toEqual([100, 100]);
    expect(shownAt("b")).toEqual([300, 160]);
  });

  it("carries an item on without a jump when another joins it", () => {
    const { say, pass, shownAt, theirs, sync } = watch();
    say(dragBy(100));
    pass(500);
    say({ itemIds: ["a", "b"], drag: { dx: 100, dy: 0 } });
    for (const [x] of pass(600)) expect(x).toBe(200);
    expect(shownAt("b")).toEqual([400, 100]);
    moveWhiteboardItems(theirs, ["a"], 100, 0);
    sync();
    say({ itemIds: ["a"], drag: { dx: 100, dy: 0 } });
    for (const [x] of pass(600)) expect(x).toBe(200);
    expect(shownAt("b")).toEqual([300, 100]);
  });
});

const strokeOf = (board: TestBoard) => board.controller.people.shown()[0]?.stroke ?? null;

const opened = () => {
  const board = openBoard(boardWith([sticky("near", 200, 200), sticky("far", 5_000, 200)]));
  board.controller.setReducedMotion(true);
  return board.controller;
};
const shows = (controller: TestBoard["controller"], id: string) => {
  controller.advance(1_000);
  const { x, y, zoom } = controller.view;
  const { left, top, right, bottom } = controller.model.boundsOf([id])!;
  return {
    left: (left - x) * zoom,
    top: (top - y) * zoom,
    right: 1_000 - (right - x) * zoom,
    bottom: 800 - (bottom - y) * zoom,
  };
};

describe("bringing items into view", () => {
  it("leaves the view alone while they are in sight, and goes to what is not", () => {
    const controller = opened();
    expect(controller.showItems(["near"])).toBe(true);
    controller.advance(1_000);
    expect(controller.view).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(controller.showItems(["far"])).toBe(true);
    for (const room of Object.values(shows(controller, "far"))) expect(room).toBeGreaterThan(40);
    controller.showItems(["near", "far"]);
    for (const id of ["near", "far"]) {
      for (const room of Object.values(shows(controller, id))) expect(room).toBeGreaterThan(40);
    }
  });

  it("counts what the host lays over the board as out of sight", () => {
    const controller = opened();
    controller.setView({ x: 0, y: 180, zoom: 1 });
    controller.showItems(["near"]);
    expect(shows(controller, "near").top).toBe(20);
    controller.setCoveredTop(60);
    expect(controller.view.y).toBe(180);
    controller.showItems(["near"]);
    expect(shows(controller, "near").top).toBeGreaterThan(60);
  });

  it("comes closer when they are too small to make out, and says when none is there", () => {
    const controller = opened();
    controller.setView({ x: 0, y: 0, zoom: 0.1 });
    controller.showItems(["near"]);
    controller.advance(1_000);
    expect(controller.view.zoom).toBeGreaterThan(0.9);
    const { view } = controller;
    expect(controller.showItems(["gone"])).toBe(false);
    expect(controller.showItems([])).toBe(false);
    controller.advance(1_000);
    expect(controller.view).toEqual(view);
  });
});

describe("someone else's pointer and stroke", () => {
  const stroke = { points: [500, 500, 600, 600], color: "ink", width: 5 };

  it("eases a pointer to where it is, and finds the person", () => {
    const { say, pass, board } = watch();
    say({ pointer: { x: 0, y: 0 } });
    say({ pointer: { x: 100, y: 0 } });
    pass(16);
    const [x] = board.controller.people.shown()[0]!.pointer!;
    expect(x).toBeGreaterThan(0);
    expect(x).toBeLessThan(60);
    pass(600);
    expect(board.controller.people.shown()[0]!.pointer).toEqual([100, 0]);
    expect(board.controller.showPerson("priya")).toBe(true);
    pass(600);
    expect(board.controller.view).toMatchObject({ x: -400, y: -400 });
    say({});
    expect(board.controller.showPerson("priya")).toBe(false);
    expect(board.controller.showPerson("nobody")).toBe(false);
  });

  it("never moves a pointer backwards, whichever clock a frame goes by", () => {
    const { say, board } = watch();
    const xAt = (now: number) => {
      board.controller.advance(now);
      return board.controller.people.shown()[0]!.pointer![0];
    };
    say({ pointer: { x: 0, y: 0 } });
    say({ pointer: { x: 100, y: 0 } });
    const before = xAt(1_000);
    expect(xAt(990)).toBe(before);
    expect(xAt(1_006)).toBeGreaterThan(before);
  });

  it("holds a finished stroke until the saved one is there", () => {
    const { say, pass, board, theirs, sync } = watch();
    say({ stroke });
    pass(500);
    say({});
    pass(300);
    expect(strokeOf(board)).not.toBeNull();
    addWhiteboardItems(theirs, [
      pen("line", [
        [500, 500],
        [603, 603],
      ]),
    ]);
    sync();
    expect(strokeOf(board)).toBeNull();
  });

  it("hides a stroke whose saved one came first, and one that was given up", () => {
    const { say, pass, board, theirs, sync } = watch();
    say({ stroke });
    pass(100);
    addWhiteboardItems(theirs, [
      pen("line", [
        [500, 500],
        [600, 600],
      ]),
    ]);
    sync();
    expect(strokeOf(board)).toBeNull();
    say({});
    say({ stroke: { ...stroke, points: [700, 700, 710, 710] } });
    expect(strokeOf(board)).not.toBeNull();
    say({});
    pass(landingWaitMs + 100);
    expect(strokeOf(board)).toBeNull();
  });
});

describe("two people at once", () => {
  it("one moves what the other deletes: it is gone for both", () => {
    const theirs = boardWith([sticky("a", 100, 100), sticky("b", 300, 100)]);
    const { other, sync } = copyOf(theirs);
    const [one, two] = [openBoard(theirs), openBoard(other)];
    press(one.controller, [150, 150], [250, 250]);
    two.controller.select(["a"]);
    two.controller.deleteSelected();
    one.controller.pointerUp(at(250, 250));
    sync();
    expect(one.items()).toEqual(two.items());
    expect(one.items().map(({ id }) => id)).toEqual(["b"]);
    expect(one.controller.selected.size).toBe(0);
    two.controller.undo();
    sync();
    expect(one.items()).toEqual(two.items());
    // Whole again, though the move at the moment of the delete took its place away.
    expect(one.box("a")).toEqual([100, 100, 100, 100]);
  });

  it("each undoes only what they did themselves", () => {
    const theirs = boardWith([sticky("a", 100, 100), sticky("b", 300, 100)]);
    const { other, sync } = copyOf(theirs);
    const [one, two] = [openBoard(theirs), openBoard(other)];
    one.controller.edits.move(["a"], 10, 0, []);
    two.controller.edits.move(["b"], 20, 0, []);
    sync();
    one.controller.undo();
    one.controller.undo();
    sync();
    expect(two.box("a")).toEqual([100, 100, 100, 100]);
    expect(two.box("b")).toEqual([320, 100, 100, 100]);
    expect(Y.encodeStateVector(theirs)).toEqual(Y.encodeStateVector(other));
  });
});
