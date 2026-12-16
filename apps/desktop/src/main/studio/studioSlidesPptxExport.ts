import {
  computeStudioTableRowHeights,
  isSafeStudioRasterDataUrl,
  isValidStudioChartHexColor,
  resolveStudioTableColumnWidths,
  sanitizeDocumentFileStem,
  studioChartDefaultLightPalette,
  type StudioChartLegendPosition,
  type StudioChartSpec,
  type StudioSlideChartElement,
  type StudioSlideFontFamily,
  type StudioSlideImageElement,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  type StudioSlideTextElement,
  type StudioSlideTheme,
  validateStudioChartSpec,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import PptxGenJS from "pptxgenjs";
import { studioMaxFileBytes } from "../../studio/fsHelpers.ts";

/**
 * Editable OOXML `.pptx` exporter built on `PptxGenJS` (`4.0.1`) directly from
 * the canonical `StudioSlidesDeck` IR (`1280×720` -> `13.3333in × 7.5in`).
 *
 * Security invariants:
 * - Images and slide backgrounds ONLY accept verified raster base64 data URLs
 *   (`data:image/(png|jpeg|gif|webp);base64,...`); filesystem paths and network
 *   URLs are NEVER passed to PptxGenJS.
 * - All chart numbers are finite-clamped before OOXML serialization so PowerPoint
 *   and Apple Keynote open every generated chart cleanly.
 * - Enforces `studioMaxFileBytes` ceiling on generated `.pptx` archives.
 */

export class StudioSlidesPptxExportError extends Data.TaggedError("StudioSlidesPptxExportError")<{
  readonly code: "limit_exceeded" | "storage_error";
  readonly message: string;
}> {}

export interface StudioSlidesPptxExportOutput {
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const pxToIn = (px: number): number => Math.round((finiteOr(px, 0) / 96) * 10_000) / 10_000;
const positivePxToIn = (px: number, minPx = 1): number =>
  pxToIn(Math.max(minPx, finiteOr(px, minPx)));
const pxToPt = (px: number, minPt = 1): number =>
  Math.max(minPt, Math.round(finiteOr(px, minPt) * 0.75 * 100) / 100);
const safeHex6 = (color: string | undefined, fallback = "111827"): string => {
  if (typeof color === "string" && isValidStudioChartHexColor(color)) {
    return color.slice(1).toUpperCase();
  }
  return fallback.replace(/^#/, "").toUpperCase();
};
const safeRotation = (rotation: number | undefined): number | undefined => {
  if (typeof rotation !== "number" || !Number.isFinite(rotation) || rotation === 0) {
    return undefined;
  }
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized === 0 ? undefined : Math.round(normalized * 100) / 100;
};

/**
 * Strips XML 1.0 disallowed control characters and unpaired surrogates so
 * PptxGenJS never emits ill-formed XML into `docProps/core.xml` or slides.
 */
const sanitizeXmlText = (raw: string): string => {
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

/**
 * Pure zero-dependency natural pixel-dimension prober for PNG, JPEG, GIF, and
 * WebP buffers so PPTX `contain` and `cover` layouts preserve exact aspect ratios.
 */
const probeRasterDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null => {
  const len = bytes.byteLength;
  if (len < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height at offsets 16..23
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }

  // GIF87a / GIF89a: logical screen width/height LE at offsets 6..9
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const w = view.getUint16(6, true);
    const h = view.getUint16(8, true);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    len >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const w = view.getUint16(26, true) & 0x3fff;
      const h = view.getUint16(28, true) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const w = 1 + (b0 | ((b1 & 0x3f) << 8));
      const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    return null;
  }

  // JPEG: SOI (FF D8) -> scan markers for SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < len) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < len && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue;
      }
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const h = view.getUint16(offset + 3, false);
        const w = view.getUint16(offset + 5, false);
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      offset += segLen;
    }
  }
  return null;
};

