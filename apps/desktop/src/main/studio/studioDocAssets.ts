import type { StudioDocumentEnvelope, StudioScope } from "@zeke/shared";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import type { Effect } from "effect";
import type { StudioResolvedPreviewAsset } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { checkDocImage } from "./studioDocImages.ts";
import { resolveDeclaredLibraryImages } from "./studioLibraryImages.ts";

/**
 * A private doc's images for the editor: each declared asset's library
 * file read in Main's scope (`resolveContainedLibraryFile`, `O_NOFOLLOW`)
 * and sent as a `data:` URL, only when its bytes are a PNG, JPEG, GIF or
 * WebP a doc takes (`checkDocImage`). The window never reads a file or
 * the network for one.
 */

export const studioMaxDocTotalImagesPreviewBytes = 32 * 1024 * 1024;
export const studioMaxDocUnusedImagesPreviewBytes = 4 * 1024 * 1024;

export const resolveStudioDocAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly envelope: Pick<StudioDocumentEnvelope, "assets">;
  /** The asset ids the doc's image blocks name. */
  readonly shownAssetIds: ReadonlySet<string>;
  readonly onUnavailable?: (assetId: string) => void;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<Readonly<Record<string, StudioResolvedPreviewAsset>>> =>
  resolveDeclaredLibraryImages({
    ...args,
    referencedAssetIds: args.shownAssetIds,
    include: "declared",
    budget: {
      perAssetBytes: docImageMaxBytes,
      totalBytes: studioMaxDocTotalImagesPreviewBytes,
      unusedBytes: studioMaxDocUnusedImagesPreviewBytes,
    },
    mimeTypeOf: (bytes) => checkDocImage(bytes)?.mimeType ?? null,
  });
