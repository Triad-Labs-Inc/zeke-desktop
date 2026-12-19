/**
 * A Space deck's Yjs reader and writer alone, for code without the DOM's
 * types (the desktop's main process): `deck.ts` also exports the server's
 * projection (`deckReading.ts`), which shares the prose reader's types and
 * with them the DOM's.
 */
import { randomUuid } from "./randomUuid.ts";

export { deckFromYjsUpdate, deckToYjsUpdate, writeDeckToYDoc } from "./deckYjs.ts";
export { deckFormatVersionKey, deckRootNames } from "./deckYjsLayout.ts";
export { readDeckFromYDoc } from "./deckYjsRead.ts";
export {
  collectDeckImageIdsFromYjsUpdate,
  rewriteDeckImageIdsInYjsUpdate,
} from "./deckMediaYjs.ts";
export {
  applyDeckCommentAnchorToYDoc,
  type DeckCommentAnchorBytes,
  deckCommentAnchorFor,
  type DeckCommentAnchorPlace,
  type DeckCommentTarget,
  deckCommentTextRange,
  readDeckCommentAnchors,
  stripDeckCommentAnchorsFromYjsUpdate,
} from "./deckCommentAnchors.ts";

/** A Space deck's slide id: random, so two people adding a slide at once never pick the same. */
export const newSpaceSlideId = (): string => `slide-${randomUuid()}`;
