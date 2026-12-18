import { describe, expect, it } from "vitest";
import {
  defaultStudioSlideTheme,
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
} from "../src/studioSlidesCommands.ts";
import {
  newStudioSlideTable,
  studioSlideTableCellAt,
  studioSlideTableLayout,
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
  applyStudioSlidesCommand(deckWith(el), command);

const grid = (rows: number, columns: number) =>
  Array.from({ length: rows }, (_row, r) =>
    Array.from({ length: columns }, (_cell, c) => `${r}.${c}`),
  );

describe("table cells", () => {
  it("sets one cell's text and the table grows to fit a longer one", () => {
    const before = table(grid(2, 2), { height: 10 });
    const after = tableOf(
      run(before, { type: "set_table_cell", ...target, row: 1, column: 0, text: "Business" }),
    );
    expect(after.rows).toEqual([
      ["0.0", "0.1"],
      ["Business", "1.1"],
    ]);
    expect(after.height).toBeCloseTo(studioSlideTableLayout(after).contentHeight, 1);
    const wrapped = tableOf(
      run(after, { type: "set_table_cell", ...target, row: 1, column: 1, text: "a\nb\nc" }),
    );
    expect(wrapped.height).toBeGreaterThan(after.height);
  });

  it("drops characters a deck cannot hold and keeps line breaks", () => {
    const after = tableOf(
      run(table(grid(1, 1)), {
        type: "set_table_cell",
        ...target,
        row: 0,
        column: 0,
        text: "a\u0000b\r\nc",
      }),
    );
    expect(after.rows[0]![0]).toBe("ab\nc");
  });

  it("refuses a cell that is not there", () => {
    const result = run(table(grid(2, 2)), {
      type: "set_table_cell",
      ...target,
      row: 2,
      column: 0,
      text: "x",
    });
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

  it("makes a new table that fits the slide and the format", () => {
    const t = newStudioSlideTable("t1", 99, 99);
    expect(t.rows).toHaveLength(studioMaxTableRows);
    expect(t.rows[0]).toHaveLength(studioMaxTableCols);
    expect(validateStudioSlidesDeck(deckWith(newStudioSlideTable("t1", 4, 3))).ok).toBe(true);
  });
});
