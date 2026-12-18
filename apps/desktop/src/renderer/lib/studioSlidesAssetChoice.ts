import {
  studioMaxDocumentAssets,
  studioMaxDocumentPatchOps,
} from "@zeke/shared/studioDocumentContracts";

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
  /** Of the keepable pictures, ones to keep first, such as ones undo may bring back. */
  readonly wanted: ReadonlySet<string>;
  /** How many more keepable ones, the newest, to keep though nothing wants them. */
  readonly spare: number;
}

/**
 * The pictures a save of a deck declares, oldest first: every one it shows,
 * then while the document holds fewer than `studioMaxDocumentAssets` the
 * newest wanted ones it may keep, then the newest `spare` others.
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
  const ordered = [
    ...newestFirst.filter((id) => wanted.has(id)),
    ...newestFirst.filter((id) => !wanted.has(id)).slice(0, spare),
  ];
  for (const id of ordered) {
    if (keep.size >= studioMaxDocumentAssets) break;
    keep.add(id);
  }
  return known.filter((id) => keep.has(id));
};

/** The operations one save has for pictures, besides the deck's own replacement. */
export const studioMaxAssetOpsPerSave = studioMaxDocumentPatchOps - 1;

/** The removals a document declaring `declaredCount` pictures needs to declare `declaring` more. */
const removalsToDeclare = (declaredCount: number, declaring: number): number =>
  Math.max(0, declaredCount + declaring - studioMaxDocumentAssets);

/**
 * The fewest picture operations a save of a deck needs: a declaration for
 * each picture it shows that is not declared, and a removal for each of
 * those past the document's limit. Main drops a declared picture whose
 * library file is gone that the deck does not show, so none is needed for it.
 */
export const requiredAssetOps = ({
  declared,
  declaredCount,
  shown,
}: {
  readonly declared: ReadonlySet<string>;
  readonly declaredCount: number;
  readonly shown: ReadonlySet<string>;
}): number => {
  let undeclared = 0;
  for (const id of shown) {
    if (!declared.has(id)) undeclared += 1;
  }
  return undeclared + removalsToDeclare(declaredCount, undeclared);
};

export interface StudioSlidesAssetPatch {
  /** How many pictures the document declares before the save. */
  readonly declaredCount: number;
  /** The pictures to declare, oldest first. */
  readonly declare: ReadonlyArray<string>;
  /** The declared pictures to remove, the first removed first. */
  readonly remove: ReadonlyArray<string>;
  /** The pictures the saved deck shows; never left out. */
  readonly shown: ReadonlySet<string>;
}

/**
 * The part of a save's picture changes one patch holds, with the deck's own
 * replacement taking one of `studioMaxDocumentPatchOps` operations: every
 * picture the deck shows and the removals required to make room for them,
 * then the newest other pictures to declare that fit with their own required
 * removals, then the first other removals in the spare operations. A removal
 * left out waits for a later save.
 */
export const fitAssetChangesToPatch = ({
  declaredCount,
  declare,
  remove,
  shown,
}: StudioSlidesAssetPatch): { declare: ReadonlyArray<string>; remove: ReadonlyArray<string> } => {
  const opsLeft = studioMaxAssetOpsPerSave;
  const removalsFor = (declaring: number) => removalsToDeclare(declaredCount, declaring);
  const sent = new Set(declare.filter((id) => shown.has(id)));
  for (const id of declare.toReversed()) {
    if (sent.has(id)) continue;
    const declaring = sent.size + 1;
    if (declaring + removalsFor(declaring) > opsLeft) break;
    sent.add(id);
  }
  const removals = Math.min(remove.length, Math.max(removalsFor(sent.size), opsLeft - sent.size));
  return {
    declare: declare.filter((id) => sent.has(id)),
    remove: remove.slice(0, removals),
  };
};
