import { describe, expect, it } from "vitest";
import {
  isRemoval,
  keptAfterRemoved,
  loadOlderWithinPx,
  olderAddedAbove,
  removalOf,
  scrollAfterAnchorMove,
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

  it("may come with new rows at the end only, in the same view", () => {
    // The first row loaded deleted while a new message arrived.
    expect(removalOf(["a", "b", "c"], ["b", "c", "x"])).toEqual({
      kept: ["b", "c"],
      appended: true,
    });
    expect(removalOf(["a", "b", "c"], ["a", "c"])).toEqual({ kept: ["a", "c"], appended: false });
    // Nothing left: a new message alone, or no change.
    expect(removalOf(["a", "b"], ["a", "b", "x"])).toBeUndefined();
    expect(removalOf(["a", "b"], ["a", "b"])).toBeUndefined();
    // New rows anywhere but the end: a reload or an older page.
    expect(removalOf(["a", "b", "c"], ["x", "b", "c"])).toBeUndefined();
    expect(removalOf(["a", "b", "c"], ["b", "x", "c"])).toBeUndefined();
    // Reordered.
    expect(removalOf(["a", "b", "c"], ["c", "a", "x"])).toBeUndefined();
    expect(removalOf([], ["x"])).toBeUndefined();
  });

  it("is never lists with no row in common: a fresh newest page is a reload", () => {
    expect(removalOf(["a", "b", "c"], ["x", "y", "z"])).toBeUndefined();
    expect(removalOf(["a", "b", "c"], ["x"])).toBeUndefined();
    expect(removalOf(["a"], [])).toBeUndefined();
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

  it("moves by the height that left above the view alone when rows left above and below it", () => {
    // The row at the view's top stays, and moved up 50: rows that left
    // above it. The 300 that left below it move nothing.
    expect(
      scrollAfterRemoval({ ...reading, anchorMoved: 50, removedTop: 100, removedHeight: 350 }),
    ).toBe(450);
    // Nothing left above the row at the top: nothing moves.
    expect(
      scrollAfterRemoval({ ...reading, anchorMoved: 0, removedTop: 700, removedHeight: 50 }),
    ).toBe(500);
    expect(
      scrollAfterRemoval({
        ...reading,
        wasAtBottom: true,
        anchorMoved: 50,
        removedTop: 100,
        removedHeight: 50,
      }),
    ).toBe("bottom");
  });

  it("moves nothing for rows that left within or below the view, or at the end", () => {
    expect(scrollAfterRemoval({ ...reading, removedTop: 500, removedHeight: 50 })).toBe(500);
    expect(scrollAfterRemoval({ ...reading, removedTop: 700, removedHeight: 50 })).toBe(500);
    expect(scrollAfterRemoval({ ...reading, removedTop: undefined, removedHeight: 50 })).toBe(500);
  });
});

describe("Older rows added above", () => {
  it("are new rows before the first row kept, also when the first row left in the same view", () => {
    expect(olderAddedAbove(["a", "b", "c"], ["x", "y", "a", "b", "c"])).toBe(true);
    // The first row deleted as an older page arrived: still an older page.
    expect(olderAddedAbove(["a", "b", "c"], ["x", "y", "b", "c"])).toBe(true);
    expect(removalOf(["a", "b", "c"], ["x", "y", "b", "c"])).toBeUndefined();
  });

  it("are never a reload, a removal or a new message", () => {
    // A fresh newest page that kept the last rows.
    expect(olderAddedAbove(["a", "b", "c"], ["b", "c", "x"])).toBe(false);
    expect(olderAddedAbove(["a", "b", "c"], ["x", "y", "z"])).toBe(false);
    expect(olderAddedAbove(["a", "b", "c"], ["b", "c"])).toBe(false);
    expect(olderAddedAbove(["a", "b"], ["a", "b", "x"])).toBe(false);
  });
});

describe("Keeping the anchor in place", () => {
  it("shifts scrollTop by the anchor's exact content-coordinate delta and never below zero", () => {
    // Anchor moved down by 428px (e.g. 500px prepended minus 72px header dropped on group merge).
    expect(scrollAfterAnchorMove(100, 72, 500)).toBe(528);
    // Anchor moved up by 60px (something collapsed above).
    expect(scrollAfterAnchorMove(200, 300, 240)).toBe(140);
    // Anchor moved up further than scrollTop: clamps at 0.
    expect(scrollAfterAnchorMove(30, 100, 20)).toBe(0);
    // Unchanged anchor leaves scrollTop unchanged.
    expect(scrollAfterAnchorMove(400, 420, 420)).toBe(400);
  });
});

describe("Preload threshold for older messages", () => {
  it("is at least 1200 px and scales to 1.5 viewports on taller windows", () => {
    expect(loadOlderWithinPx(0)).toBe(1200);
    expect(loadOlderWithinPx(400)).toBe(1200);
    expect(loadOlderWithinPx(800)).toBe(1200);
    expect(loadOlderWithinPx(1000)).toBe(1500);
    expect(loadOlderWithinPx(1201)).toBe(1802);
  });
});
