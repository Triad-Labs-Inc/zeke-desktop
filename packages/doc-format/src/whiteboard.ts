/**
 * A whiteboard's Yjs layout, kept out of the package's main entry: the
 * phone's doc editor bundles that entry and has no use for whiteboards.
 */
export * from "./whiteboardEditing.ts";
export {
  extractWhiteboardBlocks,
  inspectWhiteboardUpdateFormat,
  whiteboardSearchTextMaxLength,
} from "./whiteboardReading.ts";