const opacityToTransparency = (opacity: number | undefined): number | undefined => {
  if (opacity === undefined || !Number.isFinite(opacity) || opacity >= 1) {
    return undefined;
  }
  const clamped = Math.max(0, Math.min(1, opacity));
  return Math.round((1 - clamped) * 100);
};

const mapFontFace = (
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

const safeRectRadiusIn = (radiusPx: number, minSidePx: number): number => {
  const maxRectRadiusIn = Math.floor((pxToIn(minSidePx) / 2) * 10_000) / 10_000;
  return Math.min(pxToIn(radiusPx), maxRectRadiusIn);
};

const toPptxBase64Data = (dataUrl: string): string =>
  dataUrl.startsWith("data:") ? dataUrl.slice("data:".length) : dataUrl;

const getOwnResolvedAsset = (
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  assetId: string | undefined,
): StudioSlideResolvedAsset | undefined =>
  assetId !== undefined && Object.hasOwn(resolvedAssets, assetId)
    ? resolvedAssets[assetId]
    : undefined;

const addTextElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideTextElement,
  theme: StudioSlideTheme,
): void => {
  const fontSize = pxToPt(el.fontSize ?? 20, 4);
  const fontFace = mapFontFace(el.fontFamily, theme);
  const bold = el.fontWeight === "bold" || el.fontWeight === "semibold";
  const color = safeHex6(el.color, safeHex6(theme.foreground));
  const paddingPt = pxToPt(Math.max(0, finiteOr(el.padding, 8)), 0);
  const transparency = opacityToTransparency(el.opacity);
  const rotation = safeRotation(el.rotation);

  const runs: Array<PptxGenJS.TextProps> = [];
  const cleanedText = sanitizeXmlText(el.text);
  const mainLines = cleanedText.trim().length > 0 ? cleanedText.split("\n") : [];
  const bullets = (el.bullets ?? []).map(sanitizeXmlText);

  for (let i = 0; i < mainLines.length; i += 1) {
    const isLastOverall = i === mainLines.length - 1 && bullets.length === 0;
    runs.push({
      text: mainLines[i]!,
      options: {
        fontFace,
        fontSize,
        bold,
        color,
        ...(transparency !== undefined ? { transparency } : {}),
        ...(!isLastOverall ? { breakLine: true } : {}),
      },
    });
  }

  for (let b = 0; b < bullets.length; b += 1) {
    const isLast = b === bullets.length - 1;
    runs.push({
      text: bullets[b]!,
      options: {
        fontFace,
        fontSize,
        bold,
        color,
        align: "left",
        bullet: true,
        paraSpaceAfter: Math.max(2, Math.round(fontSize * 0.25)),
        ...(transparency !== undefined ? { transparency } : {}),
        ...(!isLast ? { breakLine: true } : {}),
      },
    });
  }

  if (runs.length === 0) {
    runs.push({ text: "" });
  }

  const widthPx = Math.max(1, finiteOr(el.width, 1));
  const heightPx = Math.max(1, finiteOr(el.height, 1));
  const hasBox = el.backgroundColor !== undefined || el.borderColor !== undefined;
  const radiusPx = Math.max(0, finiteOr(el.borderRadius, 0));
  const minSidePx = Math.min(widthPx, heightPx);
  const useRoundRect = hasBox && radiusPx > 0;
  const lineSpacing =
    el.lineHeight !== undefined && Number.isFinite(el.lineHeight) && el.lineHeight >= 0.8
      ? el.lineHeight
      : undefined;

  const opts: PptxGenJS.TextPropsOptions = {
    x: pxToIn(el.x),
    y: pxToIn(el.y),
    w: pxToIn(widthPx),
    h: pxToIn(heightPx),
    align: el.align ?? "left",
    valign: el.verticalAlign ?? "top",
    margin: paddingPt,
    wrap: true,
    ...(lineSpacing !== undefined ? { lineSpacingMultiple: lineSpacing } : {}),
    ...(useRoundRect
      ? {
          shape: "roundRect",
          rectRadius: safeRectRadiusIn(radiusPx, minSidePx),
        }
      : {}),
    ...(el.backgroundColor !== undefined
      ? {
          fill: {
            color: safeHex6(el.backgroundColor, safeHex6(theme.surface)),
            ...(transparency !== undefined ? { transparency } : {}),
          },
        }
      : {}),
    ...(el.borderColor !== undefined
      ? {
          line: {
            color: safeHex6(el.borderColor, safeHex6(theme.border)),
            width: 1.125,
            ...(transparency !== undefined ? { transparency } : {}),
          },
        }
      : {}),
    ...(rotation !== undefined ? { rotate: rotation } : {}),
  };

  slide.addText(runs, opts);
};

const addShapeElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideShapeElement,
  theme: StudioSlideTheme,
): void => {
  const transparency = opacityToTransparency(el.opacity);
  const rotation = safeRotation(el.rotation);
  const widthPx =
    el.shape === "line" ? Math.max(0, finiteOr(el.width, 0)) : Math.max(1, finiteOr(el.width, 1));
  const heightPx =
    el.shape === "line" ? Math.max(0, finiteOr(el.height, 0)) : Math.max(1, finiteOr(el.height, 1));
  const minSidePx = Math.max(1, Math.min(widthPx, heightPx));

  const radiusPx =
    el.shape === "pill"
      ? minSidePx / 2
      : el.shape === "roundRect"
        ? Math.max(0, finiteOr(el.borderRadius, 12))
        : el.shape === "rect"
          ? Math.max(0, finiteOr(el.borderRadius, 0))
          : 0;

  const shapeName: PptxGenJS.SHAPE_NAME =
    el.shape === "ellipse"
      ? "ellipse"
      : el.shape === "line"
        ? "line"
        : radiusPx > 0
          ? "roundRect"
          : "rect";

  // PptxGenJS `rectRadius` is specified in inches and converted to OOXML adj <= 50000.
  const rectRadius = shapeName === "roundRect" ? safeRectRadiusIn(radiusPx, minSidePx) : undefined;

  const fillColor = el.fill ?? (el.shape === "line" ? undefined : theme.surface);
  const strokeColor = el.stroke ?? (el.shape === "line" ? theme.border : undefined);
  const strokeWidthPt =
    el.strokeWidth !== undefined
      ? pxToPt(Math.max(1, finiteOr(el.strokeWidth, 1)))
      : strokeColor !== undefined
        ? 1.5
        : undefined;

  const fill: PptxGenJS.ShapeFillProps | undefined =
    fillColor !== undefined
      ? {
          color: safeHex6(fillColor, safeHex6(theme.surface)),
          ...(transparency !== undefined ? { transparency } : {}),
        }
      : undefined;

  const line: PptxGenJS.ShapeLineProps | undefined =
    strokeColor !== undefined
      ? {
          color: safeHex6(strokeColor, safeHex6(theme.border)),
          width: strokeWidthPt ?? 1.5,
          ...(transparency !== undefined ? { transparency } : {}),
        }
      : undefined;

  const label = el.label;
  const labelText = label !== undefined ? sanitizeXmlText(label.text) : "";
  if (label !== undefined && labelText.trim().length > 0 && el.shape !== "line") {
    slide.addText(labelText, {
      shape: shapeName,
      x: pxToIn(el.x),
      y: pxToIn(el.y),
      w: pxToIn(widthPx),
      h: pxToIn(heightPx),
      ...(fill !== undefined ? { fill } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(rectRadius !== undefined ? { rectRadius } : {}),
      ...(rotation !== undefined ? { rotate: rotation } : {}),
      align: label.align ?? "center",
      valign: "middle",
      fontFace: mapFontFace("sans", theme),
      fontSize: pxToPt(label.fontSize ?? 16, 4),
      bold: label.fontWeight === "bold" || label.fontWeight === "semibold",
      color: safeHex6(label.color, safeHex6(theme.foreground)),
      ...(transparency !== undefined ? { transparency } : {}),
      margin: el.shape === "ellipse" ? 6 : 4,
      wrap: true,
    });
    return;
  }

  slide.addShape(shapeName, {
    x: pxToIn(el.x),
    y: pxToIn(el.y),
    w: pxToIn(widthPx),
    h: pxToIn(heightPx),
    ...(fill !== undefined ? { fill } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(rectRadius !== undefined ? { rectRadius } : {}),
    ...(rotation !== undefined ? { rotate: rotation } : {}),
  });
};

const addImageElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideImageElement,
  theme: StudioSlideTheme,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
): void => {
  const asset = getOwnResolvedAsset(resolvedAssets, el.assetId);
  const boxXIn = pxToIn(el.x);
  const boxYIn = pxToIn(el.y);
  const boxWIn = positivePxToIn(el.width);
  const boxHIn = positivePxToIn(el.height);
  if (asset === undefined || !isSafeStudioRasterDataUrl(asset.dataUrl)) {
    slide.addText("Image unavailable", {
      shape: "rect",
      x: boxXIn,
      y: boxYIn,
      w: boxWIn,
      h: boxHIn,
      fill: { color: safeHex6(theme.surface) },
      line: { color: safeHex6(theme.border), width: 1 },
      align: "center",
      valign: "middle",
      fontFace: mapFontFace("sans", theme),
      fontSize: 11,
      color: safeHex6(theme.mutedForeground),
    });
    return;
  }

  const transparency = opacityToTransparency(el.opacity);
  const rotation = safeRotation(el.rotation);
  const isCircular =
    el.borderRadius !== undefined &&
    Number.isFinite(el.borderRadius) &&
    el.borderRadius >=
      Math.min(Math.max(1, finiteOr(el.width, 1)), Math.max(1, finiteOr(el.height, 1))) / 2;

  const commaIdx = asset.dataUrl.indexOf(",");
  const rawBytes = commaIdx >= 0 ? Buffer.from(asset.dataUrl.slice(commaIdx + 1), "base64") : null;
  const natural = rawBytes !== null ? probeRasterDimensions(rawBytes) : null;
  const fit = el.fit ?? "contain";

  let x = boxXIn;
  let y = boxYIn;
  let w = boxWIn;
  let h = boxHIn;
  let sizing: PptxGenJS.ImageProps["sizing"];

  if (natural !== null) {
    const natAspect = natural.width / natural.height;
    const boxAspect = boxWIn / boxHIn;
    if (fit === "contain") {
      // Letterbox directly into the centered aspect-preserving rect (consistent across PowerPoint, Keynote, Slides).
      if (natAspect > boxAspect) {
        w = boxWIn;
        h = Math.round((boxWIn / natAspect) * 10_000) / 10_000;
        y = Math.round((boxYIn + (boxHIn - h) / 2) * 10_000) / 10_000;
      } else {
        h = boxHIn;
        w = Math.round(boxHIn * natAspect * 10_000) / 10_000;
        x = Math.round((boxXIn + (boxWIn - w) / 2) * 10_000) / 10_000;
      }
    } else if (fit === "cover") {
      // Pass natural-aspect image dimensions with `sizing.type = "cover"` so PptxGenJS emits exact srcRect crops.
      if (natAspect > boxAspect) {
        h = boxHIn;
        w = Math.round(boxHIn * natAspect * 10_000) / 10_000;
      } else {
        w = boxWIn;
        h = Math.round((boxWIn / natAspect) * 10_000) / 10_000;
      }
      sizing = { type: "cover", w: boxWIn, h: boxHIn };
    }
  }

  const altText = el.alt !== undefined ? sanitizeXmlText(el.alt) : "";
  slide.addImage({
    data: toPptxBase64Data(asset.dataUrl),
    x,
    y,
    w,
    h,
    ...(sizing !== undefined ? { sizing } : {}),
    ...(altText.length > 0 ? { altText } : {}),
    ...(rotation !== undefined ? { rotate: rotation } : {}),
    ...(isCircular ? { rounding: true } : {}),
    ...(transparency !== undefined ? { transparency } : {}),
  });
};

const addTableElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideTableElement,
  theme: StudioSlideTheme,
): void => {
  if (el.rows.length === 0) {
    return;
  }
  const hasHeader = el.headerRow !== false;
  const headerFill = safeHex6(el.headerFill, safeHex6(theme.surface));
  const headerColor = safeHex6(el.headerColor, safeHex6(theme.foreground));
  const stripeFill = safeHex6(el.stripeFill, safeHex6(theme.surface));
  const bodyFill = safeHex6(theme.background, "FFFFFF");
  const borderColor = safeHex6(el.borderColor, safeHex6(theme.border));
  const cellColor = safeHex6(el.cellColor, safeHex6(theme.foreground));
  const fontSize = pxToPt(el.fontSize ?? 14, 4);
  const fontFace = mapFontFace("sans", theme);

  const colW = resolveStudioTableColumnWidths(el).map(pxToIn);
  const rowH = computeStudioTableRowHeights(el).map(pxToIn);

  const tableRows: Array<PptxGenJS.TableRow> = el.rows.map((row, rIdx) => {
    const isHeader = hasHeader && rIdx === 0;
    const isStriped = !isHeader && (hasHeader ? rIdx % 2 === 0 : rIdx % 2 === 1);
    const fillHex = isHeader ? headerFill : isStriped ? stripeFill : bodyFill;
    const textHex = isHeader ? headerColor : cellColor;

    return row.map((cellText) => ({
      text: sanitizeXmlText(cellText),
      options: {
        fill: { color: fillHex },
        color: textHex,
        bold: isHeader,
        fontFace,
        fontSize,
        valign: "middle",
        margin: [0.05, 0.08, 0.05, 0.08],
        border: { type: "solid", color: borderColor, pt: 0.75 },
      },
    }));
  });

  slide.addTable(tableRows, {
    x: pxToIn(el.x),
    y: pxToIn(el.y),
    w: positivePxToIn(el.width),
    colW,
    rowH,
    autoPage: false,
  });
};

