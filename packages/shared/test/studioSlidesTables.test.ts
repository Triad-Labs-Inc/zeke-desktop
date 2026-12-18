import { describe, expect, it } from "vitest";
import {
  defaultStudioSlideTheme,
  studioMaxSlideCellLength,
  studioMaxTableCols,
  studioMaxTableRows,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTableElement,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import {
  applyStudioSlidesCommand,
  type StudioSlidesCommand,
  type StudioSlidesCommandResult,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";
import {
  newStudioSlideTable,
  nextSlideTableCell,
  studioSlideTableCellAt,
  studioSlideTableCellChange,
  studioSlideTableLayout,
  studioSlideTableRowShown,
  studioSlideTableTextAnchor,
} from "../src/studioSlidesTables.ts";

const table = (rows: ReadonlyArray<ReadonlyArray<string>>, extra: object = {}) =>
  ({
    id: "t1",
    kind: "table",
    x: 100,
    y: 100,
    width: 600,
    height: 200,
    rows,
    ...extra,
  }) satisfies StudioSlideTableElement;

const deckWith = (el: StudioSlideTableElement): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "s1", elements: [el] }],
});

const target = { slideId: "s1", elementId: "t1" } as const;

const replaceCell = (row: number, column: number, text: string): StudioSlidesCommand => ({
  type: "edit_table_cell",
  from: 0,
  to: Number.MAX_SAFE_INTEGER,
  ...target,
  row,
  column,
  text,
});

const tableOf = (result: StudioSlidesCommandResult): StudioSlideTableElement => {
  if (!result.ok) {
    throw new Error(result.message);
  }
  const el = result.deck.slides[0]!.elements[0]!;
  if (el.kind !== "table") {
    throw new Error("not a table");
  }
  return el;
};

const run = (el: StudioSlideTableElement, command: StudioSlidesCommand) =>
  applyStudioSlidesCommand(deckWith(el), command, studioSlidesDeckOnly);

const grid = (rows: number, columns: number) =>
  Array.from({ length: rows }, (_row, r) =>
    Array.from({ length: columns }, (_cell, c) => `${r}.${c}`),
  );

describe("table cells", () => {
  it("replaces one cell's text and the table grows to fit a longer one", () => {
    const before = table(grid(2, 2), { height: 10 });
    const after = tableOf(run(before, replaceCell(1, 0, "Business")));
    expect(after.rows).toEqual([
      ["0.0", "0.1"],
      ["Business", "1.1"],
    ]);
    expect(after.height).toBeCloseTo(studioSlideTableLayout(after).contentHeight, 1);
    const wrapped = tableOf(run(after, replaceCell(1, 1, "a\nb\nc")));
    expect(wrapped.height).toBeGreaterThan(after.height);
  });

  it("drops characters a deck cannot hold and keeps line breaks", () => {
    const after = tableOf(run(table(grid(1, 1)), replaceCell(0, 0, "a\u0000b\r\nc")));
    expect(after.rows[0]![0]).toBe("ab\nc");
  });

  it("cuts a cell's text at the limit without splitting a character in two", () => {
    const text = `${"a".repeat(studioMaxSlideCellLength - 1)}😀b`;
    const result = run(table(grid(1, 1)), replaceCell(0, 0, text));
    const after = tableOf(result);
    expect(after.rows[0]![0]).toBe("a".repeat(studioMaxSlideCellLength - 1));
    expect(validateStudioSlidesDeck(deckWith(after)).ok).toBe(true);
  });

  it("edits only the range typing changed, keeping the rest of the cell's text", () => {
    const typed = studioSlideTableCellChange("Revenue", "Revenue 2026");
    expect(typed).toEqual({ from: 7, to: 7, text: " 2026" });
    expect(studioSlideTableCellChange("Revenue", "Revnue")).toEqual({ from: 3, to: 4, text: "" });
    // The cell gained a unit since the change was measured; both are kept.
    const prefixed = studioSlideTableCellChange("Revenue", "Q4 Revenue");
    const replayed = tableOf(
      run(table([["Revenue (USD)"]]), {
        type: "edit_table_cell",
        ...target,
        row: 0,
        column: 0,
        ...prefixed,
      }),
    );
    expect(replayed.rows[0]![0]).toBe("Q4 Revenue (USD)");
    // A range past the cell's end is held to it.
    const held = tableOf(
      run(table([["ab"]]), {
        type: "edit_table_cell",
        ...target,
        row: 0,
        column: 0,
        from: 9,
        to: 12,
        text: "c",
      }),
    );
    expect(held.rows[0]![0]).toBe("abc");
  });

  it("never splits a two-unit character when finding or applying a change", () => {
    expect(studioSlideTableCellChange("a😀", "a😃")).toEqual({ from: 1, to: 3, text: "😃" });
    const edited = tableOf(
      run(table([["😀"]]), {
        type: "edit_table_cell",
        ...target,
        row: 0,
        column: 0,
        from: 1,
        to: 1,
        text: "x",
      }),
    );
    expect(edited.rows[0]![0]).toBe("x😀");
  });

  it("refuses a cell that is not there", () => {
    const result = run(table(grid(2, 2)), replaceCell(2, 0, "x"));
    expect(result).toEqual({ ok: false, message: "That cell no longer exists." });
  });
});

