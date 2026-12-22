// @vitest-environment jsdom
import type { WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import {
  type SheetCommentDraft,
  SheetCommentsPanel,
} from "../src/renderer/components/sheet-comments-panel.tsx";
import type { AnchoredCommentsMode } from "../src/renderer/lib/anchoredComments.ts";
import { sheetCommentsView } from "../src/renderer/lib/sheetComments.ts";
import { commentDraftsOf, keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import type { DocCommentsController } from "../src/renderer/lib/useDocComments.ts";

/**
 * A workbook's comments panel (boards B13, B14, D26): the sheet's open
 * threads with what each is on, the whole workbook's by sheet, the
 * resolved ones on demand, a thread's reply box and Resolve, and the box
 * for a new comment on a cell or range.
 */

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
});

const commentOf = (
  id: string,
  author: string,
  options: { resolved?: boolean; quote?: string; replies?: number } = {},
): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "wb-1",
  authorId: `u-${author}`,
  authorName: author,
  authorImage: null,
  quote: options.quote ?? "",
  body: `Note from ${author}`,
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

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: {
        E1: { input: "Q4" },
        A5: { input: "Services" },
        E5: { input: "1200", value: 1200, formatted: "$1,200" },
      },
    },
    { sheetId: "s-hiring", name: "Hiring", index: 1, cells: {} },
  ],
  charts: [],
};

const comments = [
  commentOf("c-cell", "Ada", { replies: 2 }),
  commentOf("c-range", "Grace"),
  commentOf("c-hiring", "Ada"),
  commentOf("c-gone", "Grace", { quote: "$480" }),
  commentOf("c-done", "Ada", { resolved: true }),
];
const anchors = new Map<string, WorkbookCommentAnchorPlace>([
  ["c-cell", { sheetId: "s-model", start: "E5", end: null }],
  ["c-range", { sheetId: "s-model", start: "B2", end: "D4" }],
  ["c-hiring", { sheetId: "s-hiring", start: "A1", end: null }],
  ["c-done", { sheetId: "s-model", start: "G7", end: null }],
]);

const controllerOf = (): DocCommentsController => ({
  comments,
  loading: false,
  error: null,
  createComment: vi.fn<DocCommentsController["createComment"]>(async () => null),
  replyToComment: vi.fn<DocCommentsController["replyToComment"]>(async () => null),
  setResolved: vi.fn<DocCommentsController["setResolved"]>(async () => null),
  drafts: commentDraftsOf({ accountId: "u-ada", workspaceId: "w", docId: "d" }),
});

const you = { userId: "u-ada", name: "Ada" };

function Harness({
  controller,
  draft = null,
  onDraftDone,
  onClose,
}: {
  controller: DocCommentsController;
  draft?: SheetCommentDraft | null;
  onDraftDone?: (key: number, sent: boolean) => void;
  onClose?: () => void;
}) {
  const [mode, setMode] = useState<AnchoredCommentsMode>("scope");
  const [active, setActive] = useState<string | null>(null);
  return (
    <SheetCommentsPanel
      workbook={workbook}
      view={sheetCommentsView(controller.comments, anchors, ["s-model", "s-hiring"], "s-model")}
      mode={mode}
      onModeChange={setMode}
      comments={controller}
      people={[]}
      activeCommentId={active}
      onSelectComment={setActive}
      you={you}
      draft={draft}
      onDraftDone={onDraftDone}
      onClose={onClose}
    />
  );
}

const cardOf = (author: string, index = 0) =>
  screen.getAllByRole("article", { name: `Comment by ${author}` })[index]!;

