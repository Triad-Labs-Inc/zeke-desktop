import type { StudioDocumentAssetRef } from "@zeke/shared/studioDocumentContracts";
import type { StudioSlideResolvedAsset } from "@zeke/shared/studioSlides";
import {
  chooseDeclaredAssets,
  fitAssetChangesToPatch,
  requiredAssetOps,
  studioMaxAssetOpsPerSave,
} from "./studioSlidesAssetChoice.ts";

/** How many declared pictures nothing shows or may bring back a save still declares, the newest. */
export const keptUnusedAssets = 16;

/** How many taken pictures that no save has declared and no slide shows keep their previews, the newest. */
export const keptTakenPreviews = 16;

/** The pictures a save declares and the declared ones it removes. */
export interface StudioSlidesAssetChanges {
  readonly declare: ReadonlyArray<StudioDocumentAssetRef>;
  readonly remove: ReadonlyArray<string>;
}

/** What a save's deck needs of its pictures. */
export interface StudioSlidesSavePictures {
  /** The pictures the saved deck shows. */
  readonly shown: ReadonlySet<string>;
  /** The pictures the undo history may bring back. */
  readonly history: ReadonlySet<string>;
}

/**
 * The slides session's picture bookkeeping: which pictures the document
 * declares, every picture it may show, the previews of the ones it took, and
 * the declarations and removals each save carries.
 */
export interface StudioSlidesSessionAssets {
  /** Every picture the deck may show; a new set only when one is added. */
  readonly pictureIds: () => ReadonlySet<string>;
  /**
   * The previews of pictures this session took: declared ones, ones the
   * deck shows, and the newest `keptTakenPreviews` others, trimmed when a
   * save succeeds.
   */
  readonly previews: () => Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** A picture the session copied into the library; the first save that shows it declares it. */
  readonly take: (asset: StudioDocumentAssetRef, preview: StudioSlideResolvedAsset) => void;
  /** The picture changes a save of a deck sends; `commitSave` once that save succeeds. */
  readonly planSave: (pictures: StudioSlidesSavePictures) => StudioSlidesAssetChanges;
  /**
   * Whether an edit from a deck showing `before` to one showing `after` keeps
   * the next save within one patch: its picture operations fit, or it needs
   * no more of them than before. While a save is in flight, a picture its
   * deck does not show counts as one main may drop, so whatever main answers,
   * the next save still fits.
   */
  readonly fitsOneSave: (after: ReadonlySet<string>, before: ReadonlySet<string>) => boolean;
  /**
   * The last planned save succeeded and declares `saved`: main may have
   * dropped a picture whose library file is gone that nothing shows. `shown`
   * is what the session's deck shows now, which may be newer than the save.
   */
  readonly commitSave: (
    saved: ReadonlyArray<StudioDocumentAssetRef>,
    shown: ReadonlySet<string>,
  ) => void;
  /** The last planned save failed; the document still declares what it did. */
  readonly cancelSave: () => void;
  /** The session now starts from a version that declares these pictures. */
  readonly adopt: (assets: ReadonlyArray<StudioDocumentAssetRef>) => void;
  /**
   * The declared pictures whose library file is gone; main drops them once
   * unshown. Their previews go, so they show as unavailable. Whether any
   * preview went.
   */
  readonly markUnavailable: (assetIds: ReadonlyArray<string>) => boolean;
}

/** A version's asset ids once each; a repeated id would be removed twice and fail every save. */
const uniqueIds = (assets: ReadonlyArray<StudioDocumentAssetRef>): ReadonlyArray<string> => [
  ...new Set(assets.map((asset) => asset.assetId)),
];

