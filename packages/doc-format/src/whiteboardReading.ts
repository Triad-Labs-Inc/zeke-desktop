import { docKindFormatVersions } from "@zeke/shared/docRules";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import type { ExtractedDocBlock } from "./docReading.ts";
import { whiteboardRootNames } from "./whiteboardYjsLayout.ts";
import type { Whiteboard } from "./whiteboardYjsRead.ts";
import { inspectFormatMarkedYjsUpdate, type YjsUpdateFormat } from "./yjsUpdateFormat.ts";

/**
 * The most characters of a whiteboard's readable copy kept for search, over
 * all its items together: every character is a `doc_blocks` row to rewrite.
 */
export const whiteboardSearchTextMaxLength = 100_000;

/**
 * Whether so little of `board` reads that the reading is what broke, not the
 * board: none of its entries, or fewer than a fifth of ten or more. A few
 * unknown items of a newer app are normal, and a cleared board has none.
 */
const hardlyReads = ({ items, unreadable }: Whiteboard): boolean => {
  const entries = items.length + unreadable;
  return unreadable > 0 && (items.length === 0 || (entries >= 10 && items.length < entries / 5));
};

/**
 * The readable copy of `board` for search: one block per item with text,
 * keyed by its item id, back to front so a new item only adds a row at the
 * end. A frame's title is a heading. A card adds nothing: search would
 * show its content to people who may not open what it shows. Text past
 * {@link whiteboardSearchTextMaxLength} characters is left out.
 *
 * `null` when the board holds entries and hardly any read
 * ({@link hardlyReads}): a near-empty copy would wipe what search holds, and
 * the shrink guard does not cover boards (`isDocShrinkBlocked` in
 * `packages/db`).
 */
export const extractWhiteboardBlocks = (
  board: Whiteboard,
): ReadonlyArray<ExtractedDocBlock> | null => {
  if (hardlyReads(board)) return null;
  const blocks: Array<ExtractedDocBlock> = [];
  let budget = whiteboardSearchTextMaxLength;
  for (const item of board.items) {
    if (!("text" in item) || item.text.trim() === "") continue;
    const text = keepWholeCharacters(item.text.trim(), budget);
    // Nothing left, or one unit where the next character needs two.
    if (text === "") break;
    budget -= text.length;
    blocks.push({
      blockId: item.id,
      kind: item.type === "frame" ? "heading2" : "paragraph",
      position: blocks.length,
      text,
    });
  }
  return blocks;
};

/**
 * Inspects a raw Yjs update of a whiteboard ({@link inspectFormatMarkedYjsUpdate}):
 * a whiteboard format newer than the first sets the `whiteboard` map's
 * `formatVersion.<n>` (`whiteboardFormatVersionKey`).
 */
export const inspectWhiteboardUpdateFormat = (update: Uint8Array): YjsUpdateFormat | null =>
  inspectFormatMarkedYjsUpdate(update, whiteboardRootNames.meta, docKindFormatVersions.whiteboard);
