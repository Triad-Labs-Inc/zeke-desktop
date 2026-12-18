/**
 * A Space workbook's Yjs layout, kept out of the package's main entry: the
 * phone's doc editor bundles that entry and has no use for workbooks.
 */
export {
  idRefsToSheetNames,
  sheetNamesToIdRefs,
  type WorkbookSheetName,
} from "./workbookFormulas.ts";
export {
  applyUntrustedWorkbookPatchOpsToYDoc,
  applyWorkbookPatchOpsToYDoc,
  workbookFromYjsUpdate,
  workbookToYjsUpdate,
  writeWorkbookToYDoc,
} from "./workbookYjs.ts";
export { workbookFormatVersionKey, workbookRootNames } from "./workbookYjsLayout.ts";
export { readWorkbookFromYDoc } from "./workbookYjsRead.ts";
export {
  applyWorkbookCommentAnchorToYDoc,
  readWorkbookCommentAnchors,
  stripWorkbookCommentAnchorsFromYjsUpdate,
  workbookCommentAnchorFor,
  type WorkbookCommentAnchorCells,
  type WorkbookCommentAnchorPlace,
} from "./workbookCommentAnchors.ts";
export {
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  workbookSearchTextMaxLength,
} from "./workbookReading.ts";
