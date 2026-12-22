import { type NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardEdits, boardRefusals } from "../src/boardEdits.ts";
import { BoardModel } from "../src/boardModel.ts";
import { boardCapacityBytes, storedBytesOf } from "../src/fullness.ts";
import {
  arrow,
  boardWith,
  filledBoard,
  measure,
  openBoard,
  sticky,
  type TestBoard,
} from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const long = "x".repeat(10_000);
const noticeOf = (board: TestBoard) => board.controller.snapshot().notice;
const levelOf = (board: TestBoard) => board.controller.snapshot().fullness.level;

describe("the room on a board", () => {
  it("comes back when something is deleted, without opening the board anew", () => {
    const board = openBoard(filledBoard(boardCapacityBytes));
    board.controller.pasteText(long);
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    board.controller.edits.delete(["fill0", "fill1"]);
    board.controller.dismissNotice();
    board.controller.pasteText(long);
    expect(noticeOf(board)).toBeNull();
    expect(board.items().at(-1)).toMatchObject({ text: long });
  });

  it("is told to have come back a moment after", () => {
    const board = openBoard(filledBoard(boardCapacityBytes + 500));
    expect(levelOf(board)).toBe("full");
    board.controller.edits.delete(["fill60"]);
    vi.advanceTimersByTime(10_000);
    expect(levelOf(board)).toBe("nearly-full");
    board.controller.edits.delete(Array.from({ length: 60 }, (_, i) => `fill${i}`));
    vi.advanceTimersByTime(10_000);
    expect(levelOf(board)).toBe("roomy");
  });

  it("is not used up by moving the same items again and again", () => {
    const ids = Array.from({ length: 1_000 }, (_, i) => `s${i}`);
    const board = openBoard(
      filledBoard(
        1_250_000,
        ids.map((id, i) => sticky(id, i, 0)),
      ),
    );
    for (let time = 0; time < 12; time += 1) board.controller.edits.move(ids, 13.3, 7.7, []);
    expect(noticeOf(board)).toBeNull();
    expect(board.box("s0")![0]).toBeGreaterThan(150);
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });
});

/** Edits that note how much room each asks for, on a board with all of it. */
const noted = (ydoc: Y.Doc) => {
  const asked: Array<number> = [];
  const note = (bytes: number) => {
    asked.push(bytes);
    return true;
  };
  const edits = new BoardEdits(new BoardModel(ydoc), {
    canEdit: () => true,
    hasRoom: note,
    hasRoomToChange: note,
    refuse: () => undefined,
    measure,
  });
  return {
    edits,
    /** What `edit` asked for, and what it then took. */
    of: (edit: () => void) => {
      asked.length = 0;
      const before = storedBytesOf(ydoc);
      edit();
      return {
        asked: asked.reduce((sum, each) => sum + each, 0),
        took: storedBytesOf(ydoc) - before,
      };
    },
  };
};

const ids = Array.from({ length: 1_000 }, () => crypto.randomUUID());
const most = ids.slice(0, 999);
const stickies = () => ids.map((id, i) => sticky(id, i, 0, { text: "Some words" }));
const texts = () =>
  ids.map((id, i): NewWhiteboardItem => ({
    id,
    type: "text",
    box: [i, 0, 100, 30],
    color: "ink",
    fontSize: 24,
    text: "Some words",
  }));
const arrows = () => ids.map((id, i) => arrow(id, [i, 0], [i, 100]));

