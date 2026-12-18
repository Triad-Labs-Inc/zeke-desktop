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
 * repeats the read. A read that a newer version overtook, such as the
 * person's next save, may never answer, so a picture still missing from that
 * version is asked for again. An answer that brings a newer version, such as
 * an agent's, counts as overtaken too, so a picture costs at most one extra
 * read per version. Pictures missing when the deck opened are not asked for.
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
  // Pictures whose read answered, or that were missing at open.
  const asked = useRef<Set<string> | null>(null);
  // Pictures whose read is out, with the payload they were asked from.
  const waiting = useRef<{
    readonly ids: ReadonlySet<string>;
    readonly payload: StudioLibraryFileSlidesPreviewPayload;
  } | null>(null);
  useEffect(() => {
    const missing = [...collectReferencedSlideAssetIds(payload.deck)].filter(
      (id) => !Object.hasOwn(payload.resolvedAssets, id) && !Object.hasOwn(addedImages, id),
    );
    if (asked.current === null) {
      asked.current = new Set(missing);
      return;
    }
    const answered = asked.current;
    const out = waiting.current;
    if (out !== null && out.payload !== payload) {
      // Another read of the same version is the answer; a newer version overtook it.
      if (payload.versionId === out.payload.versionId) {
        for (const id of out.ids) answered.add(id);
      }
      waiting.current = null;
    }
    const fresh = missing.filter((id) => !answered.has(id) && !waiting.current?.ids.has(id));
    if (!live || fresh.length === 0) {
      return;
    }
    waiting.current = { ids: new Set([...(waiting.current?.ids ?? []), ...fresh]), payload };
    void onRefreshLatest();
  }, [payload, addedImages, live, onRefreshLatest]);
};