describe("a workbook's comments panel", () => {
  it("lists the sheet's open threads by cell, then the whole workbook's by sheet", async () => {
    const user = userEvent.setup();
    render(<Harness controller={controllerOf()} />);
    const panel = screen.getByRole("complementary", { name: "Comments" });
    expect(within(panel).getByRole("heading", { name: "Comments 4" })).toBeTruthy();
    expect(screen.getByText("This sheet · 2 open")).toBeTruthy();
    // B2:D4 starts above E5, so it reads first.
    expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual([
      "Comment by Grace",
      "Comment by Ada",
    ]);
    expect(within(cardOf("Grace")).getByText("B2:D4")).toBeTruthy();
    const cell = cardOf("Ada");
    expect(within(cell).getByText("E5 · Services, Q4")).toBeTruthy();
    expect(within(cell).getByText("2 replies")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 resolved on this sheet" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "All sheets" }));
    expect(screen.getByText("All sheets · 4 open")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Model" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Hiring" })).getByText("A1")).toBeTruthy();
    const gone = screen.getByRole("region", { name: "Not on a sheet" });
    expect(within(gone).getByText("$480")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 resolved in this workbook" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "This sheet" }));
    expect(screen.getByText("This sheet · 2 open")).toBeTruthy();
  });

  it("opens a thread with its replies, a reply box and its own Resolve button", async () => {
    const user = userEvent.setup();
    const controller = controllerOf();
    render(<Harness controller={controller} />);
    const cell = cardOf("Ada");
    await user.click(within(cell).getByRole("button", { expanded: false }));
    expect(within(cell).getByText("Reply 2")).toBeTruthy();
    await user.type(within(cell).getByRole("combobox", { name: "Reply" }), "Agreed{Enter}");
    expect(controller.replyToComment).toHaveBeenCalledWith("c-cell", {
      body: "Agreed",
      mentionedUserIds: [],
    });
    await user.click(within(cell).getByRole("button", { name: "Resolve" }));
    expect(controller.setResolved).toHaveBeenCalledWith("c-cell", true);
  });

  it("writes a new comment on a cell with its quote and cell anchor", async () => {
    const user = userEvent.setup();
    const controller = controllerOf();
    const onDraftDone = vi.fn<(key: number, sent: boolean) => void>();
    render(
      <Harness
        controller={controller}
        draft={{ key: 3, target: { sheetId: "s-model", start: "E5" } }}
        onDraftDone={onDraftDone}
      />,
    );
    const box = screen.getByRole("region", { name: "New comment" });
    expect(within(box).getByText("E5 · Services, Q4")).toBeTruthy();
    const field = within(box).getByRole("combobox", { name: "Comment" });
    expect(document.activeElement).toBe(field);
    await user.type(field, "Check this");
    await user.click(within(box).getByRole("button", { name: "Comment" }));
    expect(controller.createComment).toHaveBeenCalledWith(
      {
        body: "Check this",
        quote: "$1,200",
        anchor: { kind: "cell", sheetId: "s-model", start: "E5" },
        mentionedUserIds: [],
      },
      undefined,
    );
    expect(onDraftDone).toHaveBeenCalledWith(3, true);
  });

  it("writes one on a range, and drops a draft on Cancel", async () => {
    const user = userEvent.setup();
    const controller = controllerOf();
    const onDraftDone = vi.fn<(key: number, sent: boolean) => void>();
    const { rerender } = render(
      <Harness
        controller={controller}
        draft={{ key: 1, target: { sheetId: "s-model", start: "B2", end: "D4" } }}
        onDraftDone={onDraftDone}
      />,
    );
    const box = screen.getByRole("region", { name: "New comment" });
    expect(within(box).getByText("B2:D4")).toBeTruthy();
    await user.type(within(box).getByRole("combobox", { name: "Comment" }), "Totals");
    await user.click(within(box).getByRole("button", { name: "Comment" }));
    expect(controller.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: "B2:D4",
        anchor: { kind: "cell", sheetId: "s-model", start: "B2", end: "D4" },
      }),
      undefined,
    );

    rerender(
      <Harness
        controller={controller}
        draft={{ key: 2, target: { sheetId: "s-model", start: "A1" } }}
        onDraftDone={onDraftDone}
      />,
    );
    await user.click(
      within(screen.getByRole("region", { name: "New comment" })).getByRole("button", {
        name: "Cancel",
      }),
    );
    expect(onDraftDone).toHaveBeenLastCalledWith(2, false);
  });

  it("closes with ✕ when the page offers it, and says so calmly when nothing is open", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<() => void>();
    render(<Harness controller={{ ...controllerOf(), comments: [] }} onClose={onClose} />);
    expect(screen.getByText("No open comments on this sheet.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Comments" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Close comments" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
