import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applySpaceWorkbookOps,
  maxCellsWritten,
  readSpaceWorkbook,
  readSpaceWorkbookEditors,
  shownSpaceWorkbookChanges,
  spaceWorkbookPage,
  type SpaceWorkbookRead,
  takeBackSpaceWorkbookRun,
  wholeSheetMark,
  workbookPart,
  workbookPartMark,
} from "../src/spaceWorkbookAgents.ts";
import { applyWorkbookPatchOpsToYDoc, workbookToYjsUpdate } from "../src/workbookYjs.ts";
import { isDeletedSheet } from "../src/workbookYjsLayout.ts";
import { forgotten, spaceDoc } from "./spaceAgentHarness.ts";

const usual = (): StudioSheetsWorkbook => ({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "budget",
      name: "Budget",
      index: 0,
      frozenRows: 1,
      columnWidths: { "1": 180 },
      cells: {
        A1: { input: "Item", style: { bold: true } },
        A2: { input: "Rent" },
        B2: { input: "1200", numberFormat: "0.00" },
        B3: { input: "=Costs!A1*2" },
      },
    },
    {
      sheetId: "costs",
      name: "Costs",
      index: 1,
      cells: { A1: { input: "10" }, A2: { input: "20" } },
    },
    { sheetId: "notes", name: "Notes", index: 2, cells: {} },
  ],
  namedRanges: [{ name: "Total", formula: "=Costs!$A$1:$A$2" }],
  charts: [
    {
      id: "chart-1",
      sheetId: "costs",
      kind: "bar",
      categoriesRange: "A1:A2",
      seriesRanges: [{ id: "s", name: "S", range: "A1:A2" }],
    },
  ],
});

/** The marks an agent has once it read every page of a sheet. */
const allOf = (read: SpaceWorkbookRead, sheet: string) => {
  const { pageCount } = spaceWorkbookPage(read, { sheet });
  const seen = new Map(
    Array.from({ length: pageCount }, (_, at) =>
      spaceWorkbookPage(read, { sheet, page: at + 1 }),
    ).flatMap(({ marks }) => [...marks]),
  );
  const whole = wholeSheetMark(read.entries, sheet, seen);
  return whole === null ? seen : seen.set(workbookPart.wholeSheet(sheet), whole);
};

const bookDoc = (title = "Plan") => {
  const doc = spaceDoc(
    {
      apply: (state, sheetOps, next, seen) =>
        applySpaceWorkbookOps(state, { sheetOps, title: next }, seen),
      marks: (update) => {
        const read = readSpaceWorkbook(update);
        // Each part's mark at once: page by page, a large workbook takes longer than its edits.
        const markOf = (part: string) => [part, workbookPartMark(read.entries, part)!] as const;
        return new Map(
          read.workbook.sheets.flatMap(({ sheetId, cells }) => [
            ...spaceWorkbookPage(read, { sheet: sheetId }).marks,
            ...Object.keys(cells).map((at) => markOf(workbookPart.cell(sheetId, at))),
            markOf(workbookPart.wholeSheet(sheetId)),
          ]),
        );
      },
      takeBack: takeBackSpaceWorkbookRun,
    },
    workbookToYjsUpdate(usual()),
    title,
  );
  const read = () => readSpaceWorkbook(doc.now().update).workbook;
  return {
    ...doc,
    read,
    edit: (...ops: Parameters<typeof applyWorkbookPatchOpsToYDoc>[1]) =>
      doc.jonah((mine) => {
        const answer = applyWorkbookPatchOpsToYDoc(mine, ops);
        if (!answer.ok) throw new Error(answer.message);
      }),
    cell: (sheetId: string, address: string) =>
      read().sheets.find((sheet) => sheet.sheetId === sheetId)?.cells[address],
    names: () => read().sheets.map(({ name }) => name),
  };
};

const type = (sheetId: string, cell: string, input: string) =>
  ({ op: "set_cell", sheetId, cell, input }) as const;
const total = (formula: string) => ({ op: "set_named_range", name: "Total", formula }) as const;
const chart = (id: string, name = "S") => ({
  id,
  sheetId: "costs",
  kind: "bar" as const,
  categoriesRange: "A1:A2",
  seriesRanges: [{ id: "s", name, range: "A1:A2" }],
});
const clients = (editors: ReadonlyArray<ReadonlySet<number> | null>) =>
  editors.map((each) => [...(each ?? [])]);

const cellMark = (sheetId: string, cell: string, before: unknown) => ({
  sheetId,
  cell,
  chartId: null,
  kind: "changed",
  before,
});

const freeze = (frozenRows: number) =>
  ({ op: "set_freeze", sheetId: "costs", frozenRows }) as const;
const width = (column: string, size: number | null) =>
  ({ op: "set_column_width", sheetId: "costs", column, width: size }) as const;
