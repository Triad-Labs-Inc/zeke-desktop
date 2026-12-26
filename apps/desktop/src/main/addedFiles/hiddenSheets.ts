import type { StudioSheetCell, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";

/**
 * A workbook without the sheets its file hides. A sheet in Zeke cannot be
 * hidden, so one would show to everyone in the Space, which nobody who hid
 * it means. What a formula made of one is on a sheet people see already, so
 * that stays, as its result.
 */
export interface WithoutHiddenSheets {
  readonly workbook: StudioSheetsWorkbook;
  /** Formulas kept as their results. */
  readonly keptResults: number;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A cell holding what its formula last came to. */
const asResult = (cell: StudioSheetCell): StudioSheetCell => ({
  ...cell,
  input:
    typeof cell.value === "number"
      ? String(cell.value)
      : typeof cell.value === "boolean"
        ? cell.value
          ? "TRUE"
          : "FALSE"
        : `'${cell.error ?? cell.value ?? ""}`,
});

const isFormula = (cell: StudioSheetCell) => cell.input.startsWith("=");

/** `workbook`, calculated, without the sheets of `hiddenIds`. */
export const withoutHiddenSheets = (
  workbook: StudioSheetsWorkbook,
  hiddenIds: ReadonlySet<string>,
): WithoutHiddenSheets => {
  const names = workbook.sheets
    .filter((sheet) => hiddenIds.has(sheet.sheetId))
    .map((sheet) => escaped(sheet.name.replaceAll("'", "''")));
  // `Salaries!A1`, `'Old pay'!A1`, and either inside a text for INDIRECT.
  const usesHidden = new RegExp(`(?:^|[^\\p{L}\\p{N}_.])(?:${names.join("|")})'?!`, "iu");
  const gone = new Set<string>();
  let usesGone: RegExp | null = null;
  const isAffected = (formula: string) =>
    usesHidden.test(formula) || usesGone?.test(formula) === true;
  // A name of a hidden place goes too, and so does a name made of one.
  for (let found = -1; found < gone.size;) {
    found = gone.size;
    for (const range of workbook.namedRanges ?? []) {
      if (isAffected(range.formula) || hiddenIds.has(range.scopeSheetId ?? "")) {
        gone.add(range.name.toLowerCase());
      }
    }
    if (gone.size > 0) {
      usesGone = new RegExp(
        `(?:^|[^\\p{L}\\p{N}_.])(?:${[...gone].map(escaped).join("|")})(?![\\p{L}\\p{N}_.(])`,
        "iu",
      );
    }
  }
  let keptResults = 0;
  const sheets = workbook.sheets
    .filter((sheet) => !hiddenIds.has(sheet.sheetId))
    .map((sheet, index) => ({
      ...sheet,
      index,
      cells: Object.fromEntries(
        Object.entries(sheet.cells).map(([at, cell]) => {
          if (!isFormula(cell) || !isAffected(cell.input)) return [at, cell];
          keptResults += 1;
          return [at, asResult(cell)];
        }),
      ),
    }));
  const { ironCalcSnapshotBase64: _snapshot, evaluationSummary: _summary, ...rest } = workbook;
  return {
    workbook: {
      ...rest,
      sheets,
      namedRanges: (workbook.namedRanges ?? []).filter(
        (range) => !gone.has(range.name.toLowerCase()),
      ),
    },
    keptResults,
  };
};

const cellsOf = (workbook: StudioSheetsWorkbook) =>
  new Map(workbook.sheets.map((sheet) => [sheet.sheetId, sheet.cells]));

/** What reaches a sheet without naming it: a place made of text, and the sheets' own numbers. */
const readsUnnamed = /\b(?:INDIRECT|SHEETS?)\s*\(/i;
/** What comes to something else each time it is worked out. */
const isNeverTheSame = /\b(?:NOW|TODAY|RAND|RANDBETWEEN|RANDARRAY)\s*\(/i;

/**
 * `without`, with the result of each formula that comes to something else
 * without the hidden sheets, or works no more, though nothing in it names
 * one (`INDIRECT(A1)`): `before` and `after` are the workbook calculated
 * with them and without. A formula on a cell that only changed stays one: it
 * comes to the same again once that cell holds its result.
 */
export const keepingLostResults = (
  without: WithoutHiddenSheets,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
): WithoutHiddenSheets => {
  const [had, has] = [cellsOf(before), cellsOf(after)];
  let { keptResults } = without;
  const sheets = without.workbook.sheets.map((sheet) => ({
    ...sheet,
    cells: Object.fromEntries(
      Object.entries(sheet.cells).map(([at, cell]) => {
        const old = had.get(sheet.sheetId)?.[at];
        const now = has.get(sheet.sheetId)?.[at];
        if (!isFormula(cell) || old === undefined || (old.error ?? null) !== null) {
          return [at, cell];
        }
        const isLost =
          (now?.error ?? null) !== null ||
          (readsUnnamed.test(cell.input) &&
            !isNeverTheSame.test(cell.input) &&
            (now?.value ?? null) !== (old.value ?? null));
        if (!isLost) return [at, cell];
        keptResults += 1;
        return [at, asResult(old)];
      }),
    ),
  }));
  return { workbook: { ...without.workbook, sheets }, keptResults };
};
