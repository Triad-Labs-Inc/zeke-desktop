// @vitest-environment jsdom
import type { WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import type {
  SheetRevealTarget,
  StudioSheetsCommentProps,
} from "../src/renderer/components/studio/studio-sheets-comments.tsx";
import { StudioSheetsViewer } from "../src/renderer/components/studio/studio-sheets-viewer.tsx";
import type { SheetsToolbarSlot } from "../src/renderer/components/studio/studio-sheets-toolbar.tsx";
import { sheetCommentsView } from "../src/renderer/lib/sheetComments.ts";
import type { SheetsSession } from "../src/renderer/lib/sheetsSession.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * Comments in a Space workbook's grid (board D26): a clay corner on each
 * cell with an open thread, its hover preview and click; the selected
 * thread's cells tinted inside an ink frame; Comment on the right-click
 * menu and ⌥⌘M, on a cell or the whole selected range; moving to a
 * thread's cells from outside; and none of it in Studio's grid.
 */

installDialogShims();

// The grid has main wait for its last edit.
beforeEach(() => void stubZeke());
afterEach(cleanup);

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: {
        A1: { input: "Line" },
        E1: { input: "Q4" },
        A5: { input: "Services" },
        E5: { input: "1200" },
      },
    },
    { sheetId: "s-hiring", name: "Hiring", index: 1, cells: { A1: { input: "Role" } } },
  ],
  charts: [],
};

const commentOf = (id: string, resolved = false, replies = 0): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "wb-1",
  authorId: "u-ada",
  authorName: "Ada Lovelace",
  authorImage: null,
  quote: "",
  body: `About ${id}`,
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: resolved ? "2026-12-01T10:00:00.000Z" : null,
  resolvedByUserId: resolved ? "u-ada" : null,
  resolvedByName: resolved ? "Ada" : null,
  createdAt: "2026-12-01T09:00:00.000Z",
  replies: Array.from({ length: replies }, (_, index) => ({
    _tag: "DocCommentReply",
    id: `${id}-r${index}`,
    commentId: id,
    authorId: "u-grace",
    authorName: "Grace",
    authorImage: null,
    body: "Yes",
    mentionedUserIds: [],
    createdAt: "2026-12-01T09:30:00.000Z",
  })),
});

const anchors = new Map<string, WorkbookCommentAnchorPlace>([
  ["c-cell", { sheetId: "s-model", start: "E5", end: null }],
  ["c-range", { sheetId: "s-model", start: "B2", end: "D4" }],
  ["c-done", { sheetId: "s-model", start: "G7", end: null }],
  ["c-hiring", { sheetId: "s-hiring", start: "A1", end: null }],
]);
const threads = (() => {
  const view = sheetCommentsView(
    [commentOf("c-cell", false, 2), commentOf("c-range"), commentOf("c-done", true)],
    anchors,
    ["s-model", "s-hiring"],
    "s-model",
  );
  return [...view.allOpen, ...view.allResolved].flatMap((group) => group.threads);
})();

/** A session that records what the grid asks of it and changes nothing. */
const noop = () => {};

const fakeSession = () => {
  const session: SheetsSession = {
    saving: false,
    canUndo: false,
    canRedo: false,
    conflict: null,
    errorMessage: null,
    dismissConflict: noop,
    dismissError: noop,
    getVersionSnapshot: () => ({ versionId: null, versionNumber: null }),
    flushPendingSaves: async () => true,
    enqueueSheetOps: vi.fn<SheetsSession["enqueueSheetOps"]>(async () => true),
    handleUndo: vi.fn<SheetsSession["handleUndo"]>(),
    handleRedo: vi.fn<SheetsSession["handleRedo"]>(),
    handleClearSelection: vi.fn<SheetsSession["handleClearSelection"]>(),
    handleApplyNumberFormat: vi.fn<SheetsSession["handleApplyNumberFormat"]>(),
    handleToggleBold: vi.fn<SheetsSession["handleToggleBold"]>(),
    handleToggleItalic: vi.fn<SheetsSession["handleToggleItalic"]>(),
    handleSetAlign: vi.fn<SheetsSession["handleSetAlign"]>(),
    handleSetTextColor: vi.fn<SheetsSession["handleSetTextColor"]>(),
    handleSetFillColor: vi.fn<SheetsSession["handleSetFillColor"]>(),
    handleSetFreeze: vi.fn<SheetsSession["handleSetFreeze"]>(),
    handleCommitColumnWidth: vi.fn<SheetsSession["handleCommitColumnWidth"]>(async () => true),
    handleUpsertChart: vi.fn<SheetsSession["handleUpsertChart"]>(async () => true),
    handleRemoveChart: vi.fn<SheetsSession["handleRemoveChart"]>(),
    handleAddSheet: vi.fn<SheetsSession["handleAddSheet"]>(),
    handleRenameSheet: vi.fn<SheetsSession["handleRenameSheet"]>(),
    handleDeleteSheet: vi.fn<SheetsSession["handleDeleteSheet"]>(),
    pasteTsvText: vi.fn<SheetsSession["pasteTsvText"]>(),
    handleReloadLatest: noop,
    handleReapplyConflict: noop,
  };
  return { session, useSheetsSession: () => session };
};

