import {
  collectReferencedSlideAssetIds,
  detectFileKind,
  fileContentTypes,
  type StudioDocumentEnvelope,
  type StudioScope,
  studioMaxSlideImageBytes,
  type StudioSlidesDeck,
} from "@zeke/shared";
import type { Effect } from "effect";
import type { StudioResolvedPreviewAsset } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { resolveDeclaredLibraryImages } from "./studioLibraryImages.ts";

/**
 * Single secure, magic-byte-sniffed, byte-budgeted raster asset resolver
 * shared by Slides live preview (`studioPreviewReader.ts`) and Slides PDF/PPTX
 * export (`studioSlidesHandler.ts`).
 *
 * Security invariants:
 * - Only resolves assets declared in `envelope.assets`. Export takes only those
 *   the validated `deck` uses; the live preview also takes declared ones the
 *   deck no longer uses, after those it does, so a picture cut and pasted back
 *   shows at once.
 * - Every `libraryFileId` is strictly scoped to Main's authoritative
 *   `(accountId, workspaceId)` and verified via `resolveContainedLibraryFile`
 *   + `O_NOFOLLOW`.
 * - Sniffs actual file magic bytes (`detectFileKind` -> PNG/JPEG/GIF/WebP)
 *   instead of trusting metadata MIME types, rejecting disguised SVG/HTML/etc.
 */

export const studioMaxSlidesAssetPreviewBytes = studioMaxSlideImageBytes;
export const studioMaxSlidesTotalAssetsPreviewBytes = 24 * 1024 * 1024;
/**
 * Of that, what pictures the deck no longer shows may take: enough for the few
 * just cut. One left out loads when the editor reads the deck again after a
 * save shows it.
 */
export const studioMaxSlidesUnusedAssetsPreviewBytes = 4 * 1024 * 1024;

export const resolveStudioSlidesAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly envelope: Pick<StudioDocumentEnvelope, "assets">;
  readonly deck: StudioSlidesDeck;
  /** "used": only the deck's pictures, as exports need. "declared": the rest after them, as the editor may paste them back. */
  readonly include: "used" | "declared";
  /** Told each declared picture whose library file this scope cannot find. */
  readonly onUnavailable?: (assetId: string) => void;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<Readonly<Record<string, StudioResolvedPreviewAsset>>> =>
  resolveDeclaredLibraryImages({
    ...args,
    referencedAssetIds: collectReferencedSlideAssetIds(args.deck),
    budget: {
      perAssetBytes: studioMaxSlidesAssetPreviewBytes,
      totalBytes: studioMaxSlidesTotalAssetsPreviewBytes,
      unusedBytes: studioMaxSlidesUnusedAssetsPreviewBytes,
    },
    mimeTypeOf: (bytes) => {
      const kind = detectFileKind(bytes);
      return kind === null ? null : fileContentTypes[kind];
    },
  });