const mapLegendPos = (pos: StudioChartLegendPosition): "t" | "b" | "r" => {
  if (pos === "top") return "t";
  if (pos === "right") return "r";
  return "b";
};

const sanitizeChartNumericValue = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const resolveValFormatCode = (spec: StudioChartSpec): string | undefined => {
  const format = spec.valueAxis?.format;
  if (format === "currency") {
    const unit = sanitizeXmlText(spec.valueAxis?.unit ?? "$");
    const escapedUnit = unit.replaceAll('"', "");
    return `"${escapedUnit}"#,##0.##`;
  }
  if (format === "percent") {
    return '0.##"%"';
  }
  return undefined;
};

const resolveChartPaletteHex = (spec: StudioChartSpec): Array<string> => {
  const isCircular = spec.kind === "pie" || spec.kind === "doughnut";
  const basePalette =
    spec.palette !== undefined && spec.palette.length > 0
      ? spec.palette
      : studioChartDefaultLightPalette;

  if (isCircular) {
    const count = Math.max(1, spec.categories.length);
    return Array.from({ length: count }, (_, idx) =>
      safeHex6(basePalette[idx % basePalette.length], "5B6B8C"),
    );
  }

  return spec.series.map((s, idx) =>
    safeHex6(s.color ?? basePalette[idx % basePalette.length], "5B6B8C"),
  );
};