describe("a change to what is there", () => {
  it.each<
    readonly [
      string,
      () => ReadonlyArray<NewWhiteboardItem>,
      (edits: BoardEdits, time: number) => void,
    ]
  >([
    ["a move", stickies, (edits) => edits.move(most, 13.25, 7.75, [])],
    ["a move of free arrows", arrows, (edits) => edits.move(most, 13.25, 7.75, [])],
    [
      "a drag that brings to the front",
      stickies,
      (edits, time) => {
        const moved = time % 2 === 0 ? most : ids.slice(1);
        edits.move(moved, 13.25, 7.75, moved);
      },
    ],
    [
      "a colour",
      stickies,
      (edits, time) => edits.style(most, { color: time % 2 ? "blue" : "pink" }),
    ],
    ["a font size", texts, (edits, time) => edits.style(most, { fontSize: 30 + time * 1.3 })],
    [
      "an order",
      stickies,
      (edits, time) => edits.reorder(time % 2 === 0 ? ids.slice(500) : ids.slice(0, 500), "back"),
    ],
    [
      "a resize",
      stickies,
      (edits, time) => {
        for (const id of most.slice(0, 100)) edits.setBox(id, [time + 0.25, 1.25, 300.25, 300.25]);
      },
    ],
    [
      "an arrow's end",
      arrows,
      (edits, time) => {
        for (const id of most.slice(0, 100)) {
          edits.setArrowEnd(id, "to", { itemId: ids[time]!, at: [900_000.25, 7.75] });
        }
      },
    ],
  ])("asks for what %s takes and not much more", (_name, items, change) => {
    const { edits, of } = noted(boardWith(items()));
    for (let time = 1; time <= 4; time += 1) {
      const { asked, took } = of(() => change(edits, time));
      expect(asked).toBeGreaterThanOrEqual(took);
      expect(asked).toBeGreaterThan(0);
    }
    const { asked, took } = of(() => change(edits, 5));
    // Each item's part is a guess at the longest it can be: an arrow's end may name a new item.
    expect(asked - took).toBeLessThan(100 * most.length);
  });

  it("lets nearly all of five thousand stickies be dragged on a board four fifths full", () => {
    const all = Array.from({ length: 5_000 }, (_, i) => `s${i}`);
    const board = openBoard(
      filledBoard(
        boardCapacityBytes * 0.82,
        all.map((id, i) => sticky(id, i, 0, { text: "Some words" })),
      ),
    );
    const dragged = all.slice(0, 4_999);
    board.controller.edits.move(dragged, 13.3, 7.7, dragged);
    expect(noticeOf(board)).toBeNull();
    expect(board.box("s4998")).toEqual([5_011.25, 7.75, 100, 100]);
    expect(board.box("s4999")).toEqual([4_999, 0, 100, 100]);
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });

  it("is refused where the document would outgrow what the server takes, and a delete never is", () => {
    const all = Array.from({ length: 5_000 }, (_, i) => `s${i}`);
    const board = openBoard(
      filledBoard(
        boardCapacityBytes,
        all.map((id, i) => sticky(id, i, 0)),
      ),
    );
    const { edits } = board.controller;
    edits.move(all, 13.3, 7.7, []);
    expect(board.writes()).toBe(0);
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    // A small one takes from the part kept free of additions.
    board.controller.dismissNotice();
    edits.move(["s0"], 10, 0, ["s0"]);
    expect(noticeOf(board)).toBeNull();
    expect(board.box("s0")).toEqual([10, 0, 100, 100]);
    for (let time = 0; noticeOf(board) === null; time += 1) edits.move(all.slice(0, 100), 1, 1, []);
    board.writes();
    edits.delete(all.slice(0, 2_500));
    expect(board.writes()).toBe(1);
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });

  it("says nothing to someone who may not edit", () => {
    const refuse = vi.fn<(message: string) => void>();
    const edits = new BoardEdits(new BoardModel(boardWith([sticky("a", 0, 0)])), {
      canEdit: () => false,
      hasRoom: () => false,
      hasRoomToChange: () => false,
      refuse,
      measure,
    });
    edits.move(["a"], 1, 1, ["a"]);
    edits.reorder(["a"], "front");
    edits.setLook("sketchy");
    expect(edits.style(["a"], { color: "blue" })).toBe(false);
    expect(edits.undo()).toBe(false);
    expect(refuse).not.toHaveBeenCalled();
  });

  it("does not give the next sticky a colour that was refused", () => {
    const board = openBoard(filledBoard(docMaxEncodedBytes - 5_000));
    board.controller.select(["last"]);
    board.controller.dismissNotice();
    const marks = () => noticeOf(board) !== null;
    for (const color of ["pink", "blue"] as const) {
      for (let time = 0; time < 20 && !marks(); time += 1) {
        board.controller.colorSelected(color === "pink" && time % 2 === 0 ? "green" : color);
      }
    }
    expect(marks()).toBe(true);
    const kept = board.item("last");
    board.controller.colorSelected("clay");
    expect(board.item("last")).toEqual(kept);
    board.controller.edits.delete(["fill0", "fill1", "fill2"]);
    board.controller.addSticky([0, 0]);
    expect(board.items().at(-1)).not.toMatchObject({ color: "clay" });
  });
});