const height = (row: number, size: number) =>
  ({ op: "set_row_height", sheetId: "costs", row, height: size }) as const;
const inOrder = (...sheetIds: ReadonlyArray<string>) =>
  ({ op: "reorder_sheets", sheetIds }) as const;

const scoped = (formula: string) =>
  ({ op: "set_named_range", name: "Own", scopeSheetId: "costs", formula }) as const;

describe("an agent's operations on a Space's workbook", () => {
  it("merge with what others do at once, and give new sheets and charts random ids", () => {
    const book = bookDoc();
    const jonah = book.open();
    applyWorkbookPatchOpsToYDoc(jonah, [type("budget", "A2", "Rent, by Jonah")]);
    const { ids, written } = book.run().agent([
      type("budget", "B2", "1300"),
      { op: "add_sheet", sheetId: "new", name: "Plan", cells: { A1: { input: "=Costs!A1" } } },
      { op: "set_cells", sheetId: "new", cells: { B1: { input: "hi" } } },
      {
        op: "upsert_sheet_chart",
        chart: {
          id: "c",
          sheetId: "new",
          kind: "line",
          categoriesRange: "A1:A2",
          seriesRanges: [{ id: "s", name: "S", range: "B1:B2" }],
        },
      },
    ]);
    book.sync(jonah);
    expect(ids["new"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids["c"]).toMatch(/^chart-[0-9a-f-]{36}$/);
    expect(book.cell("budget", "A2")?.input).toBe("Rent, by Jonah");
    expect(book.cell("budget", "B2")).toEqual({ input: "1300", numberFormat: "0.00" });
    expect(book.cell(ids["new"]!, "A1")?.input).toBe("=Costs!A1");
    expect(book.read().charts.map(({ sheetId }) => sheetId)).toEqual(["costs", ids["new"]]);
    expect(written.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["cell#budget!B2", `cell#${ids["new"]}!B1`, `chart#${ids["c"]}`]),
    );
  });

  it("are refused where someone changed the same since, without a word of what it says now", () => {
    const book = bookDoc();
    const read = readSpaceWorkbook(book.now().update);
    const seen = { title: "Plan", parts: spaceWorkbookPage(read).marks };
    const jonah = book.edit(type("budget", "B2", "SECRET"), type("notes", "A1", "SECRET"), {
      op: "rename_sheet",
      sheetId: "costs",
      name: "SECRET",
    });
    book.state.title = "SECRET plan";
    const answer = applySpaceWorkbookOps(
      book.now(),
      {
        sheetOps: [
          type("budget", "A2", "fine"),
          type("budget", "B2", "1"),
          type("notes", "A1", "x"),
          { op: "rename_sheet", sheetId: "costs", name: "Mine" },
          { op: "delete_sheet", sheetId: "budget" },
        ],
        title: "Mine",
      },
      seen,
    );
    if (answer.ok) throw new Error("applied");
    expect(answer.problems.map(({ index }) => index)).toEqual([null, 1, 2, 3, 4]);
    expect(answer.problems.every(({ code }) => code === "version_conflict")).toBe(true);
    expect(answer.problems[1]?.changedIds).toEqual(["cell#budget!B2"]);
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    const since = Y.decodeStateVector(read.stateVector);
    const parts = ["cell#budget!B2", "all#budget", "sheet#costs", "cell#budget!A2"];
    expect(clients(readSpaceWorkbookEditors(book.now().update, parts, since))).toEqual([
      [jonah],
      [jonah],
      [jonah],
      [],
    ]);
  });

  it("never add a chart anew that someone deleted since the agent read it", () => {
    const book = bookDoc();
    const seen = {
      title: "Plan",
      parts: spaceWorkbookPage(readSpaceWorkbook(book.now().update)).marks,
    };
    const upsert = (id: string) =>
      applySpaceWorkbookOps(
        book.now(),
        { sheetOps: [{ op: "upsert_sheet_chart", chart: chart(id, "Mine") }] },
        seen,
      );
    book.edit({ op: "remove_sheet_chart", chartId: "chart-1" });
    expect(upsert("chart-1")).toMatchObject({
      ok: false,
      problems: [{ index: 0, code: "version_conflict", changedIds: ["chart#chart-1"] }],
    });
    // One it made up is new.
    expect(upsert("mine").ok).toBe(true);
  });

  it("are refused by Studio's rules without naming cells nobody asked about", () => {
    const book = bookDoc();
    const long = `=${"Costs!A1+".repeat(900)}1`;
    book.edit(type("budget", "Z9", long));
    const answer = book.ask([{ op: "rename_sheet", sheetId: "costs", name: "A much longer name" }]);
    expect(answer).toMatchObject({ ok: false, problems: [{ code: "limit_exceeded" }] });
    expect(JSON.stringify(answer)).not.toMatch(/Z9|Budget/);
    expect(book.ask([{ op: "insert_rows", sheetId: "budget" }])).toMatchObject({
      ok: false,
      problems: [{ index: 0, op: "insert_rows", code: "invalid_payload" }],
    });
    expect(book.ask([type("nope", "A1", "x")])).toMatchObject({
      ok: false,
      problems: [{ index: 0, op: "set_cell", code: "not_found" }],
    });
  });

  const layouts = [
    { part: "freeze#costs", mine: freeze(2), next: freeze(3), jonahs: freeze(1) },
    { part: "widths#costs", mine: width("A", 90), next: width("A", 80), jonahs: width("A", 200) },
    { part: "heights#costs", mine: height(1, 30), next: height(2, 40), jonahs: height(1, 50) },
    {
      part: "order#",
      mine: inOrder("notes", "budget", "costs"),
      next: inOrder("costs", "notes", "budget"),
      jonahs: inOrder("budget", "notes", "costs"),
    },
  ];

  it.each(layouts)("never write over $part as someone else set it since", (each) => {
    const { part, mine, next, jonahs } = each;
    const book = bookDoc();
    const read = readSpaceWorkbook(book.now().update);
    const seen = new Map(spaceWorkbookPage(read, { sheet: "costs", range: "A1:A1" }).marks);
    const ask = (op: unknown, parts: ReadonlyMap<string, string> = seen) =>
      applySpaceWorkbookOps(book.now(), { sheetOps: [op] }, { title: "Plan", parts });
    // As it was read, and on from there.
    const first = ask(mine);
    if (!first.ok) throw new Error(JSON.stringify(first.problems));
    const known = new Map([
      ...seen,
      ...first.changes.written.map(({ id, mark }) => [id, mark] as const),
    ]);
    const mineToo = applySpaceWorkbookOps(
      { title: "Plan", update: Y.mergeUpdates([book.now().update, first.change!]) },
      { sheetOps: [next] },
      { title: "Plan", parts: known },
    );
    expect(mineToo.ok).toBe(true);

    const jonah = book.edit(jonahs);
    expect(ask(mine)).toMatchObject({
      ok: false,
      problems: [{ index: 0, code: "version_conflict", changedIds: [part] }],
    });
    const since = Y.decodeStateVector(read.stateVector);
    expect(clients(readSpaceWorkbookEditors(book.now().update, [part], since))).toEqual([[jonah]]);
    // Nor what the agent never read, which nobody changed first.
    const unread = ask(mine, new Map());
    expect(unread).toMatchObject({ ok: false, problems: [{ code: "version_conflict" }] });
    expect(JSON.stringify(unread)).not.toContain("changedIds");
    const again = readSpaceWorkbook(book.now().update);
    expect(ask(mine, spaceWorkbookPage(again, { sheet: "costs" }).marks).ok).toBe(true);
  });

  it("know the layout of a sheet they added, and no sheet someone else did", () => {
    const book = bookDoc();
    const seen = spaceWorkbookPage(readSpaceWorkbook(book.now().update)).marks;
    const add = () => {
      const answer = applySpaceWorkbookOps(
        book.now(),
        { sheetOps: [{ op: "add_sheet", sheetId: "n", name: "Extra" }] },
        { title: "Plan", parts: seen },
      );
      if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
      const { ids, written } = answer.changes;
      return { id: ids["n"]!, written: written.map((each) => each.id) };
    };
    const alone = add();
    expect(alone.written).toEqual(
      expect.arrayContaining([
        "order#",
        ...["sheet", "all", "freeze", "widths", "heights"].map((kind) => `${kind}#${alone.id}`),
      ]),
    );
    book.edit({ op: "add_sheet", sheetId: "jonahs", name: "Jonah's" });
    expect(add().written).not.toContain("order#");
    const since = Y.decodeStateVector(readSpaceWorkbook(book.now().update).stateVector);
    const jonah = book.edit({ op: "delete_sheet", sheetId: "jonahs" });
    expect(clients(readSpaceWorkbookEditors(book.now().update, ["order#"], since))).toEqual([
      [jonah],
    ]);
  });

  it.each([
    { what: "adds a named range of the sheet", jonahs: scoped("=1") },
    { what: "edits a named range of the sheet", first: scoped("=1"), jonahs: scoped("=2") },
    { what: "adds a named range over the sheet", first: total("=1"), jonahs: total("=Costs!$A$1") },
    { what: "edits a named range over the sheet", jonahs: total("=Costs!$A$2") },
    { what: "freezes rows", jonahs: freeze(1) },
    { what: "sizes a column", jonahs: width("A", 200) },
    { what: "sizes a row", jonahs: height(1, 50) },
    { what: "types in another cell than the agent", jonahs: type("costs", "A2", "Jonah's") },
  ])("never delete a sheet once someone $what", ({ first, jonahs }) => {
    const book = bookDoc();
    if (first !== undefined) book.edit(first);
    const read = readSpaceWorkbook(book.now().update);
    const parts = new Map(spaceWorkbookPage(read, { sheet: "costs" }).marks);
    const ask = (op: unknown) =>
      applySpaceWorkbookOps(book.now(), { sheetOps: [op] }, { title: "Plan", parts });
    const remove = { op: "delete_sheet", sheetId: "costs" };
    expect(ask(remove).ok).toBe(true);
    const jonah = book.edit(jonahs);
    const isRefused = () => {
      expect(ask(remove)).toMatchObject({
        ok: false,
        problems: [{ index: 0, code: "version_conflict", changedIds: ["all#costs"] }],
      });
    };
    isRefused();
    const since = Y.decodeStateVector(read.stateVector);
    expect(clients(readSpaceWorkbookEditors(book.now().update, ["all#costs"], since))).toEqual([
      [jonah],
    ]);
    // Also after an edit of its own beside it, which tells it nothing of Jonah's.
    const own = ask(type("costs", "A1", "mine"));
    if (!own.ok) throw new Error(JSON.stringify(own.problems));
    const ydoc = book.open();
    Y.applyUpdate(ydoc, own.change!);
    book.sync(ydoc);
    for (const { id, mark } of own.changes.written) parts.set(id, mark);
    isRefused();
    const now = readSpaceWorkbook(book.now().update);
    for (const [id, mark] of spaceWorkbookPage(now, { sheet: "costs" }).marks) parts.set(id, mark);
    expect(ask(remove).ok).toBe(true);
  });

  it("answer with the mark of a cell they left as it was", () => {
    const book = bookDoc();
    const bold = { op: "set_cell", sheetId: "budget", cell: "A1", style: { bold: true } };
    const { written } = book.run().agent([bold, type("budget", "A2", "")]);
    expect(written.map(({ id }) => id)).toEqual(["cell#budget!A1"]);
  });

  it("answer with the mark of a cell they wrote among many they left blank", () => {
    const book = bookDoc();
    const blank = Array.from({ length: maxCellsWritten }, (_, at) => [`D${at + 1}`, null] as const);
    const cells = { ...Object.fromEntries(blank), B2: { input: "1300" } };
    const { written } = book.run().agent([{ op: "set_cells", sheetId: "budget", cells }]);
    const now = readSpaceWorkbook(book.now().update).entries;
    const part = "cell#budget!B2";
    expect(written).toEqual([{ id: part, mark: workbookPartMark(now, part) }]);
  });

  it("leave a workbook without a title be", () => {
    expect(
      bookDoc("")
        .run()
        .agent([type("budget", "A2", "x")]).title,
    ).toBeNull();
  });
});