export const createStudioSlidesSessionAssets = (
  opened: ReadonlyArray<StudioDocumentAssetRef>,
): StudioSlidesSessionAssets => {
  let previews: Readonly<Record<string, StudioSlideResolvedAsset>> = {};
  /** Keeps the previews `keep` accepts; whether any went. */
  const keepPreviewsWhere = (keep: (id: string) => boolean): boolean => {
    if (Object.keys(previews).every(keep)) return false;
    previews = Object.fromEntries(Object.entries(previews).filter(([id]) => keep(id)));
    return true;
  };
  // The pictures the base version declares, and every picture any version
  // seen here declared or this session took, in the order first seen, each with the
  // file the latest version gave it. Known ones are kept for good, so one a
  // save removed can be declared again when undo or a paste brings it back.
  let declaredIds: ReadonlyArray<string> = uniqueIds(opened);
  const knownAssets = new Map<string, StudioDocumentAssetRef>();
  let pictureIds: ReadonlySet<string> = new Set();
  const remember = (assets: ReadonlyArray<StudioDocumentAssetRef>) => {
    let added = false;
    for (const asset of assets) {
      const known = knownAssets.get(asset.assetId);
      if (
        known !== undefined &&
        known.libraryFileId === asset.libraryFileId &&
        known.mimeType === asset.mimeType
      ) {
        continue;
      }
      if (known === undefined) {
        added = true;
      } else {
        // A preview of a picture another writer pointed at another file is stale.
        keepPreviewsWhere((id) => id !== asset.assetId);
      }
      knownAssets.set(asset.assetId, asset);
    }
    if (added) pictureIds = new Set(knownAssets.keys());
  };
  remember(opened);
  // Pictures taken that no save has declared, oldest first. Main refuses to
  // newly declare an unshown picture whose file is gone, and a taken
  // picture's file may be gone by the next save, so only a save that shows
  // one declares it.
  const takenUndeclared = new Set<string>();
  // Forgets the oldest taken pictures past `keptTakenPreviews`, never one
  // the deck shows, so their previews can go.
  const forgetOldTaken = (shown: ReadonlySet<string>) => {
    let extra = takenUndeclared.size - keptTakenPreviews;
    for (const id of [...takenUndeclared]) {
      if (extra <= 0) break;
      if (shown.has(id)) continue;
      takenUndeclared.delete(id);
      extra -= 1;
    }
  };
  // The pictures another writer's version declared that ours did not; kept
  // while there is room until the next such version, as an agent may declare
  // a picture in one patch and show it in a later one.
  let declaredByOthers: ReadonlySet<string> = new Set();
  let sentAssetIds: ReadonlyArray<string> = declaredIds;
  let unavailable: ReadonlySet<string> = new Set();
  const keepPreviewsOfDeclaredOrTaken = () => {
    const ids = new Set([...declaredIds, ...takenUndeclared]);
    keepPreviewsWhere((id) => ids.has(id));
  };
  // The pictures the deck of the save in flight shows, or null when no save
  // is in flight. Main may drop any other picture that save keeps declared,
  // as its library file may be gone without this session knowing.
  let sentShown: ReadonlySet<string> | null = null;
  // The most picture operations the next save of a deck showing these
  // pictures can need, counting as undeclared any a save in flight may
  // remove or main may drop. A dropped picture frees its room, so each costs
  // at most its own declaration. Never fewer than the real need, so an edit
  // this lets through always saves in one patch.
  const requiredOps = (shown: ReadonlySet<string>): number => {
    const sent = new Set(sentAssetIds);
    const declared = new Set(declaredIds.filter((id) => sent.has(id)));
    let mayBeDropped = 0;
    if (sentShown !== null) {
      for (const id of shown) {
        if (declared.has(id) && !sentShown.has(id)) mayBeDropped += 1;
      }
    }
    return (
      mayBeDropped +
      requiredAssetOps({
        declared,
        declaredCount: Math.max(declaredIds.length, sentAssetIds.length),
        shown,
      })
    );
  };

  return {
    pictureIds: () => pictureIds,
    previews: () => previews,

    take: (asset, preview) => {
      remember([asset]);
      takenUndeclared.add(asset.assetId);
      previews = { ...previews, [asset.assetId]: preview };
    },

    planSave: ({ shown, history }) => {
      sentShown = shown;
      const wasDeclared = new Set(declaredIds);
      const toKeep = new Set(
        chooseDeclaredAssets({
          known: [...knownAssets.keys()],
          shown,
          keepable: new Set(declaredIds.filter((id) => !unavailable.has(id))),
          wanted: new Set([...declaredByOthers, ...history]),
          spare: keptUnusedAssets,
        }),
      );
      const toDeclare = [...toKeep].filter((id) => !wasDeclared.has(id));
      const toRemove = [...knownAssets.keys()].filter(
        (id) => wasDeclared.has(id) && !toKeep.has(id),
      );
      // Main drops what is gone and unshown on its own; removing those first
      // makes room without letting go of a picture that still exists.
      const fitted = fitAssetChangesToPatch({
        declaredCount: declaredIds.length,
        declare: toDeclare,
        remove: [
          ...toRemove.filter((id) => unavailable.has(id)),
          ...toRemove.filter((id) => !unavailable.has(id)),
        ],
        shown,
      });
      const declaring = new Set(fitted.declare);
      const removing = new Set(fitted.remove);
      sentAssetIds = [...knownAssets.keys()].filter((id) =>
        wasDeclared.has(id) ? !removing.has(id) : declaring.has(id),
      );
      return {
        declare: fitted.declare.flatMap((id) => {
          const ref = knownAssets.get(id);
          return ref !== undefined ? [ref] : [];
        }),
        remove: fitted.remove,
      };
    },

    fitsOneSave: (after, before) => {
      const needed = requiredOps(after);
      return needed <= studioMaxAssetOpsPerSave || needed <= requiredOps(before);
    },

    cancelSave: () => {
      sentAssetIds = declaredIds;
      sentShown = null;
    },

    commitSave: (saved, shown) => {
      const savedIds = new Set(uniqueIds(saved));
      declaredIds = sentAssetIds.filter((id) => savedIds.has(id));
      sentShown = null;
      for (const id of declaredIds) takenUndeclared.delete(id);
      forgetOldTaken(shown);
      keepPreviewsOfDeclaredOrTaken();
    },

    adopt: (assets) => {
      const ours = new Set(declaredIds);
      declaredIds = uniqueIds(assets);
      declaredByOthers = new Set(declaredIds.filter((id) => !ours.has(id)));
      sentAssetIds = declaredIds;
      sentShown = null;
      remember(assets);
      keepPreviewsOfDeclaredOrTaken();
    },

    markUnavailable: (assetIds) => {
      unavailable = new Set(assetIds);
      return keepPreviewsWhere((id) => !unavailable.has(id));
    },
  };
};
