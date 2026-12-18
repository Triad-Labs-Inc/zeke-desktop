import { studioMaxSheetFormulaLength, studioMaxSheetNameLength } from "./studioSheetsTypes.ts";

/**
 * Formulas past {@link studioMaxSheetFormulaLength} that a workbook check
 * may still let through: a formula typed within the limit reads longer
 * once a sheet it names is renamed to a longer name. Whether one does is
 * the caller's rule ({@link StudioSheetsLongFormulas}); this module bounds
 * how much text that rule is asked about.
 */

/**
 * The longest a formula typed within {@link studioMaxSheetFormulaLength}
 * can read once the sheets it names are renamed: each typed character at
 * most a reference to a one-character name, which can become a quoted
 * 31-character name with every character a doubled quote.
 */
export const studioMaxRenamedFormulaLength =
  studioMaxSheetFormulaLength * (2 * studioMaxSheetNameLength + 2);

/**
 * The most characters one workbook's formulas past
 * {@link studioMaxSheetFormulaLength} may hold together. A
 * {@link StudioSheetsLongFormulas} rule takes time linear in the text it
 * is asked about, so this many characters measure in a fraction of a
 * second however many formulas share them.
 */
export const studioMaxLongFormulaTotalLength = 4 * 1024 * 1024;

/** Where a formula's text sits: a cell's input is a formula only when it reads as one. */
export type StudioSheetsFormulaPlace = "cellInput" | "namedRange";

/**
 * A caller's rule for a cell input or named range formula past
 * {@link studioMaxSheetFormulaLength}: `fits` says whether `text` may
 * pass, given the workbook's valid sheet names. It must take time linear
 * in `text`'s length.
 */
export interface StudioSheetsLongFormulas {
  readonly fits: (
    text: string,
    sheetNames: ReadonlyArray<string>,
    place: StudioSheetsFormulaPlace,
  ) => boolean;
}

/**
 * One workbook's check of its long formulas: `skipsLength` says whether
 * `text` may pass the formula length limit. It asks `rule` only about
 * text past {@link studioMaxSheetFormulaLength} and within
 * {@link studioMaxRenamedFormulaLength}, and about at most
 * {@link studioMaxLongFormulaTotalLength} characters in all, so a hostile
 * workbook cannot make the check slow.
 */
export const makeLongFormulaGuard = (
  rule: StudioSheetsLongFormulas,
  sheetNames: ReadonlyArray<string>,
): { readonly skipsLength: (text: unknown, place: StudioSheetsFormulaPlace) => boolean } => {
  let budget = studioMaxLongFormulaTotalLength;
  return {
    skipsLength: (text, place) => {
      if (
        typeof text !== "string" ||
        text.length <= studioMaxSheetFormulaLength ||
        text.length > studioMaxRenamedFormulaLength ||
        text.length > budget
      ) {
        return false;
      }
      budget -= text.length;
      return rule.fits(text, sheetNames, place);
    },
  };
};
