import {
  checkStudioSlidesExportBudget,
  isSafeStudioRasterDataUrl,
  resolveStudioTableColumnWidths,
  sanitizeDocumentFileStem,
  studioChartDefaultLightPalette,
  type StudioChartLegendPosition,
  type StudioChartSpec,
  type StudioSlideChartElement,
  studioSlideHeight,
  type StudioSlideImageElement,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  type StudioSlideTextElement,
  type StudioSlideTextRun,
  type StudioSlideTheme,
  studioSlideWidth,
  validateStudioChartSpec,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import PptxGenJS from "pptxgenjs";
import { studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import {
  finiteOr,
  getOwnResolvedAsset,
  mapFontFace,
  opacityToTransparency,
  positivePxToIn,
  pxToIn,
  pxToPt,
  safeHex6,
  safeRectRadiusIn,
  safeRotation,
  sanitizeXmlText,
  toPptxBase64Data,
} from "./studioPptxHelpers.ts";
import {
  patchPptxSlides,
  type PptxPictureFrame,
  type PptxSlidePatches,
} from "./studioPptxPostProcess.ts";
import { probeRasterDimensions } from "@zeke/shared/studioRasterDimensions";
import { studioSlideTableDefaultFontSize } from "@zeke/shared/studioSlides";
import {
  studioSlideTableCellFill,
  studioSlideTableColumnAlign,
  studioSlideTableLayout,
  studioSlideTableLines,
  studioSlideTableRowKind,
} from "@zeke/shared/studioSlidesTables";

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

export const studioMaxSlidesPptxExpandedMediaBytes = 32 * 1024 * 1024;

export class StudioSlidesPptxExportError extends Data.TaggedError("StudioSlidesPptxExportError")<{
  readonly code: "limit_exceeded" | "storage_error";
  readonly message: string;
}> {}

export interface StudioSlidesPptxExportOutput {
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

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
  for (let p = 0; p < el.paragraphs.length; p += 1) {
    const paragraph = el.paragraphs[p]!;
    const isLastParagraph = p === el.paragraphs.length - 1;
    const isBullet = paragraph.bullet === true;
    const paragraphRuns: ReadonlyArray<StudioSlideTextRun> =
      paragraph.runs.length > 0 ? paragraph.runs : [{ text: "" }];
    for (let r = 0; r < paragraphRuns.length; r += 1) {
      const run = paragraphRuns[r]!;
      runs.push({
        text: sanitizeXmlText(run.text),
        options: {
          fontFace,
          fontSize,
          bold: bold || run.bold === true,
          ...(run.italic === true ? { italic: true } : {}),
          ...(run.underline === true ? { underline: { style: "sng" } } : {}),
          color: run.color !== undefined ? safeHex6(run.color, color) : color,
          align: isBullet ? "left" : (el.align ?? "left"),
          ...(transparency !== undefined ? { transparency } : {}),
          // PptxGenJS starts a new paragraph at every run that has `bullet`,
          // so only a bullet paragraph's first run carries it. The later runs
          // still get their own <a:pPr>, which `keepFirstParagraphPropertiesXml`
          // in studioPptxPostProcess.ts removes.
          ...(isBullet && r === 0
            ? { bullet: true, paraSpaceAfter: Math.max(2, Math.round(fontSize * 0.25)) }
            : {}),
          ...(r === paragraphRuns.length - 1 && !isLastParagraph ? { breakLine: true } : {}),
        },
      });
    }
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

  const isLine = el.shape === "line";
  const line: PptxGenJS.ShapeLineProps | undefined =
    strokeColor !== undefined
      ? {
          color: safeHex6(strokeColor, safeHex6(theme.border)),
          width: strokeWidthPt ?? 1.5,
          ...(transparency !== undefined ? { transparency } : {}),
          ...(isLine && el.arrowStart === true ? { beginArrowType: "triangle" } : {}),
          ...(isLine && el.arrowEnd === true ? { endArrowType: "triangle" } : {}),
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

/** EMUs in one point, as OOXML measures line widths. */
const emuPerPt = 12_700;

const addImageElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideImageElement,
  theme: StudioSlideTheme,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  /** Names a picture whose corners or border the post-process step draws. */
  registerPictureFrame?: (frame: PptxPictureFrame) => string,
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
  const boxMinSidePx = Math.min(
    Math.max(1, finiteOr(el.width, 1)),
    Math.max(1, finiteOr(el.height, 1)),
  );
  const isCircular =
    el.borderRadius !== undefined &&
    Number.isFinite(el.borderRadius) &&
    el.borderRadius >= boxMinSidePx / 2;

  const commaIdx = asset.dataUrl.indexOf(",");
  const rawBytes = commaIdx >= 0 ? Buffer.from(asset.dataUrl.slice(commaIdx + 1), "base64") : null;
  const natural = rawBytes !== null ? probeRasterDimensions(rawBytes) : null;
  const fit = el.fit ?? "contain";

  let x = boxXIn;
  let y = boxYIn;
  let w = boxWIn;
  let h = boxHIn;
  let sizing: PptxGenJS.ImageProps["sizing"];

  if (el.crop !== undefined) {
    // The cropped part fills the box: PptxGenJS crops the whole picture,
    // sized so that part is exactly the box.
    const pictureW = boxWIn / (1 - el.crop.left - el.crop.right);
    const pictureH = boxHIn / (1 - el.crop.top - el.crop.bottom);
    w = pictureW;
    h = pictureH;
    sizing = {
      type: "crop",
      x: el.crop.left * pictureW,
      y: el.crop.top * pictureH,
      w: boxWIn,
      h: boxHIn,
    };
  } else if (natural !== null) {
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
  // The size the picture is drawn at, which its corners are rounded to: the
  // box when cropped or covering, else the letterboxed picture.
  const drawnWIn = sizing !== undefined ? boxWIn : w;
  const drawnHIn = sizing !== undefined ? boxHIn : h;
  const drawnMinSidePx = Math.max(1, Math.min(drawnWIn, drawnHIn) * 96);
  const radiusPx = finiteOr(el.borderRadius, 0);
  const borderPx = finiteOr(el.strokeWidth, 1);
  // PowerPoint draws `<a:ln w="0">` as a hairline, so a zero width is no border.
  const hasBorder = el.stroke !== undefined && borderPx > 0;
  // The editor and PDF border the whole box; a contained picture may be
  // drawn smaller, so its border is a shape of its own over the box.
  const borderOnBox = hasBorder && sizing === undefined;
  const frame: PptxPictureFrame = {
    ...(!isCircular && radiusPx > 0 ? { cornerAdjust: (radiusPx / drawnMinSidePx) * 100_000 } : {}),
    ...(hasBorder && !borderOnBox
      ? {
          border: {
            color: safeHex6(el.stroke),
            widthEmu: pxToPt(borderPx) * emuPerPt,
          },
        }
      : {}),
  };
  const framed = frame.cornerAdjust !== undefined || frame.border !== undefined;
  const objectName = framed ? registerPictureFrame?.(frame) : undefined;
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
    ...(objectName !== undefined ? { objectName } : {}),
  });
  if (borderOnBox) {
    slide.addShape(radiusPx > 0 ? "roundRect" : "rect", {
      x: boxXIn,
      y: boxYIn,
      w: boxWIn,
      h: boxHIn,
      line: {
        color: safeHex6(el.stroke),
        width: pxToPt(borderPx),
        ...(transparency !== undefined ? { transparency } : {}),
      },
      ...(radiusPx > 0 ? { rectRadius: safeRectRadiusIn(radiusPx, boxMinSidePx) } : {}),
      ...(rotation !== undefined ? { rotate: rotation } : {}),
    });
  }
};

const addTableElement = (
  slide: PptxGenJS.Slide,
  el: StudioSlideTableElement,
  theme: StudioSlideTheme,
  registerGraphicFrameRotation?: (kind: "Table" | "Chart", rotationDeg: number) => string,
): void => {
  if (el.rows.length === 0) {
    return;
  }
  const headerFill = safeHex6(el.headerFill, safeHex6(theme.surface));
  const headerColor = safeHex6(el.headerColor, safeHex6(theme.foreground));
  const stripeFill = safeHex6(el.stripeFill, safeHex6(theme.surface));
  const bodyFill = safeHex6(theme.background, "FFFFFF");
  const borderColor = safeHex6(el.borderColor, safeHex6(theme.border));
  const cellColor = safeHex6(el.cellColor, safeHex6(theme.foreground));
  const fontSize = pxToPt(el.fontSize ?? studioSlideTableDefaultFontSize, 4);
  const fontFace = mapFontFace("sans", theme);
  const transparency = opacityToTransparency(el.opacity);
  const rotation = safeRotation(el.rotation);
  const lines = studioSlideTableLines(el);
  // The slide clips a table to its box, so only the rows that start inside
  // it are written, the last held to what is left of the box.
  const boxBottom = el.y + el.height;
  const shownRows = studioSlideTableLayout(el).rows.filter((row) => row.y < boxBottom);
  const rows = el.rows.slice(0, Math.max(1, shownRows.length));
  const lastRow = rows.length - 1;
  const line: PptxGenJS.BorderProps = { type: "solid", color: borderColor, pt: 0.75 };
  const noLine: PptxGenJS.BorderProps = { type: "none" };
  // Every line, or only the lines between rows (top, right, bottom, left), as on the slide.
  const cellBorder = (rIdx: number): NonNullable<PptxGenJS.TableCellProps["border"]> =>
    lines.frame
      ? line
      : [
          lines.rows && rIdx > 0 ? line : noLine,
          noLine,
          lines.rows && rIdx < lastRow ? line : noLine,
          noLine,
        ];

  const colW = resolveStudioTableColumnWidths(el).map(pxToIn);
  const rowH = rows.map((_row, rIdx) => {
    const shown = shownRows[rIdx];
    return pxToIn(shown === undefined ? 0 : Math.min(shown.height, boxBottom - shown.y));
  });

  const tableRows: Array<PptxGenJS.TableRow> = rows.map((row, rIdx) => {
    const kind = studioSlideTableRowKind(el, rIdx);
    const rowFill = kind === "header" ? headerFill : kind === "stripe" ? stripeFill : bodyFill;
    const textHex = kind === "header" ? headerColor : cellColor;

    return row.map((cellText, cIdx) => ({
      text: sanitizeXmlText(cellText),
      options: {
        fill: {
          color: safeHex6(
            studioSlideTableCellFill(el, { row: rIdx, column: cIdx }) ?? undefined,
            rowFill,
          ),
          ...(transparency !== undefined ? { transparency } : {}),
        },
        color: textHex,
        ...(transparency !== undefined ? { transparency } : {}),
        bold: kind === "header",
        align: studioSlideTableColumnAlign(el, cIdx),
        fontFace,
        fontSize,
        valign: "middle",
        margin: [0.05, 0.08, 0.05, 0.08],
        border: cellBorder(rIdx),
      },
    }));
  });

  const objectName =
    rotation !== undefined && registerGraphicFrameRotation !== undefined
      ? registerGraphicFrameRotation("Table", rotation)
      : undefined;

  slide.addTable(tableRows, {
    x: pxToIn(el.x),
    y: pxToIn(el.y),
    w: positivePxToIn(el.width),
    colW,
    rowH,
    autoPage: false,
    ...(objectName !== undefined ? { objectName } : {}),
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
  registerGraphicFrameRotation?: (kind: "Table" | "Chart", rotationDeg: number) => string,
): void => {
  const transparency = opacityToTransparency(el.opacity);
  const rotation = safeRotation(el.rotation);
  const clampedOpacity =
    el.opacity !== undefined && Number.isFinite(el.opacity)
      ? Math.max(0, Math.min(1, el.opacity))
      : 1;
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
      fill: {
        color: safeHex6(theme.surface),
        ...(transparency !== undefined ? { transparency } : {}),
      },
      line: {
        color: safeHex6(theme.border),
        width: 1,
        ...(transparency !== undefined ? { transparency } : {}),
      },
      align: "center",
      valign: "middle",
      fontFace: mapFontFace("sans", theme),
      fontSize: 11,
      color: safeHex6(theme.mutedForeground),
      ...(transparency !== undefined ? { transparency } : {}),
      ...(rotation !== undefined ? { rotate: rotation } : {}),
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

  // When a subtitle is present and the chart box is tall enough for a header,
  // emit an editable header (title + subtitle) above the native OOXML chart
  // strictly inside the saved bounding box (`headerPx + chartH === totalHeightPx`).
  // If rotated, pivot both sub-box centers rigidly around the combined element center
  // so header and chart rotate together without shearing or overlapping.
  const emitSubtitleHeader = hasSubtitle && totalHeightPx >= 56;
  let chartX = el.x;
  let chartY = el.y;
  let chartH = totalHeightPx;
  if (emitSubtitleHeader) {
    const headerRuns: Array<PptxGenJS.TextProps> = [];
    if (safeTitle.length > 0) {
      headerRuns.push({
        text: safeTitle,
        options: {
          fontFace,
          fontSize: 12,
          bold: true,
          color: fgHex,
          ...(transparency !== undefined ? { transparency } : {}),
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
        ...(transparency !== undefined ? { transparency } : {}),
      },
    });
    const desiredHeaderPx = safeTitle.length > 0 ? 44 : 22;
    const headerPx = Math.min(
      desiredHeaderPx,
      Math.max(16, Math.floor(totalHeightPx * 0.3)),
      totalHeightPx - 40,
    );
    chartH = totalHeightPx - headerPx;

    let headerX = el.x;
    let headerY = el.y;
    chartY = el.y + headerPx;
    if (rotation !== undefined) {
      const cx = el.x + totalWidthPx / 2;
      const cy = el.y + totalHeightPx / 2;
      const rad = (rotation * Math.PI) / 180;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      const dyHeader = -(totalHeightPx - headerPx) / 2;
      const dyChart = headerPx / 2;
      headerX = cx - dyHeader * sin - totalWidthPx / 2;
      headerY = cy + dyHeader * cos - headerPx / 2;
      chartX = cx - dyChart * sin - totalWidthPx / 2;
      chartY = cy + dyChart * cos - chartH / 2;
    }

    slide.addText(headerRuns, {
      x: pxToIn(headerX),
      y: pxToIn(headerY),
      w: positivePxToIn(totalWidthPx),
      h: positivePxToIn(headerPx),
      fill: { color: bgHex, ...(transparency !== undefined ? { transparency } : {}) },
      align: "left",
      valign: "top",
      margin: [3, 6, 0, 6],
      wrap: true,
      ...(rotation !== undefined ? { rotate: rotation } : {}),
    });
  }

  const chartColorsOpacity =
    spec.kind === "area"
      ? transparency !== undefined
        ? Math.max(1, Math.round(35 * clampedOpacity))
        : 35
      : transparency !== undefined
        ? Math.max(1, Math.round(100 * clampedOpacity))
        : undefined;
  const objectName =
    rotation !== undefined && registerGraphicFrameRotation !== undefined
      ? registerGraphicFrameRotation("Chart", rotation)
      : undefined;

  const chartOpts: PptxGenJS.IChartOpts = {
    x: pxToIn(chartX),
    y: pxToIn(chartY),
    w: positivePxToIn(totalWidthPx),
    h: positivePxToIn(chartH),
    chartColors,
    displayBlanksAs: "gap",
    ...(chartColorsOpacity !== undefined ? { chartColorsOpacity } : {}),
    ...(objectName !== undefined ? { objectName } : {}),
    chartArea: {
      fill: { color: bgHex, ...(transparency !== undefined ? { transparency } : {}) },
      roundedCorners: false,
    },
    plotArea: {
      fill: { color: bgHex, ...(transparency !== undefined ? { transparency } : {}) },
    },
    showTitle: !emitSubtitleHeader && safeTitle.length > 0,
    ...(!emitSubtitleHeader && safeTitle.length > 0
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

    const budget = checkStudioSlidesExportBudget(deck, charts);
    if (!budget.ok) {
      return yield* Effect.fail(
        new StudioSlidesPptxExportError({
          code: "limit_exceeded",
          message: budget.message,
        }),
      );
    }

    // PptxGenJS duplicates `data:` raster payloads per placement; bound cumulative
    // expanded raster bytes before instantiating PptxGenJS so repeated assets cannot
    // exhaust Main memory before archive generation finishes.
    let expandedMediaBytes = 0;
    const addAssetUsage = (assetId: string | undefined): boolean => {
      const asset = getOwnResolvedAsset(resolvedAssets, assetId);
      if (asset === undefined || !isSafeStudioRasterDataUrl(asset.dataUrl)) {
        return true;
      }
      const commaIdx = asset.dataUrl.indexOf(",");
      const b64Len = commaIdx >= 0 ? asset.dataUrl.length - commaIdx - 1 : 0;
      expandedMediaBytes += Math.floor((b64Len * 3) / 4);
      return expandedMediaBytes <= studioMaxSlidesPptxExpandedMediaBytes;
    };
    for (const slideSpec of deck.slides) {
      if (!addAssetUsage(slideSpec.background?.assetId)) {
        return yield* Effect.fail(
          new StudioSlidesPptxExportError({
            code: "limit_exceeded",
            message: "Slides PPTX export exceeds maximum expanded media size budget.",
          }),
        );
      }
      for (const el of slideSpec.elements) {
        if (el.kind === "image" && !addAssetUsage(el.assetId)) {
          return yield* Effect.fail(
            new StudioSlidesPptxExportError({
              code: "limit_exceeded",
              message: "Slides PPTX export exceeds maximum expanded media size budget.",
            }),
          );
        }
      }
    }

    const rawBytes = yield* Effect.tryPromise({
      try: async (): Promise<Uint8Array> => {
        const pptx = new PptxGenJS();
        pptx.defineLayout({ name: "STUDIO_16x9", width: 13.333333, height: 7.5 });
        pptx.layout = "STUDIO_16x9";
        pptx.title = sanitizeXmlText(title);
        pptx.author = "Zeke Studio";
        const defaultFace = mapFontFace("sans", deck.theme);
        pptx.theme = { headFontFace: defaultFace, bodyFontFace: defaultFace };

        const patchesBySlidePath = new Map<string, PptxSlidePatches>();
        for (let slideIdx = 0; slideIdx < deck.slides.length; slideIdx += 1) {
          const slideSpec = deck.slides[slideIdx]!;
          const slideNumber = slideIdx + 1;
          const frameRotations = new Map<string, number>();
          const pictureFrames = new Map<string, PptxPictureFrame>();
          patchesBySlidePath.set(`ppt/slides/slide${slideNumber}.xml`, {
            frameRotations,
            pictureFrames,
          });
          let frameSeq = 0;
          const registerGraphicFrameRotation = (
            kind: "Table" | "Chart",
            rotationDeg: number,
          ): string => {
            frameSeq += 1;
            const name = `Studio${kind}-${slideNumber}-${frameSeq}`;
            frameRotations.set(name, Math.round(rotationDeg * 60_000));
            return name;
          };
          const registerPictureFrame = (frame: PptxPictureFrame): string => {
            frameSeq += 1;
            const name = `StudioPicture-${slideNumber}-${frameSeq}`;
            pictureFrames.set(name, frame);
            return name;
          };

          const slide = pptx.addSlide();
          slide.background = {
            color: safeHex6(slideSpec.background?.color, safeHex6(deck.theme.background, "FFFFFF")),
          };
          const bgAssetId = slideSpec.background?.assetId;
          const bgAsset = getOwnResolvedAsset(resolvedAssets, bgAssetId);
          if (
            bgAssetId !== undefined &&
            bgAsset !== undefined &&
            isSafeStudioRasterDataUrl(bgAsset.dataUrl)
          ) {
            // Emit background image as a base cover-cropped layer matching the in-app SVG
            // viewer's `preserveAspectRatio="xMidYMid slice"` instead of stretching to 16:9.
            addImageElement(
              slide,
              {
                id: `__slide-bg-${slideNumber}`,
                kind: "image",
                x: 0,
                y: 0,
                width: studioSlideWidth,
                height: studioSlideHeight,
                assetId: bgAssetId,
                fit: "cover",
              },
              deck.theme,
              resolvedAssets,
            );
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
                addImageElement(slide, el, deck.theme, resolvedAssets, registerPictureFrame);
                break;
              case "table":
                addTableElement(slide, el, deck.theme, registerGraphicFrameRotation);
                break;
              case "chart":
                addChartElement(pptx, slide, el, deck.theme, charts, registerGraphicFrameRotation);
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
        const generated =
          out instanceof Uint8Array ? out : out instanceof ArrayBuffer ? new Uint8Array(out) : null;
        if (generated === null) {
          throw new Error("Unexpected PptxGenJS output type.");
        }
        return patchPptxSlides(generated, patchesBySlidePath);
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
