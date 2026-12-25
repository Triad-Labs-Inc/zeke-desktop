import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  type NewWhiteboardItem,
} from "@zeke/doc-format/whiteboardEditing";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardEdits, boardRefusals } from "../src/boardEdits.ts";
import { BoardModel } from "../src/boardModel.ts";
import { boardCapacityBytes, storedBytesOf } from "../src/fullness.ts";
import {
  arrow,
  boardWith,
  copyOf,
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
const longOnes = (name: string, count: number) =>
  Array.from({ length: count }, (_, i) => sticky(`${name}${i}`, 0, 0, { text: long }));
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
const noted = (ydoc: Y.Doc, measureText = measure) => {
  const asked: Array<number> = [];
  const note = (bytes: number) => {
    asked.push(bytes);
    return true;
  };
  // Weighing is nearly all these tests do, so a board nobody changed since is not weighed again.
  let weighed: number | undefined;
  ydoc.on("update", () => {
    weighed = undefined;
  });
  const weigh = () => (weighed ??= storedBytesOf(ydoc));
  const edits = new BoardEdits(new BoardModel(ydoc), {
    canEdit: () => true,
    hasRoom: note,
    hasRoomToChange: note,
    refuse: () => undefined,
    measure: measureText,
  });
  return {
    edits,
    /** What `edit` asked for, and what it then took. */
    of: (edit: () => void) => {
      asked.length = 0;
      const before = weigh();
      edit();
      return {
        asked: asked.reduce((sum, each) => sum + each, 0),
        took: weigh() - before,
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
      boardWith([
        ...all.map((id, i) => sticky(id, i, 0, { text: "Some words" })),
        ...longOnes("fill", 46),
      ]),
    );
    expect(board.controller.snapshot().fullness.share).toBeGreaterThanOrEqual(0.8);
    const dragged = all.slice(0, 4_999);
    board.controller.edits.move(dragged, 13.3, 7.7, dragged);
    expect(noticeOf(board)).toBeNull();
    const items = new Map(board.items().map((item) => [item.id, item]));
    expect(items.get("s4998")).toMatchObject({ box: [5_011.25, 7.75, 100, 100] });
    expect(items.get("s4999")).toMatchObject({ box: [4_999, 0, 100, 100] });
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });

  it("is refused where the document would outgrow what the server takes, and a delete never is", () => {
    // Enough for a move of all to outgrow the part kept free; the board is weighed at every move below.
    const all = Array.from({ length: 1_500 }, (_, i) => `s${i}`);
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
    edits.delete(all.slice(0, 750));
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

/** Someone else adds `items` to the board. */
const theyAdd = (board: TestBoard, items: ReadonlyArray<NewWhiteboardItem>) => {
  const { other, sync } = copyOf(board.ydoc);
  addWhiteboardItems(other, items);
  sync();
  return { other, sync };
};

describe("undo and redo on a full board", () => {
  it("bring back nothing the board has no room for, and keep the step for later", () => {
    const board = openBoard(filledBoard(boardCapacityBytes, longOnes("mine", 4)));
    const { controller } = board;
    controller.edits.delete(["mine0", "mine1", "mine2", "mine3"]);
    const { other, sync } = theyAdd(board, longOnes("theirs", 4));
    const full = board.items();
    controller.undo();
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    expect(board.items()).toEqual(full);
    expect(controller.snapshot().canUndo).toBe(true);
    deleteWhiteboardItems(other, ["theirs0", "theirs1", "theirs2", "theirs3"]);
    sync();
    controller.dismissNotice();
    controller.undo();
    expect(noticeOf(board)).toBeNull();
    expect(board.item("mine3")).toMatchObject({ text: long });

    controller.edits.delete(["mine0"]);
    controller.undo();
    controller.edits.add(longOnes("more", 1));
    controller.edits.delete(["more0"]);
    controller.undo();
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });

  it("refuse a redo the board has no room for, and keep it for later", () => {
    const board = openBoard(filledBoard(boardCapacityBytes - 45_000));
    const { controller } = board;
    controller.edits.add(longOnes("mine", 4));
    controller.undo();
    const { other, sync } = theyAdd(board, longOnes("theirs", 4));
    controller.redo();
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    expect(board.item("mine0")).toBeUndefined();
    expect(controller.snapshot().canRedo).toBe(true);
    deleteWhiteboardItems(other, ["theirs0", "theirs1", "theirs2", "theirs3"]);
    sync();
    controller.redo();
    expect(board.item("mine3")).toMatchObject({ text: long });
  });

  it("never outgrow the document by repeating", () => {
    const all = Array.from({ length: 1_000 }, (_, i) => `s${i}`);
    const board = openBoard(
      filledBoard(
        boardCapacityBytes - 10_000,
        all.map((id, i) => sticky(id, i, 0)),
      ),
    );
    const { controller } = board;
    controller.edits.move(all, 13.3, 7.7, []);
    for (let time = 0; time < 10; time += 1) {
      controller.undo();
      controller.redo();
    }
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    expect(storedBytesOf(board.ydoc)).toBeLessThan(docMaxEncodedBytes);
  });

  it("always take back an addition, though others filled the board past its limit", () => {
    const board = openBoard(filledBoard(boardCapacityBytes - 45_000));
    const { controller } = board;
    controller.addSticky([0, 0]);
    controller.stopEditing();
    controller.edits.add(longOnes("mine", 2));
    theyAdd(board, longOnes("theirs", 6));
    expect(storedBytesOf(board.ydoc)).toBeGreaterThan(docMaxEncodedBytes);
    controller.undo();
    expect(board.item("mine0")).toBeUndefined();
    controller.undo();
    expect(noticeOf(board)).toBeNull();
    expect(controller.snapshot().canUndo).toBe(false);
  });

  it("weigh the step that is run, past those that change nothing by now", () => {
    const board = openBoard(filledBoard(boardCapacityBytes, longOnes("mine", 4)));
    const { controller } = board;
    controller.edits.delete(["mine0", "mine1", "mine2", "mine3"]);
    controller.edits.add([sticky("brief", 0, 0)]);
    const { other, sync } = theyAdd(board, longOnes("theirs", 4));
    deleteWhiteboardItems(other, ["brief"]);
    sync();
    const full = board.items();
    controller.undo();
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    expect(board.items()).toEqual(full);
  });

  it("ask only for the step that is run, not for a larger one before it", () => {
    const board = openBoard(
      filledBoard(boardCapacityBytes, [...longOnes("mine", 4), sticky("brief", 0, 0)]),
    );
    const { controller } = board;
    controller.edits.delete(["mine0", "mine1", "mine2", "mine3"]);
    controller.edits.delete(["brief"]);
    theyAdd(board, longOnes("theirs", 4));
    controller.undo();
    expect(noticeOf(board)).toBeNull();
    expect(board.item("brief")).toBeDefined();
    controller.undo();
    expect(noticeOf(board)).toBe(boardRefusals.tooLarge);
    expect(board.item("mine0")).toBeUndefined();
  });

  it.each([
    ["last", 3, true],
    ["first", 0, false],
  ] as const)(
    "tell which words are left when others took the %s of what was undone twice",
    (_which, from, goesFurther) => {
      const ydoc = boardWith([sticky("a", 0, 0), sticky("big", 200, 0, { text: long })]);
      const { edits, of } = noted(ydoc);
      const { other, sync } = copyOf(ydoc);
      const type = (change: (text: Y.Text) => void) => {
        edits.type("a", change);
        edits.endTyping();
      };
      type((text) => text.insert(0, "abc"));
      edits.delete(["big"]);
      type((text) => text.insert(3, "def"));
      type((text) => text.delete(0, 6));
      edits.undo();
      edits.redo();
      edits.undo();
      sync();
      other.getMap<Y.Map<Y.Text>>("items").get("a")!.get("text")!.delete(from, 3);
      sync();
      // Nothing of "def" is left to take away: the undo goes on to what was deleted before it.
      const { asked, took } = of(() => edits.undo());
      expect(took > 5_000).toBe(goesFurther);
      expect(asked > 5_000).toBe(goesFurther);
      expect(asked + 100).toBeGreaterThanOrEqual(took);
    },
  );

  it("never ask for much less than they take, whatever others did in between", () => {
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    for (let round = 0; round < 30; round += 1) {
      const names = ["a", "b", "c", "d"];
      const ydoc = boardWith(
        names.map((id, i) => sticky(id, i * 200, 0, { text: long.slice(0, 900) })),
      );
      // Narrow letters: a long text still grows its box, in lines few enough to lay out quickly.
      const { edits, of } = noted(ydoc, (...text) => measure(...text) / 5);
      const { other, sync } = copyOf(ydoc);
      const change = (id: string): ReadonlyArray<() => void> => [
        () => edits.move([id], 1 + random(9), 3, []),
        () => edits.delete([id]),
        () => edits.style([id], { color: random(2) === 0 ? "blue" : "pink" }),
        () => edits.type(id, (text) => text.insert(0, long.slice(0, random(3_000)))),
        () => edits.type(id, (text) => text.delete(0, Math.min(text.length, random(900)))),
        () => {
          moveWhiteboardItems(other, [id], 5, 1 + random(9));
          sync();
        },
        () => {
          deleteWhiteboardItems(other, [id]);
          sync();
        },
      ];
      for (let step = 0; step < 14; step += 1) {
        const choices = change(names[random(4)]!);
        choices[random(choices.length)]!();
        edits.endTyping();
        if (random(3) > 0) continue;
        const { asked, took } = of(random(3) === 0 ? () => edits.redo() : () => edits.undo());
        // A few bytes of struct ids go uncounted; thousands are kept free for that.
        expect(asked + 100).toBeGreaterThanOrEqual(took);
      }
    }
  });

  it("ask for what they bring back and not much more, after others of their kind too", () => {
    // Every run is weighed twice, so the board is only as large as the bounds below need.
    const some = 200;
    const last = ids[some - 1]!;
    const others = ids.slice(0, some - 1);
    const ydoc = boardWith(stickies().slice(0, some));
    const { edits, of } = noted(ydoc);
    const steps: ReadonlyArray<() => void> = [
      () => edits.move(others, 13.25, 7.75, others),
      () => edits.style(others, { color: "blue" }),
      () => edits.delete(others.slice(0, 100)),
      () => void edits.add(longOnes("new", 3)),
      () => edits.setBox(last, [0, 0, 300, 300]),
      () => edits.type(last, (text) => text.insert(3, long.slice(0, 5_000))),
      () => edits.type(last, (text) => text.delete(0, 4_000)),
    ];
    for (const step of steps) {
      step();
      edits.endTyping();
    }
    for (let round = 0; round < 3; round += 1) {
      for (const run of [() => edits.undo(), () => edits.redo()]) {
        for (let time = 0; time < steps.length; time += 1) {
          const { asked, took } = of(run);
          expect(asked).toBeGreaterThanOrEqual(took);
          expect(asked - Math.max(0, took)).toBeLessThan(60 * some);
        }
      }
    }
  });

  it("weigh a text put back in place of a long one as the little it adds", () => {
    const board = openBoard(filledBoard(boardCapacityBytes, longOnes("mine", 1)));
    const { edits } = board.controller;
    edits.type("mine0", (text) => {
      text.delete(0, 10_000);
      text.insert(0, "y".repeat(10_000));
    });
    board.controller.undo();
    expect(noticeOf(board)).toBeNull();
    expect(board.item("mine0")).toMatchObject({ text: long });
  });
});