describe("table rows and columns", () => {
  it("adds and removes rows and columns where asked", () => {
    const start = table(grid(2, 2), { columnWidths: [2, 1] });
    const withRow = tableOf(run(start, { type: "insert_table_row", ...target, at: 1 }));
    expect(withRow.rows).toEqual([
      ["0.0", "0.1"],
      ["", ""],
      ["1.0", "1.1"],
    ]);
    const withColumn = tableOf(run(withRow, { type: "insert_table_column", ...target, at: 0 }));
    expect(withColumn.rows[0]).toEqual(["", "0.0", "0.1"]);
    // The new column is as wide as the one it was added beside.
    expect(withColumn.columnWidths).toEqual([2, 2, 1]);
    const noRow = tableOf(run(withColumn, { type: "remove_table_row", ...target, row: 1 }));
    const noColumn = tableOf(run(noRow, { type: "remove_table_column", ...target, column: 0 }));
    expect(noColumn.rows).toEqual(start.rows);
    expect(noColumn.columnWidths).toEqual([2, 1]);
  });

  it("stops at the format's limits", () => {
    const full = table(grid(studioMaxTableRows, studioMaxTableCols));
    expect(run(full, { type: "insert_table_row", ...target, at: 0 })).toEqual({
      ok: false,
      message: `A table holds at most ${studioMaxTableRows} rows.`,
    });
    expect(run(full, { type: "insert_table_column", ...target, at: 0 })).toEqual({
      ok: false,
      message: `A table holds at most ${studioMaxTableCols} columns.`,
    });
    const almost = table(grid(studioMaxTableRows - 1, studioMaxTableCols - 1));
    const rows = tableOf(run(almost, { type: "insert_table_row", ...target, at: 99 }));
    expect(rows.rows).toHaveLength(studioMaxTableRows);
    const columns = tableOf(run(almost, { type: "insert_table_column", ...target, at: 99 }));
    expect(columns.rows[0]).toHaveLength(studioMaxTableCols);

    const single = table([["only"]]);
    expect(run(single, { type: "remove_table_row", ...target, row: 0 })).toEqual({
      ok: false,
      message: "A table keeps at least one row.",
    });
    expect(run(single, { type: "remove_table_column", ...target, column: 0 })).toEqual({
      ok: false,
      message: "A table keeps at least one column.",
    });
  });

  it("keeps cell fills on their cells as rows and columns move", () => {
    const filled = tableOf(
      run(table(grid(2, 2)), {
        type: "fill_table_cells",
        ...target,
        cells: [{ row: 1, column: 1 }],
        fill: "#F6E6DF",
      }),
    );
    expect(filled.cellFills).toEqual([
      [null, null],
      [null, "#F6E6DF"],
    ]);
    const moved = tableOf(run(filled, { type: "insert_table_row", ...target, at: 0 }));
    const shifted = tableOf(run(moved, { type: "insert_table_column", ...target, at: 0 }));
    expect(shifted.cellFills?.[2]?.[2]).toBe("#F6E6DF");
    const cleared = tableOf(
      run(shifted, {
        type: "fill_table_cells",
        ...target,
        cells: [{ row: 2, column: 2 }],
        fill: null,
      }),
    );
    expect(cleared.cellFills).toBeUndefined();
    expect(
      run(table(grid(1, 1)), {
        type: "fill_table_cells",
        ...target,
        cells: [{ row: 0, column: 0 }],
        fill: "red",
      }).ok,
    ).toBe(false);
  });
});

describe("column alignment", () => {
  it("lines up one column and keeps it on that column as columns are added and removed", () => {
    const aligned = tableOf(
      run(table(grid(2, 3)), { type: "align_table_column", ...target, column: 1, align: "right" }),
    );
    expect(aligned.columnAligns).toEqual(["left", "right", "left"]);
    const added = tableOf(run(aligned, { type: "insert_table_column", ...target, at: 0 }));
    expect(added.columnAligns).toEqual(["left", "left", "right", "left"]);
    const removed = tableOf(run(added, { type: "remove_table_column", ...target, column: 0 }));
    expect(removed.columnAligns).toEqual(["left", "right", "left"]);
    const gone = tableOf(run(removed, { type: "remove_table_column", ...target, column: 1 }));
    // Every column left again: the table says nothing, as an old deck does.
    expect(gone.columnAligns).toBeUndefined();
    expect(
      run(table(grid(2, 2)), { type: "align_table_column", ...target, column: 2, align: "center" }),
    ).toEqual({ ok: false, message: "That column no longer exists." });
  });

  it("anchors a cell's text at its column's left, centre or right", () => {
    const column = { x: 100, width: 200 };
    expect(studioSlideTableTextAnchor("left", column, 10)).toEqual({ x: 110, anchor: "start" });
    expect(studioSlideTableTextAnchor("center", column, 10)).toEqual({ x: 200, anchor: "middle" });
    expect(studioSlideTableTextAnchor("right", column, 10)).toEqual({ x: 290, anchor: "end" });
  });

  it("refuses alignments the format does not know or that miss a column", () => {
    const deck = deckWith(table(grid(2, 2)));
    const withAligns = (columnAligns: unknown) =>
      validateStudioSlidesDeck({
        ...deck,
        slides: [{ id: "s1", elements: [{ ...table(grid(2, 2)), columnAligns }] }],
      });
    expect(withAligns(["left", "right"]).ok).toBe(true);
    expect(withAligns(["left"]).ok).toBe(false);
    expect(withAligns(["left", "justify"]).ok).toBe(false);
  });
});

