import type { WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import type { StudioSheetDefinition } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import { type CommentKeyPress, isCommentKey } from "../src/renderer/lib/commentKeys.ts";
import {
  cellCommentRequestAnchor,
  offSheetLabel,
  sheetCommentAnchorLabel,
  sheetCommentQuote,
  sheetCommentsView,
  sheetCommentTargetFromSelection,
  sheetGridCommentMarks,
} from "../src/renderer/lib/sheetComments.ts";

/**
 * A workbook's comments on cells and ranges (boards D26, B13, B14): their
 * reading order, what each card says it is on, the quote a new one keeps,
 * and the grid's clay corners and selected frame.
 */

const commentOf = (
  id: string,
  options: { resolved?: boolean; replies?: number; author?: string } = {},
): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "wb-1",
  authorId: "u-ada",
  authorName: options.author ?? "Ada",
  authorImage: null,
  quote: "",
  body: `Note ${id}`,
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: options.resolved === true ? "2026-12-01T10:00:00.000Z" : null,
  resolvedByUserId: options.resolved === true ? "u-ada" : null,
  resolvedByName: options.resolved === true ? "Ada" : null,
  createdAt: "2026-12-01T09:00:00.000Z",
  replies: Array.from({ length: options.replies ?? 0 }, (_, index) => ({
    _tag: "DocCommentReply",
    id: `${id}-r${index}`,
    commentId: id,
    authorId: "u-grace",
    authorName: "Grace",
    authorImage: null,
    body: `Reply ${index + 1}`,
    mentionedUserIds: [],
    createdAt: "2026-12-01T09:30:00.000Z",
  })),
});

const at = (sheetId: string, start: string, end: string | null = null) =>
  ({ sheetId, start, end }) satisfies WorkbookCommentAnchorPlace;

const model: StudioSheetDefinition = {
  sheetId: "s-model",
  name: "Model",
  index: 0,
  cells: {
    A1: { input: "Line" },
    E1: { input: "Q4" },
    A5: { input: "Services" },
    E5: { input: "1200", value: 1200, formatted: "$1,200" },
    C3: { input: "  spread\nover lines  " },
  },
};

describe("a workbook's comments, in reading order", () => {
  it("lists by sheet order, then top-left row and column, then bottom-right", () => {
    const comments = ["c-late", "c-range", "c-cell", "c-other", "c-off", "c-col"].map((id) =>
      commentOf(id),
    );
    const anchors = new Map([
      ["c-late", at("s-model", "A9")],
      ["c-range", at("s-model", "B2", "D4")],
      ["c-cell", at("s-model", "B2")],
      ["c-other", at("s-hiring", "A1")],
      ["c-col", at("s-model", "C2")],
    ]);
    const view = sheetCommentsView(comments, anchors, ["s-model", "s-hiring"], "s-model");
    expect(view.currentOpen.map((thread) => thread.comment.id)).toEqual([
      "c-cell",
      "c-range",
      "c-col",
      "c-late",
    ]);
    expect(view.allOpen.map((group) => group.scopeId)).toEqual(["s-model", "s-hiring", null]);
    expect(view.counts).toEqual({ open: 6, openInScope: 4, resolved: 0, resolvedInScope: 0 });
  });
});

describe("what a comment is on", () => {
  it("names a cell with its row's label and its column's header (board D26)", () => {
    expect(sheetCommentAnchorLabel({ place: at("s-model", "E5"), sheet: model, quote: "" })).toBe(
      "E5 · Services, Q4",
    );
  });

  it("leaves out an empty label, or the label of the cell's own row or column", () => {
    expect(sheetCommentAnchorLabel({ place: at("s-model", "E2"), sheet: model, quote: "" })).toBe(
      "E2 · Q4",
    );
    expect(sheetCommentAnchorLabel({ place: at("s-model", "B5"), sheet: model, quote: "" })).toBe(
      "B5 · Services",
    );
    expect(sheetCommentAnchorLabel({ place: at("s-model", "A5"), sheet: model, quote: "" })).toBe(
      "A5 · Line",
    );
    expect(sheetCommentAnchorLabel({ place: at("s-model", "E1"), sheet: model, quote: "" })).toBe(
      "E1 · Line",
    );
    expect(sheetCommentAnchorLabel({ place: at("s-model", "A1"), sheet: model, quote: "" })).toBe(
      "A1",
    );
    expect(
      sheetCommentAnchorLabel({ place: at("s-model", "G9"), sheet: undefined, quote: "" }),
    ).toBe("G9");
  });

  it("names a range by its corners", () => {
    expect(
      sheetCommentAnchorLabel({ place: at("s-model", "B2", "D4"), sheet: model, quote: "x" }),
    ).toBe("B2:D4");
  });

  it("says its quote, or that it is no longer on a sheet, once its sheet is gone", () => {
    expect(sheetCommentAnchorLabel({ place: null, sheet: undefined, quote: "$1,200" })).toBe(
      "$1,200",
    );
    expect(sheetCommentAnchorLabel({ place: null, sheet: undefined, quote: "  " })).toBe(
      offSheetLabel,
    );
  });
});

