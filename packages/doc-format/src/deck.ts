/**
 * A Space deck's Yjs layout, kept out of the package's main entry: the
 * phone's doc editor bundles that entry and has no use for decks.
 */
export { deckFromYjsUpdate, deckToYjsUpdate, writeDeckToYDoc } from "./deckYjs.ts";
export { deckFormatVersionKey, deckRootNames } from "./deckYjsLayout.ts";
export { readDeckFromYDoc } from "./deckYjsRead.ts";
export {
  deckSearchTextMaxLength,
  extractDeckBlocks,
  inspectDeckUpdateFormat,
} from "./deckReading.ts";
export {
  collectDeckImageIdsFromYjsUpdate,
  rewriteDeckImageIdsInYjsUpdate,
} from "./deckMediaYjs.ts";
export {
  applyDeckCommentAnchorToYDoc,
  type DeckCommentAnchorBytes,
  type DeckCommentAnchorPlace,
  deckCommentAnchorsRootName,
  deckCommentTextRange,
  isDeckCommentAnchorId,
  readDeckCommentAnchors,
  stripDeckCommentAnchorsFromYjsUpdate,
} from "./deckCommentAnchors.ts";
