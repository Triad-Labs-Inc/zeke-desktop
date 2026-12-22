import type { BoardCardPicture } from "@zeke/board-editor";
import manropeLatin from "@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2?inline";
import {
  collectReferencedSlideAssetIds,
  renderStudioSlideSvg,
  studioSlideHeight,
  type StudioSlideResolvedAsset,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { studioSlidesDrawnCharts } from "@zeke/shared/studioSlidesCharts";
import type { BoardCardPart } from "../../whiteboardIpc.ts";
import type { DeckPicturesRequest, DeckZekeApi } from "../../deckIpc.ts";

/**
 * A deck's slide drawn small for a whiteboard's card, by the SVG drawing
 * that exports use. An SVG shown as a picture loads nothing of its own, so
 * its pictures and the app's one bundled slide font are put inside it.
 */

type SlidePart = Extract<BoardCardPart, { kind: "slide" }>;

/** Only the letters a small card can be expected to need; others fall back as in an export. */
const slideFont = `<style>@font-face{font-family:"Manrope Variable";font-weight:200 800;src:url(${manropeLatin})}</style>`;

const imageFrom = async (address: string): Promise<HTMLImageElement> => {
  const image = new Image();
  image.src = address;
  await image.decode();
  return image;
};

/** `asset` no larger than a slide shows it: a photo can be many megabytes. */
const shrunk = async (
  asset: StudioSlideResolvedAsset,
): Promise<StudioSlideResolvedAsset | null> => {
  const image = await imageFrom(asset.dataUrl).catch(() => null);
  if (image === null) return null;
  const scale = Math.min(
    1,
    studioSlideWidth / image.naturalWidth,
    studioSlideHeight / image.naturalHeight,
  );
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL("image/webp", 0.85), mimeType: "image/webp" };
};

/** The slide's SVG with `resolvedAssets` in it. Without speaker notes, which `slide` does not have. */
export const slideSvg = (
  { slide, theme, number }: SlidePart,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
): string => {
  const deck = {
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme,
    slides: [slide],
  } as const;
  const svg = renderStudioSlideSvg({
    slide,
    theme,
    charts: studioSlidesDrawnCharts(deck, []),
    resolvedAssets,
    slideIndex: number - 1,
  });
  return svg.replace(/^(<svg[^>]*>)/, `$1${slideFont}`);
};

export const drawBoardSlide = async (
  zeke: Pick<DeckZekeApi, "readDeckPictures">,
  place: Omit<DeckPicturesRequest, "imageIds">,
  part: SlidePart,
): Promise<BoardCardPicture> => {
  const { slide, theme } = part;
  const pictures = collectReferencedSlideAssetIds({
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme,
    slides: [slide],
  });
  const resolved: Record<string, StudioSlideResolvedAsset> = {};
  // One at a time: together they could be hundreds of megabytes.
  for (const imageId of pictures) {
    const read = await zeke.readDeckPictures({ ...place, imageIds: [imageId] });
    const asset = read[imageId];
    const small = asset === undefined ? null : await shrunk(asset);
    if (small !== null) resolved[imageId] = small;
  }
  const image = await imageFrom(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(slideSvg(part, resolved))}`,
  );
  return { image, width: studioSlideWidth, height: studioSlideHeight };
};
