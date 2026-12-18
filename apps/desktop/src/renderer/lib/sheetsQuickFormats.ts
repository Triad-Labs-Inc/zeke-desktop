/**
 * The Sheets toolbar's quick number formats (board D23): `$`, `%`, and one
 * decimal place fewer (`.0`) or more (`.00`), as spreadsheets name them.
 * Each answers the number format to apply, an Excel format code the
 * workbook already holds (`StudioSheetCell.numberFormat`).
 */

/** `$`: currency with cents, as the number format menu's Currency (cents). */
export const quickCurrencyFormat = "$#,##0.00";

/** `%`: a percent with one decimal place, as the number format menu's Percent. */
export const quickPercentFormat = "0.0%";

/** The most decimal places `.00` adds. */
export const maxQuickDecimalPlaces = 10;

/** The number part of a format section: its last `0` and the decimal zeros after it. */
const numberPart = /0(?:\.(0+))?(?![\s\S]*0)/;

/**
 * `format` with one decimal place fewer (`delta` −1) or more (+1) in each
 * of its sections; a cell with no format starts from a plain number with
 * two places, as it shows. A section with no number part, or scientific
 * notation, is left as it is.
 */
export function shiftDecimalPlaces(format: string | null | undefined, delta: -1 | 1): string {
  const base = format === null || format === undefined || format === "" ? "0.00" : format;
  return base
    .split(";")
    .map((section) => {
      if (/e/i.test(section)) {
        return section;
      }
      return section.replace(numberPart, (_whole, decimals: string | undefined) => {
        const places = Math.min(
          maxQuickDecimalPlaces,
          Math.max(0, (decimals?.length ?? 0) + delta),
        );
        return places === 0 ? "0" : `0.${"0".repeat(places)}`;
      });
    })
    .join(";");
}
