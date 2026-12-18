import type { StudioSheetCell, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";

const regions = ["North", "South", "East", "West", "Central"];
const reps = ["Ada Lovelace", "Bram Stoker", "Chen Wei", "Dana Kim", "Eli Novak", "Farah Haddad"];
const products = ["Starter plan", "Team plan", "Enterprise plan", "Add-on seats", "Support"];
const notes = ["Renewal", "New logo", "Upsell", "Paid late", "Discount approved by finance"];

/**
 * A realistic ten-column sales workbook: a bold, shaded header row, then
 * `rows` rows of date, region, rep, product, units, unit price, a revenue
 * formula, a discount, a net formula and a note, each column with the
 * number format a person would set.
 */
export const salesWorkbook = (rows: number): StudioSheetsWorkbook => {
  const header = [
    "Date",
    "Region",
    "Rep",
    "Product",
    "Units",
    "Unit price",
    "Revenue",
    "Discount",
    "Net",
    "Notes",
  ];
  const columns = "ABCDEFGHIJ";
  const cells: Record<string, StudioSheetCell> = {};
  header.forEach((title, index) => {
    cells[`${columns[index]}1`] = { input: title, style: { bold: true, bgColor: "#EEF2F7" } };
  });
  for (let row = 2; row <= rows + 1; row += 1) {
    const n = row - 2;
    const day = String((n % 28) + 1).padStart(2, "0");
    const month = String((Math.floor(n / 28) % 12) + 1).padStart(2, "0");
    cells[`A${row}`] = { input: `2026-${month}-${day}`, numberFormat: "yyyy-mm-dd" };
    cells[`B${row}`] = { input: regions[n % regions.length]! };
    cells[`C${row}`] = { input: reps[n % reps.length]! };
    cells[`D${row}`] = { input: products[n % products.length]! };
    cells[`E${row}`] = { input: String(((n * 7) % 250) + 1), numberFormat: "#,##0" };
    cells[`F${row}`] = { input: String(19 + ((n * 13) % 480)) + ".99", numberFormat: "$#,##0.00" };
    cells[`G${row}`] = { input: `=E${row}*F${row}`, numberFormat: "$#,##0.00" };
    cells[`H${row}`] = { input: `0.${String(n % 20).padStart(2, "0")}`, numberFormat: "0%" };
    cells[`I${row}`] = {
      input: `=G${row}*(1-H${row})`,
      numberFormat: "$#,##0.00",
      style: { bold: true },
    };
    cells[`J${row}`] = { input: notes[n % notes.length]! };
  }
  return {
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "sheet-1",
        name: "Sales",
        index: 0,
        frozenRows: 1,
        columnWidths: { "1": 110, "3": 160, "10": 220 },
        cells,
      },
    ],
    charts: [],
  };
};

/** Populated cells of {@link salesWorkbook}: ten per row and the header. */
export const salesWorkbookCells = (rows: number): number => (rows + 1) * 10;