const commentsOf = (
  overrides: Partial<StudioSheetsCommentProps> = {},
): StudioSheetsCommentProps => ({
  threads,
  activeCommentId: null,
  onSelectComment: vi.fn<StudioSheetsCommentProps["onSelectComment"]>(),
  onStartComment: vi.fn<StudioSheetsCommentProps["onStartComment"]>(),
  ...overrides,
});

const renderGrid = (
  options: {
    comments?: StudioSheetsCommentProps | null;
    readOnly?: boolean;
    revealTarget?: SheetRevealTarget | null;
    renderToolbar?: (slot: SheetsToolbarSlot) => null;
  } = {},
) => {
  const { session, useSheetsSession } = fakeSession();
  const view = (next: typeof options) => (
    <StudioSheetsViewer
      fileId="wb-1"
      workbook={workbook}
      charts={[]}
      readOnly={next.readOnly ?? false}
      useSheetsSession={useSheetsSession}
      comments={next.comments}
      revealTarget={next.revealTarget}
      renderToolbar={next.renderToolbar}
    />
  );
  const rendered = render(view(options));
  return {
    session,
    rerender: (next: typeof options) => rendered.rerender(view({ ...options, ...next })),
  };
};

const cell = (ref: string) => {
  const found = document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
  if (found === null) throw new Error(`No cell ${ref}`);
  return found;
};
const corner = (ref: string) =>
  cell(ref).querySelector<HTMLElement>(`[data-comment-corner="${ref}"]`);
const frameOf = (ref: string) =>
  cell(ref).querySelector<HTMLElement>('[data-testid="sheet-comment-frame"]');
const grid = (name = "Model") => screen.getByRole("grid", { name: `Spreadsheet ${name}` });
const selectedRefs = () =>
  [...document.querySelectorAll<HTMLElement>('td[aria-selected="true"]')].map(
    (each) => each.dataset["cellRef"],
  );
const commentKey = { code: "KeyM", key: "µ", altKey: true, metaKey: true };

const px = (value: string) => Number.parseFloat(value) || 0;
/** Makes `scroller` clamp its scroll offsets to the rows and columns it draws, as a browser does. */
const clampScrollToContent = (scroller: HTMLElement) => {
  let top = 0;
  let left = 0;
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      const height = [...scroller.querySelectorAll<HTMLElement>("tr")].reduce(
        (sum, row) => sum + px(row.style.height),
        0,
      );
      top = Math.max(0, Math.min(value, height));
    },
  });
  Object.defineProperty(scroller, "scrollLeft", {
    configurable: true,
    get: () => left,
    set: (value: number) => {
      const width = px(scroller.querySelector<HTMLElement>("table")?.style.width ?? "0");
      left = Math.max(0, Math.min(value, width));
    },
  });
};

