import { describe, expect, it } from "vitest";
import {
  isRemoval,
  keptAfterRemoved,
  scrollAfterRemoval,
} from "../src/renderer/lib/useListScroll.ts";

/**
 * The rules of rows leaving a list of messages (`useListScroll.ts`): a
 * removal is told apart from a reload or an older page, and nothing the
 * person is looking at moves.
 */

describe("A removal", () => {
  it("is rows taken out with none added, in the same order, whichever rows left", () => {
    expect(isRemoval(["a", "b", "c"], ["b", "c"])).toBe(true);
    expect(isRemoval(["a", "b", "c"], ["a", "b"])).toBe(true);
    expect(isRemoval(["a", "b", "c"], ["a", "c"])).toBe(true);
    expect(isRemoval(["a", "b", "c", "d"], ["b", "d"])).toBe(true);
    expect(isRemoval(["a"], [])).toBe(true);
  });

  it("is never a reload, an older page, a new message or no change", () => {
    expect(isRemoval(["a", "b"], ["a", "b"])).toBe(false);
    expect(isRemoval(["b", "c"], ["a", "b", "c"])).toBe(false);
    expect(isRemoval(["a", "b"], ["a", "b", "c"])).toBe(false);
    // A row gone and another added: not only a removal.
    expect(isRemoval(["a", "b", "c"], ["a", "x"])).toBe(false);
    // Reordered.
    expect(isRemoval(["a", "b", "c"], ["c", "a"])).toBe(false);
    expect(isRemoval([], [])).toBe(false);
  });

  it("names the row that now stands where the first row that left stood", () => {
    expect(keptAfterRemoved(["a", "b", "c"], ["a", "c"])).toBe("c");
    expect(keptAfterRemoved(["a", "b", "c"], ["b", "c"])).toBe("b");
    expect(keptAfterRemoved(["a", "b", "c", "d"], ["a", "d"])).toBe("d");
    expect(keptAfterRemoved(["a", "b", "c"], ["a", "b"])).toBeUndefined();
    expect(keptAfterRemoved(["a", "b"], ["a", "b"])).toBeUndefined();
  });
});

describe("The scroll position after a removal", () => {
  const reading = { wasScrollTop: 500, wasAtBottom: false };

  it("stays at the bottom for someone who was there", () => {
    expect(
      scrollAfterRemoval({ ...reading, wasAtBottom: true, removedTop: 100, removedHeight: 50 }),
    ).toBe("bottom");
    expect(
      scrollAfterRemoval({
        ...reading,
        wasAtBottom: true,
        removedTop: undefined,
        removedHeight: 50,
      }),
    ).toBe("bottom");
  });

  it("moves up by the height that left above the view", () => {
    expect(scrollAfterRemoval({ ...reading, removedTop: 100, removedHeight: 50 })).toBe(450);
    // A row that straddled the view's top: only the part above it.
    expect(scrollAfterRemoval({ ...reading, removedTop: 480, removedHeight: 50 })).toBe(480);
  });

  it("moves nothing for rows that left within or below the view, or at the end", () => {
    expect(scrollAfterRemoval({ ...reading, removedTop: 500, removedHeight: 50 })).toBe(500);
    expect(scrollAfterRemoval({ ...reading, removedTop: 700, removedHeight: 50 })).toBe(500);
    expect(scrollAfterRemoval({ ...reading, removedTop: undefined, removedHeight: 50 })).toBe(500);
  });
});
