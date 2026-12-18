import { extractDeckBlocks } from "@zeke/doc-format/deck";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";

/**
 * A deck opened from a search hit opens at the slide the hit found. A
 * deck's searchable text is one block per slide (`extractDeckBlocks`),
 * and a doc hit carries the part of its best matching block around the
 * match (its excerpt), not the block's id: the slide is the first whose
 * text holds the excerpt, read the same way. The search page notes the
 * hit as it opens the deck ({@link rememberDeckSearchHit}); the deck's
 * page takes it once, as it opens ({@link takeDeckSearchHit}).
 */

// Set before the search page opens the doc, taken (and cleared) once as the
// deck's page mounts: at most one hit waits, and only for the deck it names.
let pending: { readonly docId: string; readonly excerpt: string } | null = null;

/** Notes the hit being opened; a hit on anything but a deck forgets the last. */
export const rememberDeckSearchHit = (hit: {
  readonly docId: string;
  readonly docKind?: string;
  readonly excerpt: string;
}): void => {
  pending =
    hit.docKind === "slides" && hit.excerpt.trim() !== ""
      ? { docId: hit.docId, excerpt: hit.excerpt }
      : null;
};

/** The excerpt of the hit that opened deck `docId`, once; `null` when it was not opened from one. */
export const takeDeckSearchHit = (docId: string): string | null => {
  const hit = pending;
  pending = null;
  return hit?.docId === docId ? hit.excerpt : null;
};

/** Text as search reads it here: whitespace as single spaces, any case, no ellipsis at either end. */
const searchable = (text: string) =>
  text
    .replace(/^[\s…]+|[\s…]+$/g, "")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();

/** The id of the first slide of `deck` whose text holds `excerpt`, or `undefined`. */
export const slideOfSearchExcerpt = (
  deck: StudioSlidesDeck,
  excerpt: string,
): string | undefined => {
  const wanted = searchable(excerpt);
  if (wanted === "") return undefined;
  return (
    extractDeckBlocks(deck).find((block) => searchable(block.text).includes(wanted))?.blockId ??
    undefined
  );
};
