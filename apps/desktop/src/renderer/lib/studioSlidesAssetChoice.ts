import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";

export interface StudioSlidesAssetChoice {
  /** Every picture the deck could declare, oldest first. */
  readonly known: ReadonlyArray<string>;
  /** The pictures the saved deck shows; always declared. */
  readonly shown: ReadonlySet<string>;
  /** Pictures kept while the document has room, such as ones undo may bring back. */
  readonly wanted: ReadonlySet<string>;
  /** How many more, the newest, to keep though nothing shows or wants them. */
  readonly spare: number;
}

/**
 * The pictures a save of a deck declares, oldest first: every one it shows,
 * then the newest wanted and spare ones while the document holds fewer than
 * `studioMaxDocumentAssets`.
 */
export const chooseDeclaredAssets = ({
  known,
  shown,
  wanted,
  spare,
}: StudioSlidesAssetChoice): ReadonlyArray<string> => {
  const keep = new Set(known.filter((id) => shown.has(id)));
  let spareLeft = spare;
  for (const id of known.toReversed()) {
    if (keep.size >= studioMaxDocumentAssets) {
      break;
    }
    if (keep.has(id)) {
      continue;
    }
    if (wanted.has(id)) {
      keep.add(id);
    } else if (spareLeft > 0) {
      keep.add(id);
      spareLeft -= 1;
    }
  }
  return known.filter((id) => keep.has(id));
};
