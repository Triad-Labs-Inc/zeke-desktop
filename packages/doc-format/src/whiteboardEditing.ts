/**
 * A whiteboard's Yjs reader and writer alone, for code without the DOM's
 * types (the desktop's main process): `whiteboard.ts` also exports the
 * server's projection (`whiteboardReading.ts`), which shares the prose
 * reader's types and with them the DOM's.
 */
export {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  newWhiteboardItemId,
  type NewWhiteboardItem,
  rebuildWhiteboardYjsUpdate,
  reorderWhiteboardItems,
  setWhiteboardArrowEnd,
  setWhiteboardCardTarget,
  setWhiteboardItemBoxes,
  setWhiteboardLook,
  styleWhiteboardItems,
  whiteboardItemText,
  type WhiteboardStylePatch,
  whiteboardToYjsUpdate,
  whiteboardUndoScope,
  writeWhiteboardText,
} from "./whiteboardYjs.ts";
export { compareWhiteboardOrder, whiteboardOrderKeysBetween } from "./whiteboardOrder.ts";
export {
  packWhiteboardPoints,
  simplifyWhiteboardStroke,
  unpackWhiteboardPoints,
} from "./whiteboardPen.ts";
export {
  whiteboardFormatVersionKey,
  whiteboardLookKey,
  whiteboardRootNames,
} from "./whiteboardYjsLayout.ts";
export {
  readWhiteboardFromYDoc,
  readWhiteboardItem,
  type Whiteboard,
  whiteboardFromYjsUpdate,
} from "./whiteboardYjsRead.ts";
export {
  collectWhiteboardImageIdsFromYjsUpdate,
  rewriteWhiteboardImageIdsInYjsUpdate,
} from "./whiteboardMediaYjs.ts";
export {
  applyWhiteboardCommentAnchorToYDoc,
  readWhiteboardCommentAnchors,
  storedWhiteboardCommentPlaces,
  stripWhiteboardCommentAnchorsFromYjsUpdate,
  type WhiteboardCommentPlace,
} from "./whiteboardCommentAnchors.ts";
