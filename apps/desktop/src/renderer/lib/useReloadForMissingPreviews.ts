import {
  collectReferencedSlideAssetIds,
  type StudioSlideResolvedAsset,
} from "@zeke/shared/studioSlides";
import { useEffect, useRef } from "react";
import type { StudioLibraryFileSlidesPreviewPayload } from "../../studioIpc.ts";

/**
 * A picture the saved deck shows without a preview, such as one too large
 * to load while nothing showed it and then pasted back, loads when the deck
 * is read again; each is asked for once, so one that cannot load never
 * repeats the read. Pictures missing when the deck opened are not asked for.
 */
export const useReloadForMissingPreviews = ({
  payload,
  addedImages,
  live,
  onRefreshLatest,
}: {
  readonly payload: StudioLibraryFileSlidesPreviewPayload;
  /** Previews the session holds for pictures it took. */
  readonly addedImages: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** Whether the payload is the latest version, which a read can refresh. */
  readonly live: boolean;
  readonly onRefreshLatest: () => Promise<void>;
}): void => {
  const askedForPreview = useRef<Set<string> | null>(null);
  useEffect(() => {
    const missing = [...collectReferencedSlideAssetIds(payload.deck)].filter(
      (id) => !Object.hasOwn(payload.resolvedAssets, id) && !Object.hasOwn(addedImages, id),
    );
    if (askedForPreview.current === null) {
      askedForPreview.current = new Set(missing);
      return;
    }
    const asked = askedForPreview.current;
    const fresh = missing.filter((id) => !asked.has(id));
    if (!live || fresh.length === 0) {
      return;
    }
    for (const id of fresh) asked.add(id);
    void onRefreshLatest();
  }, [payload, addedImages, live, onRefreshLatest]);
};
