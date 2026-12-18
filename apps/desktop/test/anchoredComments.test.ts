import { describe, expect, it } from "vitest";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import {
  type AnchoredCommentRules,
  anchoredCommentsView,
} from "../src/renderer/lib/anchoredComments.ts";

/**
 * Comments that stand on a document's parts, kind-neutral
 * (`anchoredComments.ts`): a workbook's cells here, as a deck's slides in
 * `deckComments.test.ts`. Numbered per part in reading order, listed by
 * part in the document's order, and never dropped once their anchor is
 * gone.
 */

const commentOf = (id: string, resolved = false): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "doc-1",
  authorId: "u-ada",
  authorName: "Ada Lovelace",
  authorImage: null,
  quote: "",
  body: `About ${id}`,
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: resolved ? "2026-12-01T10:00:00.000Z" : null,
  resolvedByUserId: resolved ? "u-ada" : null,
  resolvedByName: resolved ? "Ada Lovelace" : null,
  createdAt: "2026-12-01T09:00:00.000Z",
  replies: [],
});

interface Cell {
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
}

/** A workbook's cells: by sheet, then row, then column. */
const cellRules: AnchoredCommentRules<Cell> = {
  scopeOf: (cell) => cell.sheet,
  scopeOrder: ["s1", "s2"],
  compareAnchors: (a, b) => a.row - b.row || a.col - b.col,
};

const idsOf = (threads: ReadonlyArray<{ readonly comment: DocCommentEncoded }>) =>
  threads.map((thread) => thread.comment.id);

describe("comments on a document's parts", () => {
  it("numbers each part on its own, whatever kind of document places it", () => {
    const cells = new Map<string, Cell>([
      ["c-1", { sheet: "s2", row: 1, col: 0 }],
      ["c-2", { sheet: "s1", row: 4, col: 2 }],
      ["c-3", { sheet: "s1", row: 4, col: 1 }],
      ["c-4", { sheet: "s2", row: 0, col: 3 }],
    ]);
    const view = anchoredCommentsView(
      ["c-1", "c-2", "c-3", "c-4"].map((id) => commentOf(id)),
      cells,
      cellRules,
      "s2",
    );
    expect(view.currentOpen.map((t) => [t.comment.id, t.pinNumber])).toEqual([
      ["c-4", 1],
      ["c-1", 2],
    ]);
    expect(view.allOpen.flatMap((group) => group.threads.map((t) => t.pinNumber))).toEqual([
      1, 2, 1, 2,
    ]);
  });

  it("lists those without an anchor after every part, in their own order, and unlisted parts by id", () => {
    const cells = new Map<string, Cell>([
      ["c-z", { sheet: "s-zeta", row: 0, col: 0 }],
      ["c-2", { sheet: "s2", row: 0, col: 0 }],
      ["c-a", { sheet: "s-alpha", row: 0, col: 0 }],
      ["c-1", { sheet: "s1", row: 0, col: 0 }],
    ]);
    const view = anchoredCommentsView(
      ["gone-1", "c-z", "c-2", "gone-2", "c-a", "c-1", "done"].map((id) =>
        commentOf(id, id === "done"),
      ),
      cells,
      cellRules,
      null,
    );
    expect(view.allOpen.map((group) => [group.scopeId, idsOf(group.threads)])).toEqual([
      ["s1", ["c-1"]],
      ["s2", ["c-2"]],
      ["s-alpha", ["c-a"]],
      ["s-zeta", ["c-z"]],
      [null, ["gone-1", "gone-2"]],
    ]);
    expect(view.allOpen.at(-1)?.threads.map((t) => t.pinNumber)).toEqual([null, null]);
    expect(view.counts).toEqual({ open: 6, openInScope: 0, resolved: 1, resolvedInScope: 0 });
    expect(view.allResolved).toEqual([
      { scopeId: null, threads: [expect.objectContaining({ anchor: null })] },
    ]);
  });
});