describe("comments in a workbook's grid", () => {
  it("draws no comment marks, menu or keys in Studio's grid", () => {
    renderGrid();
    expect(document.querySelector("[data-comment-corner]")).toBeNull();
    expect(document.querySelector('[data-testid="sheet-comment-frame"]')).toBeNull();
    const event = fireEvent.contextMenu(cell("E5"));
    expect(event).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(grid(), commentKey);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("puts a clay corner on an open thread's cell and a range's top-right cell, never a resolved one's", () => {
    renderGrid({ comments: commentsOf() });
    expect(corner("E5")?.getAttribute("aria-label")).toBe("Comment on E5");
    expect(corner("D2")).not.toBeNull();
    expect(corner("B2")).toBeNull();
    expect(corner("G7")).toBeNull();
    // Another sheet's thread is drawn on its own sheet only.
    expect(corner("A1")).toBeNull();
    expect(corner("E5")?.querySelector("span")?.className).toContain("border-t-[8px]");
  });

  it("opens a thread from its corner without selecting or editing the cell", () => {
    const comments = commentsOf();
    renderGrid({ comments });
    const before = selectedRefs();
    fireEvent.pointerDown(corner("E5")!, { button: 0 });
    fireEvent.click(corner("E5")!);
    fireEvent.doubleClick(corner("E5")!);
    expect(comments.onSelectComment).toHaveBeenCalledWith("c-cell");
    expect(selectedRefs()).toEqual(before);
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
  });

  it("shows the thread's first message while its corner is hovered", () => {
    renderGrid({ comments: commentsOf() });
    fireEvent.pointerEnter(corner("E5")!);
    const preview = screen.getByRole("tooltip");
    expect(within(preview).getByText("Ada Lovelace")).toBeTruthy();
    expect(within(preview).getByText("About c-cell")).toBeTruthy();
    expect(within(preview).getByText("2 replies")).toBeTruthy();
    fireEvent.pointerLeave(corner("E5")!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes the hovered corner's card when anything scrolls, since the card stays put", () => {
    renderGrid({ comments: commentsOf() });
    fireEvent.pointerEnter(corner("E5")!);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.scroll(grid());
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerEnter(corner("E5")!);
    fireEvent.wheel(grid());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("tints the selected range's cells and frames its edges in ink", () => {
    renderGrid({ comments: commentsOf({ activeCommentId: "c-range" }) });
    expect(frameOf("B2")?.dataset["edges"]).toBe("top left");
    expect(frameOf("C3")?.dataset["edges"]).toBe("");
    expect(frameOf("D4")?.dataset["edges"]).toBe("right bottom");
    expect(frameOf("D2")?.className).toContain("bg-clay/[0.08]");
    expect(frameOf("E5")).toBeNull();
    expect(frameOf("A1")).toBeNull();
    // The open thread's corner grows a pixel.
    expect(corner("D2")?.dataset["active"]).toBe("true");
    expect(corner("D2")?.querySelector("span")?.className).toContain("border-t-[9px]");
  });

  it("frames one cell on all four edges, a resolved thread's too", () => {
    renderGrid({ comments: commentsOf({ activeCommentId: "c-done" }) });
    expect(frameOf("G7")?.dataset["edges"]).toBe("top right bottom left");
    expect(corner("G7")).toBeNull();
  });

  it("comments on a right-clicked cell outside the selection", async () => {
    const comments = commentsOf();
    renderGrid({ comments });
    fireEvent.pointerDown(cell("B2"), { button: 0 });
    expect(fireEvent.contextMenu(cell("E5"), { clientX: 40, clientY: 50 })).toBe(false);
    expect(selectedRefs()).toEqual(["E5"]);
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: "Comment" });
    expect(item.getAttribute("aria-keyshortcuts")).toBeTruthy();
    fireEvent.click(item);
    await vi.waitFor(() =>
      expect(comments.onStartComment).toHaveBeenCalledWith({ sheetId: "s-model", start: "E5" }),
    );
  });

  it("comments on the whole selected range when right-clicked inside it", async () => {
    const comments = commentsOf();
    renderGrid({ comments });
    fireEvent.pointerDown(cell("B2"), { button: 0 });
    fireEvent.pointerEnter(cell("D4"));
    fireEvent.pointerUp(window);
    fireEvent.contextMenu(cell("C3"));
    expect(selectedRefs()).toHaveLength(9);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem"));
    await vi.waitFor(() =>
      expect(comments.onStartComment).toHaveBeenCalledWith({
        sheetId: "s-model",
        start: "B2",
        end: "D4",
      }),
    );
  });

  it("starts a comment on the selection with ⌥⌘M, and offers it to a toolbar", () => {
    const comments = commentsOf();
    const slots: Array<SheetsToolbarSlot> = [];
    renderGrid({
      comments,
      renderToolbar: (slot) => {
        slots.push(slot);
        return null;
      },
    });
    fireEvent.pointerDown(cell("C3"), { button: 0 });
    fireEvent.keyDown(grid(), commentKey);
    expect(comments.onStartComment).toHaveBeenCalledWith({ sheetId: "s-model", start: "C3" });
    const slot = slots.at(-1)!;
    expect(slot.comment?.enabled).toBe(true);
    act(() => slot.comment?.start());
    expect(comments.onStartComment).toHaveBeenCalledTimes(2);
    // The action stays the same as the selection moves, and starts on the latest one.
    fireEvent.pointerDown(cell("D4"), { button: 0 });
    expect(slots.at(-1)!.comment).toBe(slot.comment);
    act(() => slot.comment?.start());
    expect(comments.onStartComment).toHaveBeenLastCalledWith({ sheetId: "s-model", start: "D4" });
  });

  it("gives a toolbar no comment action without comments", () => {
    const slots: Array<SheetsToolbarSlot> = [];
    renderGrid({
      renderToolbar: (slot) => {
        slots.push(slot);
        return null;
      },
    });
    expect(slots.at(-1)?.comment).toBeNull();
  });

  it("moves to a thread's sheet and selects its cells when asked", () => {
    const { rerender } = renderGrid({ comments: commentsOf() });
    rerender({
      revealTarget: {
        sheetId: "s-hiring",
        startRow: 2,
        startCol: 2,
        endRow: 3,
        endCol: 3,
        request: 1,
      },
    });
    expect(grid("Hiring")).toBeTruthy();
    expect(selectedRefs()).toEqual(["B2", "C2", "B3", "C3"]);

    // The same request is followed once: the person moves on freely.
    fireEvent.pointerDown(cell("A1"), { button: 0 });
    rerender({ comments: commentsOf({ activeCommentId: "c-cell" }) });
    expect(selectedRefs()).toEqual(["A1"]);

    rerender({
      revealTarget: {
        sheetId: "s-model",
        startRow: 5,
        startCol: 5,
        endRow: 5,
        endCol: 5,
        request: 2,
      },
    });
    expect(grid("Model")).toBeTruthy();
    expect(selectedRefs()).toEqual(["E5"]);
  });

  it("scrolls to a thread's distant cells only once the grid has grown to them", () => {
    const { rerender } = renderGrid({ comments: commentsOf() });
    const scroller = grid("Model");
    // As a browser does, a scroll clamps to the content the grid draws now.
    clampScrollToContent(scroller);
    rerender({
      revealTarget: {
        sheetId: "s-model",
        startRow: 300,
        startCol: 40,
        endRow: 300,
        endCol: 40,
        request: 1,
      },
    });
    expect(selectedRefs()).toEqual(["AN300"]);
    expect(scroller.scrollTop).toBeGreaterThan(280 * 20);
    expect(scroller.scrollLeft).toBeGreaterThan(30 * 60);
  });

  it("clears a column filter that hides a thread's cells, then selects them", () => {
    const { rerender } = renderGrid({ comments: commentsOf() });
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter column values" }), {
      target: { value: "Line" },
    });
    expect(document.querySelector('td[data-cell-ref="E5"]')).toBeNull();

    rerender({
      revealTarget: {
        sheetId: "s-model",
        startRow: 5,
        startCol: 5,
        endRow: 5,
        endCol: 5,
        request: 1,
      },
    });
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Filter column values" }).value,
    ).toBe("");
    expect(selectedRefs()).toEqual(["E5"]);
  });

  it("keeps a column filter that leaves a thread's cells shown", () => {
    const { rerender } = renderGrid({ comments: commentsOf() });
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter column values" }), {
      target: { value: "Serv" },
    });
    rerender({
      revealTarget: {
        sheetId: "s-model",
        startRow: 5,
        startCol: 5,
        endRow: 5,
        endCol: 5,
        request: 1,
      },
    });
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Filter column values" }).value,
    ).toBe("Serv");
    expect(selectedRefs()).toEqual(["E5"]);
  });

  it("lets a commenter select, switch sheets and comment, and change nothing", async () => {
    const comments = commentsOf();
    const { session } = renderGrid({ comments, readOnly: true });
    fireEvent.pointerDown(cell("B2"), { button: 0 });
    fireEvent.pointerEnter(cell("C3"));
    fireEvent.pointerUp(window);
    expect(selectedRefs()).toEqual(["B2", "C2", "B3", "C3"]);

    fireEvent.keyDown(grid(), { key: "x" });
    fireEvent.keyDown(grid(), { key: "Delete" });
    fireEvent.keyDown(grid(), { key: "Backspace" });
    fireEvent.paste(grid(), { clipboardData: { getData: () => "1\t2" } });
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
    expect(screen.queryByRole("separator", { name: /Resize column/ })).toBeNull();

    fireEvent.keyDown(grid(), commentKey);
    expect(comments.onStartComment).toHaveBeenLastCalledWith({
      sheetId: "s-model",
      start: "B2",
      end: "C3",
    });
    fireEvent.contextMenu(cell("E5"));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem"));
    await vi.waitFor(() =>
      expect(comments.onStartComment).toHaveBeenLastCalledWith({ sheetId: "s-model", start: "E5" }),
    );

    fireEvent.click(screen.getByRole("tab", { name: /Hiring/ }));
    expect(grid("Hiring")).toBeTruthy();

    expect(session.enqueueSheetOps).not.toHaveBeenCalled();
    expect(session.handleClearSelection).not.toHaveBeenCalled();
    expect(session.pasteTsvText).not.toHaveBeenCalled();
  });
});