describe("reading a Space's workbook", () => {
  it("comes by sheet, range and page", () => {
    const book = bookDoc();
    const read = readSpaceWorkbook(book.now().update);
    const page = spaceWorkbookPage(read, { sheet: "budget", range: "A2:B3" });
    expect(page.cells).toEqual([
      { cell: "A2", input: "Rent" },
      { cell: "B2", input: "1200", numberFormat: "0.00" },
      { cell: "B3", input: "=Costs!A1*2" },
    ]);
    expect(page.sheets[0]).toEqual({
      sheetId: "budget",
      name: "Budget",
      used: "A1:B3",
      cellCount: 4,
    });
    expect(page.marks.has("cell#budget!A1")).toBe(false);
    expect(spaceWorkbookPage(read, { sheet: "COSTS" }).sheetId).toBe("costs");
    expect(spaceWorkbookPage(read, { sheet: "nope" }).sheetId).toBeNull();
    const cells = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, at) => [`A${at + 1}`, { input: `row ${at}` }]),
    );
    book.edit({ op: "set_cells", sheetId: "notes", cells });
    const long = readSpaceWorkbook(book.now().update);
    const first = spaceWorkbookPage(long, { sheet: "notes" });
    expect(first.pageCount).toBeGreaterThan(1);
    const all = Array.from({ length: first.pageCount }, (_, at) =>
      spaceWorkbookPage(long, { sheet: "notes", page: at + 1 }),
    ).flatMap((each) => each.cells);
    expect(all).toHaveLength(2_000);
  });

  it("tells the sizes of a sheet, those in a row that are alike as one", () => {
    const book = bookDoc();
    book.edit(
      ...[1, 2, 3, 5, 6].map((row) => {
        const size = row === 6 ? 40 : 30;
        return { op: "set_row_height", sheetId: "budget", row, height: size } as const;
      }),
    );
    const read = readSpaceWorkbook(book.now().update);
    expect(spaceWorkbookPage(read, { sheet: "budget", range: "A1:A1" })).toMatchObject({
      frozenRows: 1,
      columnWidths: { "1": 180 },
      rowHeights: { "1:3": 30, "5": 30, "6": 40 },
    });
    expect(spaceWorkbookPage(read, { sheet: "costs" })).toMatchObject({
      columnWidths: undefined,
      rowHeights: undefined,
    });
  });

  it("counts a sheet as read whole only once all of it was", () => {
    const book = bookDoc();
    const whole = "all#budget";
    const read = readSpaceWorkbook(book.now().update);
    const has = (asked: Parameters<typeof spaceWorkbookPage>[1]) =>
      spaceWorkbookPage(read, { sheet: "budget", ...asked }).marks.has(whole);
    expect([has({}), has({ range: "A1:A1" }), has({ range: "A1:Z99" }), has({ page: 2 })]).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const cells = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, at) => [`A${at + 1}`, { input: `row ${at}` }]),
    );
    book.edit({ op: "set_cells", sheetId: "costs", cells });
    const long = readSpaceWorkbook(book.now().update);
    const first = spaceWorkbookPage(long, { sheet: "costs" });
    expect(first.marks.has("all#costs")).toBe(false);
    expect(wholeSheetMark(long.entries, "costs", first.marks)).toBeNull();
    const seen = allOf(long, "costs");
    expect(seen.get("all#costs")).toBeTruthy();
    // Nor where the agent still has a cell that is no more, or misses the chart.
    expect(
      wholeSheetMark(long.entries, "costs", new Map([...seen, ["cell#costs!B9", "x"]])),
    ).toBeNull();
    // Nor its layout or a named range over it, or has one of its own that is no more.
    for (const part of [
      "chart#chart-1",
      "range#*:total",
      "freeze#costs",
      "widths#costs",
      "heights#costs",
    ]) {
      const less = new Map([...seen].filter(([id]) => id !== part));
      expect(wholeSheetMark(long.entries, "costs", less)).toBeNull();
    }
    for (const [part, isWhole] of [
      ["range#costs:gone", false],
      ["range#budget:gone", true],
    ] as const) {
      const more = new Map([...seen, [part, "x"]]);
      expect(wholeSheetMark(long.entries, "costs", more) !== null).toBe(isWhole);
    }
  });

  it("says a part is gone only where it shows that", () => {
    const book = bookDoc();
    const isGoneOn = (asked: Parameters<typeof spaceWorkbookPage>[1]) => {
      const { isGone } = spaceWorkbookPage(readSpaceWorkbook(book.now().update), asked);
      return (...parts: ReadonlyArray<string>) => parts.map((part) => isGone(part));
    };
    const parts = ["cell#budget!C2", "chart#gone", "range#*:gone", "sheet#gone"];
    expect(isGoneOn({ sheet: "budget" })(...parts)).toEqual([true, true, true, true]);
    expect(isGoneOn({ sheet: "budget" })("cell#budget!A2", "chart#chart-1")).toEqual([
      false,
      false,
    ]);
    // All of a sheet that is no more is gone, whatever is read.
    const ofGone = ["cell#gone!A1", "all#gone", "freeze#gone", "widths#gone", "heights#gone"];
    expect(isGoneOn({ sheet: "costs", range: "A1:A1", page: 2 })(...ofGone, "order#")).toEqual([
      ...ofGone.map(() => true),
      false,
    ]);
    expect(isGoneOn({ sheet: "costs" })(...parts)).toEqual([false, true, true, true]);
    expect(isGoneOn({ sheet: "budget", range: "A1:B9" })(...parts)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(isGoneOn({ sheet: "budget", range: "C2:C2" })(...parts)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(isGoneOn({ sheet: "budget", page: 2 })(...parts)).toEqual([false, false, false, true]);

    const cells = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, at) => [`B${at + 1}`, { input: `row ${at}` }]),
    );
    book.edit({ op: "set_cells", sheetId: "notes", cells });
    const { pageCount, cells: shown } = spaceWorkbookPage(readSpaceWorkbook(book.now().update), {
      sheet: "notes",
    });
    const lastOnFirst = Number(shown.at(-1)!.cell.slice(1));
    const long = ["A1", `A${lastOnFirst}`, `C${lastOnFirst}`, `C${lastOnFirst + 1}`, "A2001"].map(
      (at) => `cell#notes!${at}`,
    );
    expect(isGoneOn({ sheet: "notes" })(...long)).toEqual([true, true, false, false, false]);
    // C of the last row on the first page is between the two.
    expect(isGoneOn({ sheet: "notes", page: 2 })(...long)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
    expect(isGoneOn({ sheet: "notes", page: pageCount })(...long).at(-1)).toBe(true);
    const notes = readSpaceWorkbook(book.now().update);
    const between = `cell#notes!C${lastOnFirst}`;
    const isBetweenGone = (page: number, ...read: ReadonlyArray<number>) =>
      spaceWorkbookPage(notes, { sheet: "notes", page }).isGone(between, new Set(read));
    expect([isBetweenGone(2, 2), isBetweenGone(3, 2, 3), isBetweenGone(2, 1, 2)]).toEqual([
      false,
      false,
      true,
    ]);
    // The pages of a range are no more than its own.
    const ranged = isGoneOn({ sheet: "notes", range: "A1:C2000", page: 2 });
    expect(ranged("cell#notes!A1", `cell#notes!C${lastOnFirst + 1}`)).toEqual([false, true]);
  });
});

