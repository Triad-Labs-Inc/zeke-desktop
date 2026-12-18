import { type DocBlockKind, docStartFormatVersion } from "@zeke/shared/docRules";
import { parseA1Ref, type StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import * as Y from "yjs";
import { isWorkbookFormulaInput } from "./workbookFormulas.ts";
import { workbookFormatVersionKey, workbookRootNames } from "./workbookYjs.ts";

/**
 * The most characters of a workbook's cell text kept for search, over all
 * its sheets together: a workbook can hold far more text than anyone
 * searches for, and every character is a `doc_blocks` row to rewrite.
 */
export const workbookSearchTextMaxLength = 100_000;

/** One row of a workbook's readable copy: one sheet. */
export interface WorkbookBlock {
  readonly blockId: string;
  readonly kind: DocBlockKind;
  readonly text: string;
}

const rowAndColumnOf = (address: string) => {
  const parsed = parseA1Ref(address);
  return parsed === null ? { row: 0, col: 0 } : parsed;
};

/**
 * The readable copy of `workbook` for search: one `table` block per sheet,
 * keyed by its sheet id, holding the sheet's name and then one line per row
 * with its typed cells separated by tabs. Formulas are left out: their text
 * is not what anyone searches for, and their results are never stored.
 * Text past {@link workbookSearchTextMaxLength} characters is cut, and a
 * sheet that starts past it keeps only its name.
 */
export const extractWorkbookBlocks = (
  workbook: StudioSheetsWorkbook,
): ReadonlyArray<WorkbookBlock> => {
  let budget = workbookSearchTextMaxLength;
  return workbook.sheets.map((sheet) => {
    const rows = new Map<number, Array<{ col: number; text: string }>>();
    for (const [address, cell] of Object.entries(sheet.cells)) {
      const text = cell.input.trim();
      if (text.length === 0 || isWorkbookFormulaInput(text)) {
        continue;
      }
      const { row, col } = rowAndColumnOf(address);
      const line = rows.get(row) ?? [];
      line.push({ col, text });
      rows.set(row, line);
    }
    const lines = [...rows.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, cells]) =>
        cells
          .toSorted((a, b) => a.col - b.col)
          .map((cell) => cell.text)
          .join("\t"),
      );
    const body = lines.join("\n").slice(0, Math.max(0, budget));
    budget -= body.length;
    return {
      blockId: sheet.sheetId,
      kind: "table",
      text: body.length > 0 ? `${sheet.name}\n${body}` : sheet.name,
    };
  });
};

/**
 * Inspects a raw Yjs update of a workbook without building a `Y.Doc`:
 * `null` when the bytes are not a Yjs update, else whether it is empty and
 * the lowest stored format that reads it. A workbook format newer than the
 * first announces itself by setting the `workbook` map's `formatVersion`,
 * so an app that knows an older one turns read-only before it gets the
 * update.
 */
export const inspectWorkbookUpdateFormat = (
  update: Uint8Array,
): { readonly empty: boolean; readonly requiredFormatVersion: number } | null => {
  try {
    const decoded = Y.decodeUpdate(update);
    let requiredFormatVersion: number = docStartFormatVersion;
    for (const struct of decoded.structs) {
      // A decoded update names a root parent by its name, which Yjs types as a type.
      const parent: unknown = struct instanceof Y.Item ? struct.parent : null;
      if (
        struct instanceof Y.Item &&
        parent === workbookRootNames.meta &&
        struct.parentSub === workbookFormatVersionKey &&
        struct.content instanceof Y.ContentAny
      ) {
        const version: unknown = struct.content.getContent()[0];
        if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
          return null;
        }
        requiredFormatVersion = Math.max(requiredFormatVersion, version);
      }
    }
    return {
      empty: decoded.structs.length === 0 && decoded.ds.clients.size === 0,
      requiredFormatVersion,
    };
  } catch {
    return null;
  }
};
