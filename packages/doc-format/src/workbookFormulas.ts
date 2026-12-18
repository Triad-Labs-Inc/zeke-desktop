import { rewriteSheetReferencesInFormula } from "@zeke/shared/studioSheets";
import { invalidateDeletedSheetReferencesInFormula } from "@zeke/shared/studioSheetsPatch";

/**
 * A Space workbook stores each sheet reference in a formula by the sheet's
 * stable id, not its name, so renaming a sheet changes only the sheet's
 * name entry and never a formula someone else is typing at the same time.
 *
 * In the shared document `=Budget!A1` is kept as `='<id ref>'!A1`, where
 * the id ref is U+0001 followed by the sheet id in hex. Typed text cannot
 * hold U+0001 (`hasControlChars`), so an id ref never meets a real name,
 * and hex keeps ids that differ only in case, or hold `:`, apart in the
 * Excel reference grammar (sheet names compare without case and `:`
 * separates a 3D range).
 */

/** One sheet as references name it. */
export interface WorkbookSheetName {
  readonly sheetId: string;
  readonly name: string;
}

const idRefMark = "\u0001";
const hexDigits = "0123456789abcdef";

const idRefOf = (sheetId: string): string => {
  let hex = "";
  for (const char of sheetId) {
    hex += (char.codePointAt(0) ?? 0).toString(16).padStart(2, "0");
  }
  return `${idRefMark}${hex}`;
};

/** Every id ref left in `formula`, each once. */
const idRefsIn = (formula: string): ReadonlySet<string> => {
  const found = new Set<string>();
  let start = formula.indexOf(idRefMark);
  while (start >= 0) {
    let end = start + 1;
    while (end < formula.length && hexDigits.includes(formula[end] ?? "")) {
      end += 1;
    }
    found.add(formula.slice(start, end));
    start = formula.indexOf(idRefMark, end);
  }
  return found;
};

const plainSignedNumberPattern =
  /^[+-](?:(?:0|[1-9][0-9]*)(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** Whether a cell's typed text is a formula, as Studio Sheets reads it. */
export const isWorkbookFormulaInput = (input: string): boolean => {
  const trimmed = input.trim();
  if (trimmed.startsWith("=")) {
    return true;
  }
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
    return !(plainSignedNumberPattern.test(trimmed) && Number.isFinite(Number(trimmed)));
  }
  return false;
};

/**
 * `formula` with each reference to a sheet in `sheets` by name replaced by
 * its id ref. String literals are left alone; a name no sheet has stays a
 * name.
 */
export const sheetNamesToIdRefs = (
  formula: string,
  sheets: ReadonlyArray<WorkbookSheetName>,
): string => {
  if (!formula.includes("!")) {
    return formula;
  }
  let out = formula;
  for (const sheet of sheets) {
    out = rewriteSheetReferencesInFormula(out, sheet.name, idRefOf(sheet.sheetId));
  }
  return out;
};

/**
 * `formula` with each id ref replaced by its sheet's current name, and
 * each reference to a sheet no longer in `sheets` turned into `#REF!`
 * (`refersToGoneSheet`).
 */
export const idRefsToSheetNames = (
  formula: string,
  sheets: ReadonlyArray<WorkbookSheetName>,
): { readonly formula: string; readonly refersToGoneSheet: boolean } => {
  if (!formula.includes(idRefMark)) {
    return { formula, refersToGoneSheet: false };
  }
  let out = formula;
  for (const sheet of sheets) {
    out = rewriteSheetReferencesInFormula(out, idRefOf(sheet.sheetId), sheet.name);
  }
  const gone = idRefsIn(out);
  for (const idRef of gone) {
    out = invalidateDeletedSheetReferencesInFormula(out, idRef);
  }
  return { formula: out, refersToGoneSheet: gone.size > 0 };
};
