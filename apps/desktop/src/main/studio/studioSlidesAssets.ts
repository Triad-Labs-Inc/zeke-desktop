import {
  collectReferencedSlideAssetIds,
  detectFileKind,
  fileContentTypes,
  isSafeDocumentId,
  isSafeLibraryAssetFileId,
  type StudioDocumentEnvelope,
  type StudioScope,
  type StudioSlidesDeck,
} from "@zeke/shared";
import { Effect } from "effect";
import type { StudioResolvedPreviewAsset } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";

/**
 * Single secure, magic-byte-sniffed, byte-budgeted raster asset resolver
 * shared by Slides live preview (`studioPreviewReader.ts`) and Slides PDF/PPTX
 * export (`studioSlidesHandler.ts`).
 *
 * Security invariants:
 * - Only resolves assets declared in `envelope.assets` AND actively referenced
 *   by the validated `deck`.
 * - Every `libraryFileId` is strictly scoped to Main's authoritative
 *   `(accountId, workspaceId)` and verified via `resolveContainedLibraryFile`
 *   + `O_NOFOLLOW`.
 * - Sniffs actual file magic bytes (`detectFileKind` -> PNG/JPEG/GIF/WebP)
 *   instead of trusting metadata MIME types, rejecting disguised SVG/HTML/etc.
 */

export const studioMaxSlidesAssetPreviewBytes = 8 * 1024 * 1024;
export const studioMaxSlidesTotalAssetsPreviewBytes = 24 * 1024 * 1024;

export const resolveStudioSlidesAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly envelope: Pick<StudioDocumentEnvelope, "assets">;
  readonly deck: StudioSlidesDeck;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<Readonly<Record<string, StudioResolvedPreviewAsset>>> =>
  Effect.gen(function* () {
    const { store, directories, scope, envelope, deck, onStoreError } = args;
    const referencedAssetIds = collectReferencedSlideAssetIds(deck);
    const resolvedAssets: Record<string, StudioResolvedPreviewAsset> = {};
    const seenAssetIds = new Set<string>();
    let totalAssetBytes = 0;

    for (const asset of envelope.assets) {
      if (
        !isSafeDocumentId(asset.assetId) ||
        seenAssetIds.has(asset.assetId) ||
        !referencedAssetIds.has(asset.assetId) ||
        !isSafeLibraryAssetFileId(asset.libraryFileId)
      ) {
        continue;
      }
      seenAssetIds.add(asset.assetId);
      const remainingBudget = studioMaxSlidesTotalAssetsPreviewBytes - totalAssetBytes;
      if (remainingBudget <= 0) {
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
        continue;
      }
      const perAssetMax = Math.min(studioMaxSlidesAssetPreviewBytes, remainingBudget);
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
      const detectedKind = detectFileKind(assetRead.bytes);
      if (detectedKind === null) {
        continue;
      }
      const detectedMime = fileContentTypes[detectedKind];
      totalAssetBytes += assetRead.bytes.byteLength;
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
