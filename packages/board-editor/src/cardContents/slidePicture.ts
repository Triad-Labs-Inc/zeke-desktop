import {
  collectReferencedSlideAssetIds,
  renderStudioSlideSvg,
  studioSlideHeight,
  type StudioSlideResolvedAsset,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { studioSlidesDrawnCharts } from "@zeke/shared/studioSlidesCharts";
import type { BoardCardPart } from "@zeke/doc-format/whiteboardCardParts";
import type { BoardCardPicture } from "../cards.ts";

/**
 * A deck's slide drawn small for a whiteboard's card, by the SVG drawing
 * that exports use. An SVG shown as a picture loads nothing of its own, so
 * its pictures and the app's one bundled slide font are put inside it.
 */

export type SlidePart = Extract<BoardCardPart, { kind: "slide" }>;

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
  fontUrl: string,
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
  const font = `<style>@font-face{font-family:"Manrope Variable";font-weight:200 800;src:url(${fontUrl})}</style>`;
  return svg.replace(/^(<svg[^>]*>)/, `$1${font}`);
};

/** The pictures a slide shows, its background's among them. */
export const slidePictureIds = ({ slide, theme }: Pick<SlidePart, "slide" | "theme">) =>
  collectReferencedSlideAssetIds({
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme,
    slides: [slide],
  });

export interface SlidePictureOptions {
  /** A `data:` address of the slides' font: only the letters a small card can be expected to need. */
  readonly fontUrl: string;
  /** One of the deck's own pictures; `undefined` leaves it out. */
  readonly readPicture: (imageId: string) => Promise<StudioSlideResolvedAsset | undefined>;
}

export const drawSlidePicture = async (
  part: SlidePart,
  { fontUrl, readPicture }: SlidePictureOptions,
): Promise<BoardCardPicture> => {
  const resolved: Record<string, StudioSlideResolvedAsset> = {};
  // One at a time: together they could be hundreds of megabytes.
  for (const imageId of slidePictureIds(part)) {
    const asset = await readPicture(imageId);
    const small = asset === undefined ? null : await shrunk(asset);
    if (small !== null) resolved[imageId] = small;
  }
  const image = await imageFrom(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(slideSvg(part, resolved, fontUrl))}`,
  );
  return { image, width: studioSlideWidth, height: studioSlideHeight };
};
