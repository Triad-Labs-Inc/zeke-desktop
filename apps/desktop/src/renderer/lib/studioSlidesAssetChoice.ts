import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";

export interface StudioSlidesAssetChoice {
  /** Every picture the deck could declare, oldest first. */
  readonly known: ReadonlyArray<string>;
  /** The pictures the saved deck shows; always declared. */
  readonly shown: ReadonlySet<string>;
  /**
   * The pictures it may keep though nothing shows them: ones the document
   * declares or the session has just taken. Any other is declared only once
   * shown, so a picture whose library file is gone never stops a save that
   * does not show it.
   */
  readonly keepable: ReadonlySet<string>;
  /** Kept pictures to keep first, such as ones undo may bring back. */
  readonly wanted: ReadonlySet<string>;
  /** How many more keepable ones, the newest, to keep though nothing wants them. */
  readonly spare: number;
}

/**
 * The pictures a save of a deck declares, oldest first: every one it shows,
 * then while the document holds fewer than `studioMaxDocumentAssets` the
 * newest wanted ones, then the newest `spare` others it may keep.
 */
export const chooseDeclaredAssets = ({
  known,
  shown,
  keepable,
  wanted,
  spare,
}: StudioSlidesAssetChoice): ReadonlyArray<string> => {
  const keep = new Set(known.filter((id) => shown.has(id)));
  const newestFirst = known.filter((id) => keepable.has(id) && !keep.has(id)).toReversed();
  for (const id of newestFirst) {
    if (keep.size >= studioMaxDocumentAssets) break;
    if (wanted.has(id)) keep.add(id);
  }
  let spareLeft = spare;
  for (const id of newestFirst) {
    if (keep.size >= studioMaxDocumentAssets || spareLeft === 0) break;
    if (!keep.has(id)) {
      keep.add(id);
      spareLeft -= 1;
    }
  }
  return known.filter((id) => keep.has(id));
};
