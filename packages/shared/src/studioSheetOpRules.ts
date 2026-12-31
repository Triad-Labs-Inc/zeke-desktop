import {
  studioChartKinds,
  studioChartLegendPositions,
  studioChartValueFormats,
} from "./studioCharts.ts";

/** The operations of `{ sheetOps: [...] }` and what each takes, in the words agents read. */

export const studioSheetOpFields = [
  {
    op: "set_cell",
    fields:
      "{ sheetId, cell, input?: string | null, numberFormat?: string | null, style?: StudioSheetCellStyle | null }",
  },
  {
    op: "set_cells",
    fields:
      "{ sheetId, cells: Record<A1Ref, { input?, numberFormat?, style? } | null> } (null deletes cell)",
  },
  {
    op: "add_sheet",
    fields: "{ name, sheetId?, index?, frozenRows?, frozenCols?, cells? }",
  },
  { op: "rename_sheet", fields: "{ sheetId, name }" },
  { op: "delete_sheet", fields: "{ sheetId }" },
  { op: "reorder_sheets", fields: "{ sheetIds: string[] }" },
  { op: "set_freeze", fields: "{ sheetId, frozenRows?, frozenCols? }" },
  {
    op: "set_column_width",
    fields: "{ sheetId, column: string | number, width: number | null }",
  },
  { op: "set_row_height", fields: "{ sheetId, row: number, height: number | null }" },
  { op: "set_named_range", fields: "{ name, formula, scopeSheetId? }" },
  { op: "remove_named_range", fields: "{ name, scopeSheetId? }" },
  { op: "upsert_sheet_chart", fields: "{ chart: StudioSheetChartBinding }" },
  { op: "remove_sheet_chart", fields: "{ chartId }" },
] as const;

/** A chart of `upsert_sheet_chart`. */
export const studioSheetChartFields = {
  required: ["id", "sheetId", "kind", "categoriesRange", "seriesRanges"],
  kind: studioChartKinds,
  categoriesRange: 'A1 range on sheetId (e.g. "A2:A5").',
  seriesRanges: 'Array of { id, name, range: "B2:B5", color?: "#RRGGBB" }.',
  optional: {
    title: "string",
    subtitle: "string",
    xValuesRange: 'A1 range for scatter charts (e.g. "B2:B5").',
    valueAxis: {
      min: "number",
      max: "number",
      step: "positive number",
      unit: "string",
      format: studioChartValueFormats,
    },
    legendPosition: studioChartLegendPositions,
    showDataLabels: "boolean",
    showGridlines: "boolean",
    stacked: "boolean",
    palette: "Array of #RRGGBB colors",
  },
} as const;
