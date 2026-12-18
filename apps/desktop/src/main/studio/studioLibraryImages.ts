import {
  isSafeDocumentId,
  isSafeLibraryAssetFileId,
  type StudioDocumentEnvelope,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type { StudioResolvedPreviewAsset } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";

/**
 * A document's declared pictures as `data:` URLs, the ones it shows
 * (`referencedAssetIds`) first: each read from its library file in `scope`
 * within `budget`, and typed by its own bytes (`mimeTypeOf`, `null` to
 * skip it). Shared by slides (`studioSlidesAssets.ts`) and prose docs
 * (`studioDocAssets.ts`).
 */
export const resolveDeclaredLibraryImages = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly envelope: Pick<StudioDocumentEnvelope, "assets">;
  readonly referencedAssetIds: ReadonlySet<string>;
  readonly include: "used" | "declared";
  readonly budget: {
    readonly perAssetBytes: number;
    readonly totalBytes: number;
    readonly unusedBytes: number;
  };
  readonly mimeTypeOf: (bytes: Uint8Array) => string | null;
  readonly onUnavailable?: (assetId: string) => void;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<Readonly<Record<string, StudioResolvedPreviewAsset>>> =>
  Effect.gen(function* () {
    const {
      store,
      directories,
      scope,
      envelope,
      referencedAssetIds,
      include,
      budget,
      mimeTypeOf,
      onUnavailable,
      onStoreError,
    } = args;
    const resolvedAssets: Record<string, StudioResolvedPreviewAsset> = {};
    const seenAssetIds = new Set<string>();
    let totalAssetBytes = 0;
    let unusedAssetBytes = 0;
    // Used pictures first, so ones the deck no longer shows never take their
    // budget; then unused ones newest first, as the editor keeps the newest.
    const ordered = [
      ...envelope.assets.filter((asset) => referencedAssetIds.has(asset.assetId)),
      ...(include === "declared"
        ? envelope.assets.filter((asset) => !referencedAssetIds.has(asset.assetId)).toReversed()
        : []),
    ];

    for (const asset of ordered) {
      if (
        !isSafeDocumentId(asset.assetId) ||
        seenAssetIds.has(asset.assetId) ||
        !isSafeLibraryAssetFileId(asset.libraryFileId)
      ) {
        continue;
      }
      seenAssetIds.add(asset.assetId);
      const used = referencedAssetIds.has(asset.assetId);
      const totalLeft = budget.totalBytes - totalAssetBytes;
      const remainingBudget = used
        ? totalLeft
        : Math.min(totalLeft, budget.unusedBytes - unusedAssetBytes);
      // Past the budget a picture is only looked up, never read, so one whose
      // file is gone is still reported and the editor stops declaring it.
      const overBudget = remainingBudget <= 0;
      if (overBudget && onUnavailable === undefined) {
        break;
      }
      const resolvedAsset = yield* resolveContainedLibraryFile({
        store,
        directories,
        scope,
        fileId: asset.libraryFileId,
        ...(onStoreError !== undefined ? { onStoreError } : {}),
      });
      if (!resolvedAsset.ok) {
        if (resolvedAsset.error === "not_found" || resolvedAsset.error === "invalid_request") {
          onUnavailable?.(asset.assetId);
        }
        continue;
      }
      if (overBudget) {
        continue;
      }
      const perAssetMax = Math.min(budget.perAssetBytes, remainingBudget);
      const assetRead = yield* Effect.promise(() =>
        readFileBytesNoFollowAsync(
          resolvedAsset.data.absolutePath,
          perAssetMax,
          directories.studioRoot,
        ),
      );
      if (!assetRead.ok) {
        continue;
      }
      // Sniff actual magic bytes instead of trusting stored metadata MIME types.
      const detectedMime = mimeTypeOf(assetRead.bytes);
      if (detectedMime === null) {
        continue;
      }
      totalAssetBytes += assetRead.bytes.byteLength;
      if (!used) {
        unusedAssetBytes += assetRead.bytes.byteLength;
      }
      const base64 = Buffer.from(assetRead.bytes).toString("base64");
      Object.defineProperty(resolvedAssets, asset.assetId, {
        value: {
          dataUrl: `data:${detectedMime};base64,${base64}`,
          mimeType: detectedMime,
        },
        enumerable: true,
        configurable: true,
        writable: false,
      });
    }

    return resolvedAssets;
  });
