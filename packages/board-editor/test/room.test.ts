import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardRefusals } from "../src/boardEdits.ts";
import { boardCapacityBytes, storedBytesOf } from "../src/fullness.ts";
import { filledBoard, openBoard, sticky, type TestBoard } from "./helpers.ts";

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