const addChartElement = (
  pptx: PptxGenJS,
  slide: PptxGenJS.Slide,
  el: StudioSlideChartElement,
  theme: StudioSlideTheme,
  charts: ReadonlyArray<StudioChartSpec>,
): void => {
  const rawSpec =
    el.chart ?? (el.chartId !== undefined ? charts.find((c) => c.id === el.chartId) : undefined);
  const validated = rawSpec !== undefined ? validateStudioChartSpec(rawSpec) : null;
  if (validated === null || !validated.ok) {
    slide.addText("Chart unavailable", {
      shape: "rect",
      x: pxToIn(el.x),
      y: pxToIn(el.y),
      w: positivePxToIn(el.width),
      h: positivePxToIn(el.height),
      fill: { color: safeHex6(theme.surface) },
      line: { color: safeHex6(theme.border), width: 1 },
      align: "center",
      valign: "middle",
      fontFace: mapFontFace("sans", theme),
      fontSize: 11,
      color: safeHex6(theme.mutedForeground),
    });
    return;
  }

  const spec = validated.value;
  const isCircular = spec.kind === "pie" || spec.kind === "doughnut";
  const effectiveLegendPos: StudioChartLegendPosition =
    spec.legendPosition ?? (spec.series.length > 1 || isCircular ? "bottom" : "none");
  const showGridlines = spec.showGridlines ?? true;
  const chartColors = resolveChartPaletteHex(spec);
  const fontFace = mapFontFace("sans", theme);
  const fgHex = safeHex6(theme.foreground);
  const mutedHex = safeHex6(theme.mutedForeground);
  const borderHex = safeHex6(theme.border);
  const bgHex = safeHex6(theme.background, "FFFFFF");
  const valFormatCode = resolveValFormatCode(spec);
  const safeCategories = spec.categories.map(sanitizeXmlText);

  // PptxGenJS runtime supports `null` entries as blank OOXML chart cells (`<c:v></c:v>`)
  // paired with `displayBlanksAs: "gap"`, though its d.ts omits `null` on `OptsChartData.values`.
  let chartType: PptxGenJS.CHART_NAME;
  let data: Array<{
    readonly name: string;
    readonly labels?: Array<string>;
    readonly values: Array<number | null>;
  }>;

  switch (spec.kind) {
    case "bar":
    case "column":
      chartType = pptx.ChartType.bar;
      data = spec.series.map((s) => ({
        name: sanitizeXmlText(s.name),
        labels: [...safeCategories],
        values: s.values.map(sanitizeChartNumericValue),
      }));
      break;
    case "line":
      chartType = pptx.ChartType.line;
      data = spec.series.map((s) => ({
        name: sanitizeXmlText(s.name),
        labels: [...safeCategories],
        values: s.values.map(sanitizeChartNumericValue),
      }));
      break;
    case "area":
      chartType = pptx.ChartType.area;
      data = spec.series.map((s) => ({
        name: sanitizeXmlText(s.name),
        labels: [...safeCategories],
        values: s.values.map(sanitizeChartNumericValue),
      }));
      break;
    case "pie":
    case "doughnut": {
      chartType = spec.kind === "doughnut" ? pptx.ChartType.doughnut : pptx.ChartType.pie;
      const primary = spec.series[0]!;
      data = [
        {
          name: sanitizeXmlText(primary.name),
          labels: [...safeCategories],
          values: primary.values.map((v) => {
            const num = sanitizeChartNumericValue(v);
            return num === null ? null : Math.max(0, num);
          }),
        },
      ];
      break;
    }
    case "scatter": {
      chartType = pptx.ChartType.scatter;
      const xVals =
        spec.xValues !== undefined && spec.xValues.length > 0
          ? spec.xValues.map(sanitizeChartNumericValue)
          : spec.categories.map((_cat, idx) => idx);
      data = [
        { name: "X-Axis", values: xVals },
        ...spec.series.map((s) => ({
          name: sanitizeXmlText(s.name),
          values: s.values.map(sanitizeChartNumericValue),
        })),
      ];
      break;
    }
    default: {
      const exhaustive: never = spec.kind;
      void exhaustive;
      return;
    }
  }

  const safeTitle = spec.title !== undefined ? sanitizeXmlText(spec.title).trim() : "";
  const safeSubtitle = spec.subtitle !== undefined ? sanitizeXmlText(spec.subtitle).trim() : "";
  const hasSubtitle = safeSubtitle.length > 0;
  const totalHeightPx = Math.max(1, finiteOr(el.height, 1));
  const totalWidthPx = Math.max(1, finiteOr(el.width, 1));

  // When a subtitle is present, emit an editable header (title + subtitle) above the
  // native OOXML chart inside the exact same bounding box so context is never dropped
  // or overlapped by the chart's internal title area.
  let chartY = el.y;
  let chartH = totalHeightPx;
  if (hasSubtitle) {
    const headerRuns: Array<PptxGenJS.TextProps> = [];
    if (safeTitle.length > 0) {
      headerRuns.push({
        text: safeTitle,
        options: {
          fontFace,
          fontSize: 12,
          bold: true,
          color: fgHex,
          breakLine: true,
        },
      });
    }
    headerRuns.push({
      text: safeSubtitle,
      options: {
        fontFace,
        fontSize: 9.5,
        bold: false,
        color: mutedHex,
      },
    });
    const desiredHeaderPx = safeTitle.length > 0 ? 44 : 22;
    const headerPx = Math.min(desiredHeaderPx, Math.max(16, Math.floor(totalHeightPx * 0.3)));
    slide.addText(headerRuns, {
      x: pxToIn(el.x),
      y: pxToIn(el.y),
      w: positivePxToIn(totalWidthPx),
      h: positivePxToIn(headerPx),
      fill: { color: bgHex },
      align: "left",
      valign: "top",
      margin: [3, 6, 0, 6],
      wrap: true,
    });
    chartY = el.y + headerPx;
    chartH = Math.max(40, totalHeightPx - headerPx);
  }

  const chartOpts: PptxGenJS.IChartOpts = {
    x: pxToIn(el.x),
    y: pxToIn(chartY),
    w: positivePxToIn(totalWidthPx),
    h: positivePxToIn(chartH),
    chartColors,
    displayBlanksAs: "gap",
    ...(spec.kind === "area" ? { chartColorsOpacity: 35 } : {}),
    chartArea: { fill: { color: bgHex }, roundedCorners: false },
    plotArea: { fill: { color: bgHex } },
    showTitle: !hasSubtitle && safeTitle.length > 0,
    ...(!hasSubtitle && safeTitle.length > 0
      ? {
          title: safeTitle,
          titleColor: fgHex,
          titleFontFace: fontFace,
          titleFontSize: 12,
          titleBold: true,
        }
      : {}),
    showLegend: effectiveLegendPos !== "none",
    ...(effectiveLegendPos !== "none"
      ? {
          legendPos: mapLegendPos(effectiveLegendPos),
          legendColor: fgHex,
          legendFontFace: fontFace,
          legendFontSize: 9,
        }
      : {}),
    showValue: spec.showDataLabels === true,
    ...(spec.showDataLabels === true && valFormatCode !== undefined
      ? { dataLabelFormatCode: valFormatCode }
      : {}),
    dataLabelColor: fgHex,
    dataLabelFontFace: fontFace,
    dataLabelFontSize: 9,
    catAxisLabelColor: mutedHex,
    catAxisLabelFontFace: fontFace,
    catAxisLabelFontSize: 9,
    valAxisLabelColor: mutedHex,
    valAxisLabelFontFace: fontFace,
    valAxisLabelFontSize: 9,
    ...(valFormatCode !== undefined ? { valAxisLabelFormatCode: valFormatCode } : {}),
    ...(spec.valueAxis?.min !== undefined ? { valAxisMinVal: spec.valueAxis.min } : {}),
    ...(spec.valueAxis?.max !== undefined ? { valAxisMaxVal: spec.valueAxis.max } : {}),
    ...(spec.valueAxis?.step !== undefined ? { valAxisMajorUnit: spec.valueAxis.step } : {}),
    valGridLine: showGridlines
      ? { color: borderHex, size: 0.75, style: "solid" }
      : { style: "none" },
    ...(spec.kind === "bar"
      ? { barDir: "bar", barGrouping: spec.stacked === true ? "stacked" : "clustered" }
      : {}),
    ...(spec.kind === "column"
      ? { barDir: "col", barGrouping: spec.stacked === true ? "stacked" : "clustered" }
      : {}),
    ...(spec.kind === "line" ? { lineSmooth: false, lineSize: 2 } : {}),
    ...(spec.kind === "doughnut" ? { holeSize: 55 } : {}),
    ...(spec.kind === "scatter"
      ? { lineSize: 0, lineDataSymbol: "circle", lineDataSymbolSize: 6 }
      : {}),
  };

  slide.addChart(chartType, data, chartOpts);
};