describe("what a run changed in a workbook", () => {
  it("counts each cell once, with what was typed there", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("budget", "B3", "5"), type("notes", "C1", "new")]);
    run.agent([
      type("budget", "B3", "6"),
      { op: "set_cell", sheetId: "budget", cell: "A1", style: null },
      { op: "delete_sheet", sheetId: "costs" },
      { op: "add_sheet", name: "Extra", cells: { A1: { input: "1" } } },
    ]);
    const { summary, marks } = shownSpaceWorkbookChanges(run.changes());
    expect(summary).toEqual({
      kind: "sheets",
      cells: 3,
      added: 1,
      changed: 0,
      moved: 0,
      removed: 1,
      charts: 0,
      namedRanges: 0,
      renamed: false,
    });
    expect(marks).toEqual(
      expect.arrayContaining([
        cellMark("budget", "B3", { input: "=Costs!A1*2" }),
        cellMark("notes", "C1", { input: "" }),
        cellMark("budget", "A1", null),
        { sheetId: "costs", cell: null, chartId: null, kind: "removed", before: { name: "Costs" } },
      ]),
    );
  });
});

describe("undoing a run in a workbook", () => {
  it("puts back all it did, a deleted sheet with its chart, names and formulas too", () => {
    const book = bookDoc();
    const before = book.read();
    const run = book.run();
    run.agent(
      [
        {
          op: "set_cells",
          sheetId: "budget",
          cells: { A2: null, B2: { input: "9", style: { bold: true } } },
        },
        { op: "delete_sheet", sheetId: "costs" },
        { op: "add_sheet", name: "Extra", index: 0 },
        { op: "set_column_width", sheetId: "budget", column: "A", width: 90 },
      ],
      "Draft",
    );
    expect(book.cell("budget", "B3")?.input).toBe("=#REF!*2");
    run.agent([
      type("budget", "B2", "10"),
      { op: "rename_sheet", sheetId: "budget", name: "Money" },
      { op: "set_named_range", name: "Rate", formula: "=Money!$B$2" },
    ]);
    const back = run.takeBack().put();
    expect(back).toMatchObject({ title: "Plan", renaming: "restored", kept: 0, gone: 0 });
    expect(book.read()).toEqual(before);
    expect(isDeletedSheet(book.open(), "costs")).toBe(false);
  });

  it("keeps the cells someone else edited, names them, and reverts the rest", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("budget", "A2", "Lease"), type("budget", "B2", "5"), type("costs", "A1", "1")]);
    const jonah = book.edit(type("budget", "B2", "6"));
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 2, kept: 1, removed: 0, gone: 0 });
    expect(clients(back.editors)).toEqual([[jonah]]);
    expect(back.marks).toEqual([
      { sheetId: "budget", cell: "B2", chartId: null, kind: "changed", before: { input: "1200" } },
    ]);
    expect(book.cell("budget", "A2")?.input).toBe("Rent");
    expect(book.cell("budget", "B2")?.input).toBe("6");
    expect(book.cell("costs", "A1")?.input).toBe("10");
  });

  it("says how much of what stays has no place on a sheet", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("budget", "B2", "5"), total("=Costs!$A$1")]);
    book.edit(total("=Costs!$A$2"));
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 1, kept: 1, gone: 0, unshown: 1, marks: [] });
  });

  it("has no place to show a chart someone deleted", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([{ op: "upsert_sheet_chart", chart: chart("chart-1", "Mine") }]);
    expect(shownSpaceWorkbookChanges(run.changes()).marks).toMatchObject([{ chartId: "chart-1" }]);
    book.edit({ op: "remove_sheet_chart", chartId: "chart-1" });
    expect(run.takeBack().put()).toMatchObject({ restored: 0, kept: 1, unshown: 1, marks: [] });
    expect(book.read().charts).toEqual([]);
  });

  it("reverts what the agent typed in a cell someone colored since", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("budget", "A2", "Lease")]);
    book.edit({ op: "set_cell", sheetId: "budget", cell: "A2", style: { bgColor: "#ff0000" } });
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(book.cell("budget", "A2")).toEqual({ input: "Rent", style: { bgColor: "#ff0000" } });
  });

  it("keeps a value someone put back as the agent had it, or as it had it on the way", () => {
    for (const isOnTheWay of [false, true]) {
      const book = bookDoc();
      const run = book.run();
      run.agent([type("budget", "A2", "one")]);
      if (isOnTheWay) run.agent([type("budget", "A2", "two")]);
      else book.edit(type("budget", "A2", "else"));
      const jonah = book.edit(type("budget", "A2", "one"));
      const back = run.takeBack().put();
      expect(back).toMatchObject({ restored: 0, kept: 1 });
      expect(clients(back.editors).flat()).toContain(jonah);
      expect(book.cell("budget", "A2")?.input).toBe("one");
    }
  });

  it("goes back only to what someone wrote between two of its calls", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("costs", "A1", "one")]);
    book.edit(type("costs", "A1", "Jonah's"));
    book.edit(type("costs", "A1", "one"));
    run.agent([{ op: "delete_sheet", sheetId: "costs" }]);
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(book.cell("costs", "A1")?.input).toBe("one");
    expect(book.cell("costs", "A2")?.input).toBe("20");
  });

  it("keeps a sheet the agent added once someone worked on it, or counts on it", () => {
    for (const isElsewhere of [false, true]) {
      const book = bookDoc();
      const run = book.run();
      const { ids } = run.agent([{ op: "add_sheet", sheetId: "n", name: "Extra" }]);
      const id = ids["n"]!;
      run.agent([type(id, "A1", "1")]);
      const jonah = book.edit(
        isElsewhere ? type("notes", "A1", "=Extra!A1") : type(id, "B1", "mine"),
      );
      run.agent([type(id, "A1", "2")]);
      const back = run.takeBack().put();
      expect(back).toMatchObject({ restored: 0, removed: 0, kept: 1 });
      expect(clients(back.editors)).toEqual([[jonah]]);
      expect(back.marks).toMatchObject([{ sheetId: id, cell: null, kind: "added" }]);
      expect(book.cell(id, "A1")?.input).toBe("2");
    }
  });

  it("leaves a tombstone for a sheet it takes away, which a late reorder does not bring back", () => {
    const book = bookDoc();
    const run = book.run();
    const { ids } = run.agent([
      { op: "add_sheet", sheetId: "n", name: "Extra", cells: { A1: { input: "1" } } },
    ]);
    const jonah = book.open();
    applyWorkbookPatchOpsToYDoc(jonah, [
      { op: "reorder_sheets", sheetIds: [ids["n"]!, "notes", "costs", "budget"] },
    ]);
    expect(run.takeBack().put()).toMatchObject({ removed: 1, kept: 0 });
    book.sync(jonah);
    expect(isDeletedSheet(book.open(), ids["n"]!)).toBe(true);
    expect(book.names()).toEqual(["Notes", "Costs", "Budget"]);
  });

  it("does not bring back a sheet someone deleted, also at the same time as the agent", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([type("costs", "A1", "1"), type("budget", "A2", "Lease")]);
    book.edit({ op: "delete_sheet", sheetId: "costs" });
    expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0, gone: 1, marks: [] });
    expect(isDeletedSheet(book.open(), "costs")).toBe(true);

    const other = bookDoc();
    const again = other.run();
    const jonah = other.open();
    applyWorkbookPatchOpsToYDoc(jonah, [{ op: "delete_sheet", sheetId: "costs" }]);
    again.agent([{ op: "delete_sheet", sheetId: "costs" }]);
    other.sync(jonah);
    expect(again.takeBack().put()).toMatchObject({ restored: 0, gone: 1 });
    expect(other.names()).toEqual(["Budget", "Notes"]);
  });

  it("keeps what someone typed on a sheet while the agent deleted it", () => {
    const book = bookDoc();
    const run = book.run();
    const jonah = book.open();
    applyWorkbookPatchOpsToYDoc(jonah, [type("costs", "A2", "Jonah's")]);
    run.agent([{ op: "delete_sheet", sheetId: "costs" }]);
    book.sync(jonah);
    expect(run.takeBack().put()).toMatchObject({ restored: 1 });
    expect(book.cell("costs", "A1")?.input).toBe("10");
    expect(book.cell("costs", "A2")?.input).toBe("Jonah's");
  });

  it("puts sheets back in order, but one someone moved since", () => {
    const book = bookDoc();
    const run = book.run();
    run.agent([{ op: "reorder_sheets", sheetIds: ["notes", "budget", "costs"] }]);
    expect(shownSpaceWorkbookChanges(run.changes()).summary).toMatchObject({ moved: 1 });
    expect(run.takeBack()).toMatchObject({ restored: 1, kept: 0 });
    const jonah = book.edit({ op: "reorder_sheets", sheetIds: ["budget", "costs", "notes"] });
    const back = run.takeBack().put();
    expect(back).toMatchObject({ restored: 0, kept: 1 });
    expect(clients(back.editors)).toEqual([[jonah]]);
    expect(book.names()).toEqual(["Budget", "Costs", "Notes"]);
  });

  it("counts a sheet it puts back beside the one it changed places with", () => {
    for (const sheetIds of [
      ["costs", "budget", "notes"],
      ["budget", "notes", "costs"],
    ]) {
      const book = bookDoc();
      const run = book.run();
      run.agent([{ op: "reorder_sheets", sheetIds }]);
      expect(shownSpaceWorkbookChanges(run.changes()).summary).toMatchObject({ moved: 1 });
      expect(run.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
      expect(book.names()).toEqual(["Budget", "Costs", "Notes"]);
    }
  });

  it("takes away the sheet it added in place of the workbook's only one", () => {
    for (const isAtOnce of [true, false]) {
      const book = bookDoc();
      book.edit({ op: "delete_sheet", sheetId: "costs" }, { op: "delete_sheet", sheetId: "notes" });
      const run = book.run();
      const remove = { op: "delete_sheet", sheetId: "budget" };
      run.agent([{ op: "add_sheet", name: "New" }, ...(isAtOnce ? [remove] : [])]);
      if (!isAtOnce) run.agent([remove]);
      expect(book.names()).toEqual(["New"]);
      expect(run.takeBack().put()).toMatchObject({ restored: 1, removed: 1, kept: 0, editors: [] });
      expect(book.names()).toEqual(["Budget"]);
      expect(book.cell("budget", "A2")?.input).toBe("Rent");
    }
  });

  it("does not bring back its own sheet that it deleted, also without a state vector", () => {
    for (const [isForgotten, isShared] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ]) {
      const book = bookDoc();
      const run = book.run();
      const { ids } = run.agent([{ op: "add_sheet", sheetId: "n", name: "Extra" }]);
      run.agent([type(ids["n"]!, "A1", "1")]);
      if (isShared === true) book.edit(type(ids["n"]!, "B1", "mine"));
      run.agent([{ op: "delete_sheet", sheetId: ids["n"] }]);
      const back = run.takeBack(isForgotten === true ? forgotten(run.calls) : run.calls).put();
      // Only one with someone's work on it comes back.
      expect(back).toMatchObject({ restored: isShared === true ? 1 : 0, removed: 0, kept: 0 });
      expect(book.names().includes("Extra")).toBe(isShared);
      expect(book.cell(ids["n"]!, "B1")?.input).toBe(isShared === true ? "mine" : undefined);
    }
  });

  it("does nothing where someone took it back by hand, also without a state vector", () => {
    for (const isForgotten of [false, true]) {
      const book = bookDoc();
      const run = book.run();
      run.agent([type("budget", "A2", "one")]);
      book.edit(type("budget", "A2", "Rent"));
      const back = run.takeBack(isForgotten ? forgotten(run.calls) : run.calls);
      expect(back).toMatchObject({ restored: 0, removed: 0, kept: 0, gone: 0, change: null });
    }
  });

  it("undoes two runs one after the other, whichever goes first", () => {
    for (const isLastFirst of [true, false]) {
      const book = bookDoc();
      const before = book.read();
      const [first, second] = [book.run(), book.run()];
      first.agent([type("budget", "A2", "one"), { op: "delete_sheet", sheetId: "costs" }]);
      second.agent([type("budget", "B2", "2"), { op: "add_sheet", name: "Extra" }]);
      const [one, other] = isLastFirst ? [second, first] : [first, second];
      expect(one.takeBack().put()).toMatchObject({ kept: 0, gone: 0 });
      expect(other.takeBack().put()).toMatchObject({ kept: 0, gone: 0 });
      expect(book.read()).toEqual(before);
    }
  });

  it("undoes a run over what a later one wrote and took back", () => {
    const book = bookDoc();
    const [first, second] = [book.run(), book.run()];
    first.agent([type("budget", "A2", "one")]);
    second.agent([type("budget", "A2", "two")]);
    second.takeBack().put();
    expect(first.takeBack().put()).toMatchObject({ restored: 1, kept: 0 });
    expect(book.cell("budget", "A2")?.input).toBe("Rent");
  });

  it("takes seconds at most on a workbook as large as one gets", () => {
    const book = bookDoc();
    const cells = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, at) => [`A${at + 1}`, { input: String(at) }]),
    );
    book.edit({ op: "set_cells", sheetId: "notes", cells });
    const run = book.run();
    const startedAt = performance.now();
    run.agent([{ op: "delete_sheet", sheetId: "notes" }]);
    expect(run.takeBack().put()).toMatchObject({ restored: 1 });
    expect(book.cell("notes", "A20000")?.input).toBe("19999");
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });
});
