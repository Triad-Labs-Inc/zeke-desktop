/**
 * A Space workbook's Yjs layout, kept out of the package's main entry: the
 * phone's doc editor bundles that entry and has no use for workbooks.
 */
export {
  idRefsToSheetNames,
  isWorkbookFormulaInput,
  sheetNamesToIdRefs,
  type WorkbookSheetName,
} from "./workbookFormulas.ts";
export {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  workbookCellKey,
  workbookCellProperties,
  workbookCellsMapName,
  workbookFormatVersionKey,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookSheetMapName,
  workbookToYjsUpdate,
  writeWorkbookToYDoc,
  type WorkbookCellProperty,
} from "./workbookYjs.ts";
export {
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  type WorkbookBlock,
  workbookSearchTextMaxLength,
} from "./workbookReading.ts";