/**
 * Generates an editable 16:9 `.pptx` presentation archive directly from one
 * validated `StudioSlidesDeck` layout using PptxGenJS.
 */
export const exportSlidesToPptxEffect = (args: {
  readonly title: string;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
}): Effect.Effect<StudioSlidesPptxExportOutput, StudioSlidesPptxExportError> =>
  Effect.gen(function* () {
    const { title, deck, charts, resolvedAssets } = args;

    const rawBytes = yield* Effect.tryPromise({
      try: async (): Promise<Uint8Array> => {
        const pptx = new PptxGenJS();
        pptx.defineLayout({ name: "STUDIO_16x9", width: 13.333333, height: 7.5 });
        pptx.layout = "STUDIO_16x9";
        pptx.title = sanitizeXmlText(title);
        pptx.author = "Zeke Studio";
        const defaultFace = mapFontFace("sans", deck.theme);
        pptx.theme = { headFontFace: defaultFace, bodyFontFace: defaultFace };

        for (const slideSpec of deck.slides) {
          const slide = pptx.addSlide();
          const bgAsset = getOwnResolvedAsset(resolvedAssets, slideSpec.background?.assetId);
          if (bgAsset !== undefined && isSafeStudioRasterDataUrl(bgAsset.dataUrl)) {
            slide.background = { data: toPptxBase64Data(bgAsset.dataUrl) };
          } else {
            slide.background = {
              color: safeHex6(
                slideSpec.background?.color,
                safeHex6(deck.theme.background, "FFFFFF"),
              ),
            };
          }

          const ordered = slideSpec.elements
            .map((el, idx) => ({ el, idx }))
            .toSorted((a, b) => (a.el.zIndex ?? 0) - (b.el.zIndex ?? 0) || a.idx - b.idx);

          for (const { el } of ordered) {
            switch (el.kind) {
              case "text":
                addTextElement(slide, el, deck.theme);
                break;
              case "shape":
                addShapeElement(slide, el, deck.theme);
                break;
              case "image":
                addImageElement(slide, el, deck.theme, resolvedAssets);
                break;
              case "table":
                addTableElement(slide, el, deck.theme);
                break;
              case "chart":
                addChartElement(pptx, slide, el, deck.theme, charts);
                break;
              default: {
                const exhaustive: never = el;
                void exhaustive;
              }
            }
          }

          if (slideSpec.notes !== undefined) {
            const cleanNotes = sanitizeXmlText(slideSpec.notes);
            if (cleanNotes.trim().length > 0) {
              slide.addNotes(cleanNotes);
            }
          }
        }

        const out = await pptx.write({ outputType: "uint8array", compression: true });
        if (out instanceof Uint8Array) {
          return out;
        }
        if (out instanceof ArrayBuffer) {
          return new Uint8Array(out);
        }
        throw new Error("Unexpected PptxGenJS output type.");
      },
      catch: () =>
        new StudioSlidesPptxExportError({
          code: "storage_error",
          message: "Could not generate editable PPTX presentation.",
        }),
    });

    if (rawBytes.byteLength > studioMaxFileBytes) {
      return yield* Effect.fail(
        new StudioSlidesPptxExportError({
          code: "limit_exceeded",
          message: "Generated PPTX exceeds maximum allowed file size.",
        }),
      );
    }

    const stem = sanitizeDocumentFileStem(title);
    return {
      bytes: rawBytes,
      fileName: `${stem}.pptx`,
    };
  });
