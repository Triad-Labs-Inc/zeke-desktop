import {
  isValidStudioChartHexColor,
  type StudioSlideFontFamily,
  type StudioSlideResolvedAsset,
  type StudioSlideTheme,
} from "@zeke/shared";

/** Pure unit, color, rotation, opacity, font, and XML text helpers for PPTX export. */

export const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const pxToIn = (px: number): number => Math.round((finiteOr(px, 0) / 96) * 10_000) / 10_000;

export const positivePxToIn = (px: number, minPx = 1): number =>
  pxToIn(Math.max(minPx, finiteOr(px, minPx)));

export const pxToPt = (px: number, minPt = 1): number =>
  Math.max(minPt, Math.round(finiteOr(px, minPt) * 0.75 * 100) / 100);

export const safeHex6 = (color: string | undefined, fallback = "111827"): string => {
  if (typeof color === "string" && isValidStudioChartHexColor(color)) {
    return color.slice(1).toUpperCase();
  }
  return fallback.replace(/^#/, "").toUpperCase();
};

export const safeRotation = (rotation: number | undefined): number | undefined => {
  if (typeof rotation !== "number" || !Number.isFinite(rotation) || rotation === 0) {
    return undefined;
  }
  const normalized = ((rotation % 360) + 360) % 360;
  const rounded = Math.round(normalized * 100) / 100;
  return rounded === 0 || rounded === 360 ? undefined : rounded;
};

/**
 * Strips XML 1.0 disallowed control characters and unpaired surrogates so
 * PptxGenJS never emits ill-formed XML into `docProps/core.xml` or slides.
 */
export const sanitizeXmlText = (raw: string): string => {
  const wellFormed = raw.toWellFormed().replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let out = "";
  for (let i = 0; i < wellFormed.length; i += 1) {
    const code = wellFormed.charCodeAt(i);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    out += wellFormed[i]!;
  }
  return out;
};

export const opacityToTransparency = (opacity: number | undefined): number | undefined => {
  if (opacity === undefined || !Number.isFinite(opacity) || opacity >= 1) {
    return undefined;
  }
  const clamped = Math.max(0, Math.min(1, opacity));
  return Math.round((1 - clamped) * 100);
};

export const mapFontFace = (
  family: StudioSlideFontFamily | undefined,
  theme: StudioSlideTheme,
): string => {
  if (family === "serif") {
    const primary = theme.serifFont.split(",")[0]?.trim().replaceAll(/["']/g, "");
    return primary && /^[A-Za-z0-9 -]{1,64}$/.test(primary) && !primary.startsWith("ui-")
      ? primary
      : "Georgia";
  }
  if (family === "mono") {
    return "Courier New";
  }
  const primary = theme.sansFont.split(",")[0]?.trim().replaceAll(/["']/g, "");
  if (primary && /^(?:Arial|Helvetica|Calibri|Verdana|Trebuchet MS)$/i.test(primary)) {
    return primary;
  }
  return "Helvetica";
};

export const safeRectRadiusIn = (radiusPx: number, minSidePx: number): number => {
  const maxRectRadiusIn = Math.floor((pxToIn(minSidePx) / 2) * 10_000) / 10_000;
  return Math.min(pxToIn(radiusPx), maxRectRadiusIn);
};

export const toPptxBase64Data = (dataUrl: string): string =>
  dataUrl.startsWith("data:") ? dataUrl.slice("data:".length) : dataUrl;

export const getOwnResolvedAsset = (
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  assetId: string | undefined,
): StudioSlideResolvedAsset | undefined =>
  assetId !== undefined && Object.hasOwn(resolvedAssets, assetId)
    ? resolvedAssets[assetId]
    : undefined;
