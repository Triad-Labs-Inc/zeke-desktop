import { readDocImageUrl } from "@zeke/shared/docImageRules";
import type { StudioSlideResolvedAsset, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { type DeckPlace, type DeckZekeApi, deckNotExported } from "../../deckIpc.ts";
import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import type { SlidesOutput } from "./slidesOutput.ts";
import { createWindowSlidesOutput } from "./windowSlidesOutput.ts";

/**
 * Presenter view and export for a Space deck (`SlidesOutput`), from the
 * deck as this window's copy reads it now, online or not.
 *
 * Its pictures are the doc's images, which the editor draws from their
 * doc image addresses (`zeke-file://doc-image/…`). Presenter view's
 * windows take only data URLs (`presenterRequests.ts`), so main reads
 * those images' bytes first (`readDeckPictures`); one it cannot read
 * shows as unavailable there. Export sends only the deck: main reads its
 * pictures itself (`DeckExport.ts`).
 */

/** Doc image addresses of `place` among `assets` swapped for main's data URLs; others kept. */
export const presentableDeckAssets = async (
  zeke: Pick<DeckZekeApi, "readDeckPictures">,
  place: DeckPlace,
  assets: Readonly<Record<string, StudioSlideResolvedAsset>>,
): Promise<Readonly<Record<string, StudioSlideResolvedAsset>>> => {
  const kept: Record<string, StudioSlideResolvedAsset> = {};
  const imageIds: Array<string> = [];
  for (const [assetId, asset] of Object.entries(assets)) {
    if (asset.dataUrl.startsWith("data:")) {
      kept[assetId] = asset;
      continue;
    }
    const image = readDocImageUrl(asset.dataUrl);
    // Only this doc's own images, by the id the deck names them with.
    if (
      image?.accountId === place.accountId &&
      image.workspaceId === place.workspaceId &&
      image.docId === place.docId &&
      image.imageId === assetId
    ) {
      imageIds.push(assetId);
    }
  }
  if (imageIds.length === 0) return kept;
  const read = await zeke.readDeckPictures({ ...place, imageIds }).catch(() => ({}));
  return { ...read, ...kept };
};

export const makeSpaceDeckOutput = (options: {
  readonly zeke: DeckZekeApi;
  /** The window's presenter view calls, if it has them. */
  readonly presenter: SlidesPresenterZekeApi | undefined;
  readonly place: DeckPlace;
  /** The deck's name now, for the file. */
  readonly title: () => string;
  /** The deck as the window's copy reads it now. */
  readonly readDeck: () => StudioSlidesDeck;
}): SlidesOutput => {
  const { zeke, presenter, place } = options;
  return createWindowSlidesOutput({
    presenter:
      presenter === undefined
        ? undefined
        : {
            isPresenterViewOffered: () => presenter.isPresenterViewOffered(),
            onPresenterViewOfferedChanged: (listener) =>
              presenter.onPresenterViewOfferedChanged(listener),
            startPresenterView: async (request) =>
              presenter.startPresenterView({
                ...request,
                resolvedAssets: await presentableDeckAssets(zeke, place, request.resolvedAssets),
              }),
            endPresenterView: (presentationId) => presenter.endPresenterView(presentationId),
            onPresenterViewEnded: (listener) => presenter.onPresenterViewEnded(listener),
          },
    exportDeck: async (format) => {
      const answer = await zeke
        .exportDeckCopy({
          ...place,
          deck: options.readDeck(),
          title: options.title(),
          format,
        })
        .catch(() => ({ status: "error", message: deckNotExported }) as const);
      if (answer.status === "error") return { ok: false, message: answer.message };
      const { exportId, fileName, folderName, warnings } = answer;
      return {
        ok: true,
        fileName,
        folderName,
        ...(warnings.length === 0 ? {} : { leftOut: warnings.join(" ") }),
        show: () => {
          void zeke.showDeckExport(exportId).catch(() => false);
        },
      };
    },
  });
};