describe("table format", () => {
  it("toggles the header row and the borders through the object's own changes", () => {
    const noHeader = tableOf(
      run(table(grid(2, 2)), {
        type: "update_element",
        ...target,
        kind: "table",
        changes: { headerRow: false, borders: "rows" },
      }),
    );
    expect(noHeader.headerRow).toBe(false);
    expect(noHeader.borders).toBe("rows");
  });

  it("refuses borders and cell fills the format does not know", () => {
    const deck = deckWith(table(grid(2, 2)));
    const withFills = (cellFills: unknown, borders: unknown = "all") =>
      validateStudioSlidesDeck({
        ...deck,
        slides: [{ id: "s1", elements: [{ ...table(grid(2, 2)), cellFills, borders }] }],
      });
    expect(
      withFills([
        [null, "#FFFFFF"],
        [null, null],
      ]).ok,
    ).toBe(true);
    expect(withFills([[null, "#FFFFFF"]]).ok).toBe(false);
    expect(
      withFills([
        [null, "white"],
        [null, null],
      ]).ok,
    ).toBe(false);
    expect(withFills(undefined, "dotted").ok).toBe(false);
  });
});

describe("moving between cells", () => {
  it("moves along the row and on to the next, and stops before the first and after the last", () => {
    const t = table(grid(2, 2));
    expect(nextSlideTableCell(t, { row: 0, column: 0 }, false)).toEqual({ row: 0, column: 1 });
    expect(nextSlideTableCell(t, { row: 0, column: 1 }, false)).toEqual({ row: 1, column: 0 });
    expect(nextSlideTableCell(t, { row: 1, column: 0 }, true)).toEqual({ row: 0, column: 1 });
    expect(nextSlideTableCell(t, { row: 0, column: 0 }, true)).toBeNull();
    expect(nextSlideTableCell(t, { row: 1, column: 1 }, false)).toBeNull();
  });
});

describe("table layout", () => {
  it("finds the cell under a point, on a turned table too", () => {
    const t = newStudioSlideTable("t1", 3, 2);
    const layout = studioSlideTableLayout(t);
    const middleOf = (row: number, column: number) => ({
      x: layout.columns[column]!.x + layout.columns[column]!.width / 2,
      y: layout.rows[row]!.y + layout.rows[row]!.height / 2,
    });
    expect(studioSlideTableCellAt(t, middleOf(2, 1))).toEqual({ row: 2, column: 1 });
    expect(studioSlideTableCellAt(t, { x: 0, y: 0 })).toBeNull();
    // Turned half a turn, the last cell sits where the first one was.
    const turned = { ...t, rotation: 180 };
    expect(studioSlideTableCellAt(turned, middleOf(0, 0))).toEqual({ row: 2, column: 1 });
  });

  it("shows a row partly inside a shortened box, and not one starting at its bottom edge", () => {
    const full = newStudioSlideTable("t1", 3, 2);
    const rows = studioSlideTableLayout(full).rows;
    const t = { ...full, height: rows[2]!.y - full.y };
    expect(studioSlideTableRowShown(t, rows[1]!)).toBe(true);
    expect(studioSlideTableRowShown(t, rows[2]!)).toBe(false);
    expect(studioSlideTableRowShown({ ...t, height: t.height + 1 }, rows[2]!)).toBe(true);
    const bottomEdge = { x: t.x + 1, y: rows[2]!.y };
    expect(studioSlideTableCellAt(t, bottomEdge)).toBeNull();
  });

  it("makes a new table that fits the slide and the format", () => {
    const t = newStudioSlideTable("t1", 99, 99);
    expect(t.rows).toHaveLength(studioMaxTableRows);
    expect(t.rows[0]).toHaveLength(studioMaxTableCols);
    expect(validateStudioSlidesDeck(deckWith(newStudioSlideTable("t1", 4, 3))).ok).toBe(true);
  });
});
