/**
 * A Space workbook's Yjs reader and writer alone, for code without the
 * DOM's types (the desktop's main process): `workbook.ts` also exports the
 * server's projection (`workbookReading.ts`), which shares the prose
 * reader and with it the DOM's types.
 */
import { randomUuid } from "./randomUuid.ts";

export {
  formulaFitsAfterRenames,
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
export {
  workbookFormatVersionKey,
  workbookRootNames,
  workbookRootTypes,
} from "./workbookYjsLayout.ts";
export { readWorkbookFromYDoc } from "./workbookYjsRead.ts";
export {
  applyWorkbookCommentAnchorToYDoc,
  readWorkbookCommentAnchors,
  stripWorkbookCommentAnchorsFromYjsUpdate,
  workbookCommentAnchorFor,
  workbookCommentAnchorsChangedBy,
  type WorkbookCommentAnchorCells,
  type WorkbookCommentAnchorPlace,
} from "./workbookCommentAnchors.ts";

/** A Space workbook's new sheet id: random, so two people adding a sheet at once never pick the same. */
export const newSpaceSheetId = (): string => randomUuid();
