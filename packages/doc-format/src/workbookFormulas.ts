import {
  renameSheetsInFormula,
  studioMaxSheetFormulaLength,
  studioMaxSheetIdLength,
  type StudioSheetsFormulaPlace,
} from "@zeke/shared/studioSheets";
import {
  changeSheetReferencesInFormula,
  deletedSheetRef,
  isFormulaInput,
} from "@zeke/shared/studioSheetsPatch";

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

/** Whether a stored `formula` names the sheet, by its id ref. */
export const refersToSheet = (formula: string, sheetId: string): boolean => {
  const ref = idRefOf(sheetId);
  for (let at = formula.indexOf(ref); at >= 0; at = formula.indexOf(ref, at + 1)) {
    const next = formula[at + ref.length];
    if (next === undefined || !hexDigits.includes(next)) return true;
  }
  return false;
};

/** The most hex digits an id ref of a valid sheet id has: two per character. */
const maxIdRefDigits = studioMaxSheetIdLength * 2;

/**
 * The length a stored `formula` reads as when every sheet it names has a
 * one-character name, the shortest a sheet name can be. A formula was no
 * longer than Studio's limit when it was typed, whatever its sheets were
 * called, and renaming a sheet never changes this length; the text it
 * reads as can grow past the limit. `#REF!` counts as two characters, a
 * deliberately loose bound: it replaced at least a sheet's id ref and its
 * `!`, so deleting a sheet never lengthens it either, though any typed
 * `#REF!` measures short too. Counting stops once past `max`, so a huge
 * stored string costs no more than about `max` id refs to measure.
 */
const shortestFormulaLength = (formula: string, max: number): number => {
  let length = 0;
  let index = 0;
  while (index < formula.length && length <= max) {
    const char = formula[index];
    if (char === idRefMark) {
      let end = index + 1;
      while (
        end < formula.length &&
        end - index <= maxIdRefDigits &&
        hexDigits.includes(formula[end] ?? "")
      ) {
        end += 1;
      }
      // The quotes around an id ref are not typed: a one-character name needs none.
      if (formula[end] === "'") end += 1;
      length += 1;
      index = end;
    } else if (char === "#" && formula.startsWith(deletedSheetRef, index)) {
      length += 2;
      index += deletedSheetRef.length;
    } else {
      if (!(char === "'" && formula[index + 1] === idRefMark)) length += 1;
      index += 1;
    }
  }
  return length;
};

/**
 * Whether a stored cell input or named range formula is text a person
 * could have typed within Studio's limit, sheet renames and deletions
 * aside ({@link shortestFormulaLength}). Only a formula holds sheet
 * references, so a longer cell input that is not one never fits.
 */
export const storedFormulaFits = (stored: string, place: StudioSheetsFormulaPlace): boolean =>
  stored.length <= studioMaxSheetFormulaLength ||
  ((place === "namedRange" || isFormulaInput(stored)) &&
    shortestFormulaLength(stored, studioMaxSheetFormulaLength) <= studioMaxSheetFormulaLength);

/**
 * Whether `text`, a cell input or named range formula with sheets by
 * their names, is one `readWorkbookFromYDoc` reads: within Studio's limit,
 * or past it only because sheets in `sheetNames` were renamed to longer
 * names or deleted since it was typed. It applies the reader's rule
 * ({@link storedFormulaFits}) to `text` with each of those sheets named by
 * a bare id ref, which measures as a one-character name: one pass to name
 * them and one to measure, so time is linear in `text`'s length. The
 * caller bounds that length (`makeLongFormulaGuard`).
 */
export const formulaFitsAfterRenames = (
  text: string,
  sheetNames: ReadonlyArray<string>,
  place: StudioSheetsFormulaPlace,
): boolean => {
  if (text.length <= studioMaxSheetFormulaLength) return true;
  const known = new Set(sheetNames.map((name) => name.toLowerCase()));
  const measured = renameSheetsInFormula(text, (name) =>
    known.has(name.toLowerCase()) ? idRefMark : undefined,
  );
  return storedFormulaFits(measured, place);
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
  const idRefs = new Map<string, string>();
  for (const sheet of sheets) {
    const key = sheet.name.toLowerCase();
    // As renaming one sheet at a time did, the first sheet with a name wins.
    if (!idRefs.has(key)) idRefs.set(key, idRefOf(sheet.sheetId));
  }
  return renameSheetsInFormula(formula, (name) => idRefs.get(name.toLowerCase()));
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
  const names = new Map<string, string>();
  for (const sheet of sheets) {
    const idRef = idRefOf(sheet.sheetId);
    if (!names.has(idRef)) names.set(idRef, sheet.name);
  }
  let refersToGoneSheet = false;
  const out = changeSheetReferencesInFormula(formula, (ref) => {
    const name = names.get(ref.toLowerCase());
    if (name !== undefined) return { kind: "rename", name };
    if (!ref.startsWith(idRefMark)) return undefined;
    refersToGoneSheet = true;
    return { kind: "delete" };
  });
  // An id ref outside a reference's place (an unclosed quote) still names a gone sheet.
  return { formula: out, refersToGoneSheet: refersToGoneSheet || out.includes(idRefMark) };
};