describe("a new comment's quote and anchor", () => {
  it("quotes a cell's shown text, an empty cell's address, or a range's corners", () => {
    expect(sheetCommentQuote(model, { sheetId: "s-model", start: "E5" })).toBe("$1,200");
    expect(sheetCommentQuote(model, { sheetId: "s-model", start: "C3" })).toBe("spread over lines");
    expect(sheetCommentQuote(model, { sheetId: "s-model", start: "H8" })).toBe("H8");
    expect(sheetCommentQuote(model, { sheetId: "s-model", start: "B2", end: "D4" })).toBe("B2:D4");
  });

  it("turns the grid's selection into a target, top-left first", () => {
    expect(
      sheetCommentTargetFromSelection("s-model", {
        anchor: { row: 4, col: 4 },
        focus: { row: 2, col: 2 },
      }),
    ).toEqual({ sheetId: "s-model", start: "B2", end: "D4" });
    expect(
      sheetCommentTargetFromSelection("s-model", {
        anchor: { row: 5, col: 5 },
        focus: { row: 5, col: 5 },
      }),
    ).toEqual({ sheetId: "s-model", start: "E5" });
  });

  it("sends a cell anchor with no end for one cell", () => {
    expect(cellCommentRequestAnchor({ sheetId: "s-model", start: "E5" })).toEqual({
      kind: "cell",
      sheetId: "s-model",
      start: "E5",
    });
    expect(cellCommentRequestAnchor({ sheetId: "s-model", start: "B2", end: "D4" })).toEqual({
      kind: "cell",
      sheetId: "s-model",
      start: "B2",
      end: "D4",
    });
  });
});

describe("the grid's comment marks", () => {
  const comments = [
    commentOf("c-cell", { replies: 2 }),
    commentOf("c-range"),
    commentOf("c-shared", { author: "Grace" }),
    commentOf("c-done", { resolved: true }),
    commentOf("c-away"),
  ];
  const anchors = new Map([
    ["c-cell", at("s-model", "E5")],
    ["c-range", at("s-model", "B2", "D4")],
    ["c-shared", at("s-model", "D2")],
    ["c-done", at("s-model", "G7")],
    ["c-away", at("s-hiring", "A1")],
  ]);
  const view = sheetCommentsView(comments, anchors, ["s-model", "s-hiring"], "s-model");
  const threads = [...view.allOpen, ...view.allResolved].flatMap((group) => group.threads);

  it("puts a clay corner on each open thread's top-right cell, never a resolved one's", () => {
    const marks = sheetGridCommentMarks(threads, null, "s-model");
    expect([...marks.cornerByCell.keys()].toSorted()).toEqual(["D2", "E5"]);
    expect(marks.cornerByCell.get("E5")).toEqual({
      threadId: "c-cell",
      count: 1,
      active: false,
      preview: {
        authorName: "Ada",
        body: "Note c-cell",
        createdAt: "2026-12-01T09:00:00.000Z",
        replyCount: 2,
      },
    });
    // B2:D4's corner is D2, shared with the comment on D2 itself: the first in reading order opens.
    expect(marks.cornerByCell.get("D2")).toMatchObject({ threadId: "c-range", count: 2 });
    expect(marks.selectedRange).toBeNull();
  });

  it("opens the selected thread from a shared corner, and frames its cells", () => {
    const marks = sheetGridCommentMarks(threads, "c-shared", "s-model");
    expect(marks.cornerByCell.get("D2")).toMatchObject({
      threadId: "c-shared",
      count: 2,
      active: true,
      preview: { authorName: "Grace" },
    });
    expect(marks.selectedRange).toEqual({ startRow: 2, startCol: 4, endRow: 2, endCol: 4 });
    expect(sheetGridCommentMarks(threads, "c-range", "s-model").selectedRange).toEqual({
      startRow: 2,
      startCol: 2,
      endRow: 4,
      endCol: 4,
    });
  });

  it("frames a resolved thread picked in the panel, with no corner", () => {
    const marks = sheetGridCommentMarks(threads, "c-done", "s-model");
    expect(marks.cornerByCell.has("G7")).toBe(false);
    expect(marks.selectedRange).toEqual({ startRow: 7, startCol: 7, endRow: 7, endCol: 7 });
  });

  it("draws only the sheet shown", () => {
    const marks = sheetGridCommentMarks(threads, "c-away", "s-model");
    expect(marks.cornerByCell.has("A1")).toBe(false);
    expect(marks.selectedRange).toBeNull();
    expect([...sheetGridCommentMarks(threads, null, "s-hiring").cornerByCell.keys()]).toEqual([
      "A1",
    ]);
  });
});

/** A key press, ⌥⌘M unless changed. */
const press = (overrides: Partial<CommentKeyPress>) =>
  isCommentKey({
    code: "KeyM",
    altKey: true,
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    ...overrides,
  });

describe("the comment keys", () => {
  it("are ⌥⌘M (or Alt+Ctrl+M), read by code", () => {
    expect(press({})).toBe(true);
    expect(press({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(press({ shiftKey: true })).toBe(false);
    expect(press({ altKey: false })).toBe(false);
    expect(press({ code: "KeyN" })).toBe(false);
  });
});
