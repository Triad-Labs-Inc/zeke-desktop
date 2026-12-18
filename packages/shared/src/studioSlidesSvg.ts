import {
  computeStudioChartLayout,
  escapeSvgText,
  isValidStudioChartHexColor,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "./studioCharts.ts";
import {
  studioSlideCroppedPictureRect,
  studioSlideLineDrawing,
  studioSlideLineWeight,
} from "./studioSlidesObjects.ts";
import {
  layoutStudioSlideText,
  studioSlideFontCss,
  studioSlideFontWeightNumber,
  type StudioSlideTextSegment,
  studioSlideTextAnchor,
  wrapStudioSlideText,
} from "./studioSlidesTextLayout.ts";
import {
  studioSlideTableCellFill,
  studioSlideTableColumnAlign,
  studioSlideTableLayout,
  studioSlideTableLines,
  studioSlideTableRowKind,
  studioSlideTableTextAnchor,
} from "./studioSlidesTables.ts";
import {
  type StudioSlide,
  type StudioSlideChartElement,
  studioSlideHeight,
  type StudioSlideImageElement,
  type StudioSlidesDeck,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  studioSlideTableCellPadding,
  studioSlideTableCornerRadius,
  studioSlideTableDefaultFontSize,
  studioSlideTableLineHeight,
  type StudioSlideTextElement,
  type StudioSlideTheme,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free single-layout SVG & static print-HTML renderer for Native
 * Slides, plus companion PDF version-provenance verification contracts.
 *
 * Security invariants:
 * - Strict XML/HTML escaping (`escapeSvgText`) on all untrusted strings.
 * - Anchored raster-only `data:image/(png|jpeg|gif|webp);base64,...` allowlist.
 * - Zero `<script>`, zero `<foreignObject>`, zero external URLs/fonts.
 * - Print HTML embeds a strict `default-src 'none'; img-src data:; style-src 'unsafe-inline';`
 *   Content Security Policy for isolated Chromium `printToPDF`.
 */

export interface StudioSlideResolvedAsset {
  readonly dataUrl: string;
  readonly mimeType: string;
}

export const safeStudioRasterDataUrlPattern =
  /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

const safeStudioPrintAssetUrlPattern =
  /^zeke-slides-print:\/\/render\/[A-Za-z0-9-]{1,64}\/assets\/\d+$/;

export const isSafeStudioRasterDataUrl = (url: string | undefined): url is string =>
  typeof url === "string" && safeStudioRasterDataUrlPattern.test(url);

const isSafeStudioRasterHref = (href: string | undefined): href is string =>
  typeof href === "string" &&
  (safeStudioRasterDataUrlPattern.test(href) || safeStudioPrintAssetUrlPattern.test(href));

const round2 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scaled = Math.round(value * 100) / 100;
  return Object.is(scaled, -0) ? 0 : scaled;
};

const safeSvgColor = (color: string | undefined, fallback: string): string => {
  if (color === "none") {
    return "none";
  }
  if (typeof color === "string" && isValidStudioChartHexColor(color)) {
    return color;
  }
  if (fallback === "none" || isValidStudioChartHexColor(fallback)) {
    return fallback;
  }
  return "#111827";
};

const getOwnResolvedAsset = (
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  assetId: string | undefined,
): StudioSlideResolvedAsset | undefined =>
  assetId !== undefined && Object.prototype.hasOwnProperty.call(resolvedAssets, assetId)
    ? resolvedAssets[assetId]
    : undefined;

const resolveAssetHref = (
  assetId: string | undefined,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  assetHrefById?: Readonly<Record<string, string>>,
): string | undefined => {
  if (assetId === undefined) {
    return undefined;
  }
  if (assetHrefById !== undefined && Object.prototype.hasOwnProperty.call(assetHrefById, assetId)) {
    const customHref = assetHrefById[assetId];
    return isSafeStudioRasterHref(customHref) ? customHref : undefined;
  }
  const asset = getOwnResolvedAsset(resolvedAssets, assetId);
  return asset !== undefined && isSafeStudioRasterDataUrl(asset.dataUrl)
    ? asset.dataUrl
    : undefined;
};

const textSegmentsSvg = (
  segments: ReadonlyArray<StudioSlideTextSegment>,
  theme: StudioSlideTheme,
): string =>
  segments
    .map((segment) => {
      const text = escapeSvgText(segment.text);
      const attrs = [
        segment.bold ? ` font-weight="700"` : "",
        segment.italic ? ` font-style="italic"` : "",
        segment.underline ? ` text-decoration="underline"` : "",
        segment.color !== undefined
          ? ` fill="${safeSvgColor(segment.color, theme.foreground)}"`
          : "",
      ].join("");
      return attrs.length > 0 ? `<tspan${attrs}>${text}</tspan>` : text;
    })
    .join("");

const renderTextElementSvg = (
  el: StudioSlideTextElement,
  theme: StudioSlideTheme,
  clipId: string,
): string => {
  const layout = layoutStudioSlideText(el);
  const fontSize = layout.fontSize;
  const fontCss = escapeSvgText(studioSlideFontCss(el.fontFamily ?? "sans", theme));
  const weight = studioSlideFontWeightNumber[el.fontWeight ?? "normal"];
  const fill = safeSvgColor(el.color, theme.foreground);
  const radius = el.borderRadius ?? 0;
  const parts: Array<string> = [
    `<g>`,
    `<defs><clipPath id="${clipId}"><rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(radius)}"/></clipPath></defs>`,
  ];

  if (el.backgroundColor !== undefined || el.borderColor !== undefined) {
    const bgFill = safeSvgColor(el.backgroundColor, "none");
    const stroke = safeSvgColor(el.borderColor, "none");
    const strokeWidth = el.borderColor !== undefined ? 1.5 : 0;
    parts.push(
      `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(radius)}" fill="${bgFill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`,
    );
  }

  parts.push(`<g clip-path="url(#${clipId})">`);
  const accentColor = safeSvgColor(theme.accent, "#2563EB");
  for (const line of layout.lines) {
    const textNode = `<text x="${round2(line.x)}" y="${round2(line.y)}" text-anchor="${line.anchor}" fill="${fill}" font-family="${fontCss}" font-size="${round2(fontSize)}" font-weight="${weight}">${textSegmentsSvg(line.segments, theme)}</text>`;
    if (!line.inBullet) {
      parts.push(textNode);
      continue;
    }
    parts.push(`<g>`);
    if (line.bulletAt !== null) {
      parts.push(
        `<text x="${round2(line.bulletAt.x)}" y="${round2(line.bulletAt.y)}" fill="${accentColor}" font-family="${fontCss}" font-size="${layout.bulletSize}">&#x25CF;</text>`,
      );
    }
    parts.push(textNode, `</g>`);
  }
  parts.push(`</g></g>`);
  return parts.join("");
};

const renderShapeElementSvg = (
  el: StudioSlideShapeElement,
  theme: StudioSlideTheme,
  clipId: string,
): string => {
  const fill = safeSvgColor(el.fill, el.shape === "line" ? "none" : theme.surface);
  const stroke = safeSvgColor(el.stroke, el.shape === "line" ? theme.border : "none");
  const strokeWidth = el.strokeWidth ?? (el.stroke !== undefined || el.shape === "line" ? 2 : 0);

  let geometry: string;
  if (el.shape === "line") {
    const lineStroke = stroke === "none" ? safeSvgColor(theme.border, "#D1D5DB") : stroke;
    const drawing = studioSlideLineDrawing(el);
    geometry = [
      `<line x1="${round2(drawing.from.x)}" y1="${round2(drawing.from.y)}" x2="${round2(drawing.to.x)}" y2="${round2(drawing.to.y)}" stroke="${lineStroke}" stroke-width="${round2(studioSlideLineWeight(el))}" stroke-linecap="round"/>`,
      ...drawing.heads.map(
        (head) =>
          `<polygon data-arrow-head="" points="${head.map((p) => `${round2(p.x)},${round2(p.y)}`).join(" ")}" fill="${lineStroke}"/>`,
      ),
    ].join("");
  } else if (el.shape === "ellipse") {
    geometry = `<ellipse cx="${round2(el.x + el.width / 2)}" cy="${round2(el.y + el.height / 2)}" rx="${round2(el.width / 2)}" ry="${round2(el.height / 2)}" fill="${fill}" stroke="${stroke}" stroke-width="${round2(strokeWidth)}"/>`;
  } else {
    const rx =
      el.shape === "pill"
        ? Math.min(el.width, el.height) / 2
        : el.shape === "roundRect"
          ? (el.borderRadius ?? 12)
          : (el.borderRadius ?? 0);
    geometry = `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(rx)}" fill="${fill}" stroke="${stroke}" stroke-width="${round2(strokeWidth)}"/>`;
  }

  const label = el.label;
  if (label === undefined || label.text.trim().length === 0) {
    return `<g>${geometry}</g>`;
  }

  const fontSize = label.fontSize ?? 16;
  const lineStep = fontSize * 1.3;
  const padX = el.shape === "ellipse" ? el.width * 0.18 : 12;
  const innerWidth = Math.max(fontSize, el.width - padX * 2);
  const lines = wrapStudioSlideText(label.text, innerWidth, fontSize, "sans");
  const totalHeight = lines.length * lineStep;
  const startY = el.y + (el.height - totalHeight) / 2 + fontSize * 0.82;
  const align = label.align ?? "center";
  const textX =
    align === "left"
      ? el.x + padX
      : align === "right"
        ? el.x + el.width - padX
        : el.x + el.width / 2;

  const fontCss = escapeSvgText(theme.sansFont);
  const labelFill = safeSvgColor(label.color, theme.foreground);
  const weight = studioSlideFontWeightNumber[label.fontWeight ?? "medium"];
  const anchor = studioSlideTextAnchor(align);

  const parts: Array<string> = [
    `<g>`,
    `<defs><clipPath id="${clipId}"><rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}"/></clipPath></defs>`,
    geometry,
    `<g clip-path="url(#${clipId})">`,
  ];
  for (let idx = 0; idx < lines.length; idx += 1) {
    parts.push(
      `<text x="${round2(textX)}" y="${round2(startY + idx * lineStep)}" text-anchor="${anchor}" fill="${labelFill}" font-family="${fontCss}" font-size="${round2(fontSize)}" font-weight="${weight}">${escapeSvgText(lines[idx]!)}</text>`,
    );
  }
  parts.push(`</g></g>`);
  return parts.join("");
};

const renderImageElementSvg = (
  el: StudioSlideImageElement,
  theme: StudioSlideTheme,
  href: string | undefined,
  clipId: string,
): string => {
  const radius = el.borderRadius ?? 0;
  if (!isSafeStudioRasterHref(href)) {
    return [
      `<g>`,
      `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(radius)}" fill="${safeSvgColor(theme.surface, "#F3F4F6")}" stroke="${safeSvgColor(theme.border, "#D1D5DB")}" stroke-width="1.5"/>`,
      `<text x="${round2(el.x + el.width / 2)}" y="${round2(el.y + el.height / 2 + 5)}" text-anchor="middle" fill="${safeSvgColor(theme.mutedForeground, "#6B7280")}" font-family="${escapeSvgText(theme.sansFont)}" font-size="14">Image unavailable</text>`,
      `</g>`,
    ].join("");
  }

  const cropped = studioSlideCroppedPictureRect(el);
  const picture = cropped ?? el;
  const preserveAspectRatio =
    cropped !== null ? "none" : el.fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";
  const titleNode =
    el.alt !== undefined && el.alt.length > 0 ? `<title>${escapeSvgText(el.alt)}</title>` : "";
  const border =
    el.stroke !== undefined && isValidStudioChartHexColor(el.stroke)
      ? `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(radius)}" fill="none" stroke="${el.stroke}" stroke-width="${round2(el.strokeWidth ?? 1)}"/>`
      : "";

  return [
    `<g>`,
    `<defs><clipPath id="${clipId}"><rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${round2(radius)}"/></clipPath></defs>`,
    `<image href="${href}" x="${round2(picture.x)}" y="${round2(picture.y)}" width="${round2(picture.width)}" height="${round2(picture.height)}" preserveAspectRatio="${preserveAspectRatio}" clip-path="url(#${clipId})" data-asset-id="${escapeSvgText(el.assetId)}">${titleNode}</image>`,
    border,
    `</g>`,
  ].join("");
};

const renderTableElementSvg = (
  el: StudioSlideTableElement,
  theme: StudioSlideTheme,
  clipId: string,
): string => {
  const fontSize = el.fontSize ?? studioSlideTableDefaultFontSize;
  const lineStep = fontSize * studioSlideTableLineHeight;
  const pad = studioSlideTableCellPadding;
  const headerFill = safeSvgColor(el.headerFill, theme.surface);
  const headerColor = safeSvgColor(el.headerColor, theme.foreground);
  const stripeFill = safeSvgColor(el.stripeFill, theme.surface);
  const borderColor = safeSvgColor(el.borderColor, theme.border);
  const cellColor = safeSvgColor(el.cellColor, theme.foreground);
  const bgFill = safeSvgColor(theme.background, "#FFFFFF");
  const fontCss = escapeSvgText(theme.sansFont);
  const layout = studioSlideTableLayout(el);
  const lines = studioSlideTableLines(el);
  const renderedHeight = Math.min(el.height, Math.max(0, layout.contentHeight));

  const parts: Array<string> = [
    `<g>`,
    `<defs><clipPath id="${clipId}"><rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="${studioSlideTableCornerRadius}"/></clipPath></defs>`,
    `<g clip-path="url(#${clipId})">`,
    `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(renderedHeight)}" fill="${bgFill}"/>`,
  ];

  for (let rIdx = 0; rIdx < el.rows.length; rIdx += 1) {
    const row = el.rows[rIdx]!;
    const { y: ry, height: rh } = layout.rows[rIdx] ?? { y: el.y, height: 32 };
    const kind = studioSlideTableRowKind(el, rIdx);
    const rowFill = kind === "header" ? headerFill : kind === "stripe" ? stripeFill : bgFill;
    parts.push(
      `<g><rect x="${round2(el.x)}" y="${round2(ry)}" width="${round2(el.width)}" height="${round2(rh)}" fill="${rowFill}"/>`,
    );
    for (let cIdx = 0; cIdx < row.length; cIdx += 1) {
      const fill = studioSlideTableCellFill(el, { row: rIdx, column: cIdx });
      const { x: cx, width: cw } = layout.columns[cIdx] ?? { x: el.x, width: 100 };
      if (fill !== null) {
        parts.push(
          `<rect x="${round2(cx)}" y="${round2(ry)}" width="${round2(cw)}" height="${round2(rh)}" fill="${safeSvgColor(fill, rowFill)}"/>`,
        );
      }
    }
    if (rIdx > 0 && lines.rows) {
      parts.push(
        `<line x1="${round2(el.x)}" y1="${round2(ry)}" x2="${round2(el.x + el.width)}" y2="${round2(ry)}" stroke="${borderColor}" stroke-width="1"/>`,
      );
    }
    for (let cIdx = 0; cIdx < row.length; cIdx += 1) {
      const cell = row[cIdx]!;
      const { x: cx, width: cw } = layout.columns[cIdx] ?? { x: el.x, width: 100 };
      const wrapped = wrapStudioSlideText(
        cell,
        Math.max(fontSize, cw - pad.x * 2),
        fontSize,
        "sans",
      );
      parts.push(`<g>`);
      if (cIdx > 0 && lines.columns) {
        parts.push(
          `<line x1="${round2(cx)}" y1="${round2(ry)}" x2="${round2(cx)}" y2="${round2(ry + rh)}" stroke="${borderColor}" stroke-width="1"/>`,
        );
      }
      const textFill = kind === "header" ? headerColor : cellColor;
      const weight = kind === "header" ? 600 : 400;
      const anchor = studioSlideTableTextAnchor(
        studioSlideTableColumnAlign(el, cIdx),
        { x: cx, width: cw },
        pad.x,
      );
      // Left is SVG's own default, so a deck without alignments draws as it always did.
      const anchorAttr = anchor.anchor === "start" ? "" : ` text-anchor="${anchor.anchor}"`;
      for (let lIdx = 0; lIdx < wrapped.length; lIdx += 1) {
        parts.push(
          `<text x="${round2(anchor.x)}" y="${round2(ry + pad.y + fontSize * 0.85 + lIdx * lineStep)}"${anchorAttr} fill="${textFill}" font-family="${fontCss}" font-size="${round2(fontSize)}" font-weight="${weight}">${escapeSvgText(wrapped[lIdx]!)}</text>`,
        );
      }
      parts.push(`</g>`);
    }
    parts.push(`</g>`);
  }

  if (lines.frame) {
    parts.push(
      `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(renderedHeight)}" rx="${studioSlideTableCornerRadius}" fill="none" stroke="${borderColor}" stroke-width="1.25"/>`,
    );
  }
  parts.push(`</g></g>`);
  return parts.join("");
};

const renderChartElementSvg = (
  el: StudioSlideChartElement,
  theme: StudioSlideTheme,
  charts: ReadonlyArray<StudioChartSpec>,
): string => {
  const spec =
    el.chart ?? (el.chartId !== undefined ? charts.find((c) => c.id === el.chartId) : undefined);
  const validated = spec !== undefined ? validateStudioChartSpec(spec) : null;
  if (validated === null || !validated.ok) {
    return [
      `<g>`,
      `<rect x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" rx="6" fill="${safeSvgColor(theme.surface, "#F3F4F6")}" stroke="${safeSvgColor(theme.border, "#D1D5DB")}" stroke-width="1.5"/>`,
      `<text x="${round2(el.x + el.width / 2)}" y="${round2(el.y + el.height / 2 + 5)}" text-anchor="middle" fill="${safeSvgColor(theme.mutedForeground, "#6B7280")}" font-family="${escapeSvgText(theme.sansFont)}" font-size="14">Chart unavailable</text>`,
      `</g>`,
    ].join("");
  }

  const layout = computeStudioChartLayout(validated.value, {
    width: Math.max(studioChartMinWidth, Math.round(el.width)),
    height: Math.max(studioChartMinHeight, Math.round(el.height)),
    theme: "light",
  });

  const bg = safeSvgColor(theme.background, "#FFFFFF");
  const fg = safeSvgColor(theme.foreground, "#111827");
  const muted = safeSvgColor(theme.mutedForeground, "#6B7280");
  const border = safeSvgColor(theme.border, "#D1D5DB");
  const font = escapeSvgText(theme.sansFont);
  const chartIdAttr = escapeSvgText(layout.chartId);

  const parts: Array<string> = [
    `<svg x="${round2(el.x)}" y="${round2(el.y)}" width="${round2(el.width)}" height="${round2(el.height)}" viewBox="0 0 ${layout.width} ${layout.height}" data-chart-id="${chartIdAttr}" data-chart-kind="${layout.kind}">`,
    `<rect x="0" y="0" width="${layout.width}" height="${layout.height}" fill="${bg}"/>`,
  ];

  if (layout.title !== null) {
    parts.push(
      `<text x="${layout.title.x}" y="${layout.title.y}" fill="${fg}" font-family="${font}" font-size="15" font-weight="600">${escapeSvgText(layout.title.text)}</text>`,
    );
  }
  if (layout.subtitle !== null) {
    parts.push(
      `<text x="${layout.subtitle.x}" y="${layout.subtitle.y}" fill="${muted}" font-family="${font}" font-size="12">${escapeSvgText(layout.subtitle.text)}</text>`,
    );
  }
  for (const g of layout.gridlines) {
    parts.push(
      `<line x1="${g.x1}" y1="${g.y1}" x2="${g.x2}" y2="${g.y2}" stroke="${border}" stroke-width="1"/>`,
    );
  }
  for (const a of layout.axes) {
    parts.push(
      `<line x1="${a.x1}" y1="${a.y1}" x2="${a.x2}" y2="${a.y2}" stroke="${muted}" stroke-width="1"/>`,
    );
  }
  for (const t of layout.yTicks) {
    parts.push(
      `<text x="${t.x}" y="${t.y}" text-anchor="${t.anchor}" fill="${muted}" font-family="${font}" font-size="11">${escapeSvgText(t.label)}</text>`,
    );
  }
  for (const t of layout.xTicks) {
    parts.push(
      `<text x="${t.x}" y="${t.y}" text-anchor="${t.anchor}" fill="${muted}" font-family="${font}" font-size="11">${escapeSvgText(t.label)}</text>`,
    );
  }
  for (const bar of layout.bars) {
    parts.push(
      `<rect x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" rx="2" fill="${escapeSvgText(bar.color)}" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(bar.seriesId)}" data-value="${bar.value}"/>`,
    );
  }
  for (const line of layout.lines) {
    const sId = escapeSvgText(line.seriesId);
    const color = escapeSvgText(line.color);
    if (line.areaPath !== null) {
      parts.push(
        `<path d="${line.areaPath}" fill="${color}" fill-opacity="0.2" data-chart-id="${chartIdAttr}" data-series-id="${sId}"/>`,
      );
    }
    if (line.strokePath.length > 0) {
      parts.push(
        `<path d="${line.strokePath}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" data-chart-id="${chartIdAttr}" data-series-id="${sId}"/>`,
      );
    }
    for (const pt of line.points) {
      parts.push(
        `<circle cx="${pt.cx}" cy="${pt.cy}" r="${pt.r}" fill="${escapeSvgText(pt.color)}" data-chart-id="${chartIdAttr}" data-series-id="${sId}" data-value="${pt.value}"/>`,
      );
    }
  }
  for (const slice of layout.slices) {
    parts.push(
      `<path d="${slice.path}" fill="${escapeSvgText(slice.color)}" stroke="${bg}" stroke-width="1.5" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(slice.seriesId)}" data-value="${slice.value}"/>`,
    );
  }
  for (const pt of layout.scatterPoints) {
    parts.push(
      `<circle cx="${pt.cx}" cy="${pt.cy}" r="${pt.r}" fill="${escapeSvgText(pt.color)}" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(pt.seriesId)}" data-value="${pt.value}"/>`,
    );
  }
  for (const label of layout.dataLabels) {
    parts.push(
      `<text x="${label.x}" y="${label.y}" text-anchor="${label.anchor}" fill="${fg}" font-family="${font}" font-size="10">${escapeSvgText(label.text)}</text>`,
    );
  }
  for (const item of layout.legend) {
    parts.push(
      `<rect x="${item.x}" y="${round2(item.y - 8)}" width="10" height="10" rx="2" fill="${escapeSvgText(item.color)}"/>`,
      `<text x="${round2(item.x + 15)}" y="${round2(item.y + 1)}" fill="${fg}" font-family="${font}" font-size="11">${escapeSvgText(item.label)}</text>`,
    );
  }
  parts.push(`</svg>`);
  return parts.join("");
};

export interface RenderStudioSlideSvgArgs {
  readonly slide: StudioSlide;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly assetHrefById?: Readonly<Record<string, string>>;
  readonly slideIndex: number;
}

/**
 * Renders a single 1280×720 Native Slide into a deterministic, self-contained
 * vector `<svg>` sharing the exact layout rules of `StudioSlideCanvas`.
 */
export const renderStudioSlideSvg = (args: RenderStudioSlideSvgArgs): string => {
  const { slide, theme, charts, resolvedAssets, assetHrefById, slideIndex } = args;
  const ordered = slide.elements
    .map((el, idx) => ({ el, idx }))
    .sort((a, b) => (a.el.zIndex ?? 0) - (b.el.zIndex ?? 0) || a.idx - b.idx);

  const bgHref = resolveAssetHref(slide.background?.assetId, resolvedAssets, assetHrefById);
  const bgColor = safeSvgColor(slide.background?.color, theme.background);
  const ariaLabel = escapeSvgText(slide.title ?? `Slide ${slideIndex + 1}`);

  const parts: Array<string> = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${studioSlideWidth} ${studioSlideHeight}" width="${studioSlideWidth}" height="${studioSlideHeight}" role="img" aria-label="${ariaLabel}" data-slide-id="${escapeSvgText(slide.id)}">`,
    `<rect x="0" y="0" width="${studioSlideWidth}" height="${studioSlideHeight}" fill="${bgColor}"/>`,
  ];

  if (bgHref !== undefined) {
    const bgAssetAttr =
      slide.background?.assetId !== undefined
        ? ` data-asset-id="${escapeSvgText(slide.background.assetId)}"`
        : "";
    parts.push(
      `<image href="${bgHref}" x="0" y="0" width="${studioSlideWidth}" height="${studioSlideHeight}" preserveAspectRatio="xMidYMid slice"${bgAssetAttr}/>`,
    );
  }

  for (let i = 0; i < ordered.length; i += 1) {
    const el = ordered[i]!.el;
    const clipId = `s${slideIndex}-clip-${i}`;
    const opacityAttr =
      el.opacity !== undefined && Number.isFinite(el.opacity) ? ` opacity="${el.opacity}"` : "";
    const transformAttr =
      el.rotation !== undefined && Number.isFinite(el.rotation) && el.rotation !== 0
        ? ` transform="rotate(${round2(el.rotation)} ${round2(el.x + el.width / 2)} ${round2(el.y + el.height / 2)})"`
        : "";

    let body: string;
    switch (el.kind) {
      case "text":
        body = renderTextElementSvg(el, theme, clipId);
        break;
      case "shape":
        body = renderShapeElementSvg(el, theme, clipId);
        break;
      case "image":
        body = renderImageElementSvg(
          el,
          theme,
          resolveAssetHref(el.assetId, resolvedAssets, assetHrefById),
          clipId,
        );
        break;
      case "table":
        body = renderTableElementSvg(el, theme, clipId);
        break;
      case "chart":
        body = renderChartElementSvg(el, theme, charts);
        break;
      default: {
        const exhaustive: never = el;
        void exhaustive;
        body = "";
      }
    }

    parts.push(
      `<g data-element-id="${escapeSvgText(el.id)}" data-element-kind="${el.kind}"${opacityAttr}${transformAttr}>${body}</g>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
};

export const studioCompanionPdfProvenanceVersion = 1 as const;

export interface StudioCompanionPdfProvenance {
  readonly schemaVersion: typeof studioCompanionPdfProvenanceVersion;
  readonly sourceFileId: string;
  readonly sourceVersionId: string;
  readonly sourceVersionNumber: number;
  readonly sourceSha256: string;
  readonly pdfSha256?: string;
}

export type StudioCompanionPdfVerificationFailureReason =
  | "missing_provenance"
  | "file_id_mismatch"
  | "version_id_mismatch"
  | "version_number_mismatch"
  | "source_sha256_mismatch"
  | "pdf_sha256_mismatch";

export type StudioCompanionPdfVerificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: StudioCompanionPdfVerificationFailureReason };

const companionMarkerPrefix = "ZekeStudioSlidesPdf/v1/";
const safeMarkerSegment = /^[A-Za-z0-9_.:-]{1,128}$/;
const sha256HexPattern = /^[0-9a-f]{64}$/i;

/** Formats a compact provenance marker embedded in companion PDF metadata. */
export const formatStudioCompanionPdfMarker = (provenance: StudioCompanionPdfProvenance): string =>
  `${companionMarkerPrefix}${provenance.sourceFileId}/${provenance.sourceVersionId}/${provenance.sourceVersionNumber}/${provenance.sourceSha256.toLowerCase()}`;

/** Parses a provenance marker produced by `formatStudioCompanionPdfMarker`. */
export const parseStudioCompanionPdfMarker = (
  marker: string | null | undefined,
): StudioCompanionPdfProvenance | null => {
  if (typeof marker !== "string" || !marker.startsWith(companionMarkerPrefix)) {
    return null;
  }
  const rest = marker.slice(companionMarkerPrefix.length);
  const parts = rest.split("/");
  if (parts.length !== 4) {
    return null;
  }
  const [sourceFileId, sourceVersionId, versionNumberRaw, sourceSha256] = parts;
  if (
    sourceFileId === undefined ||
    sourceVersionId === undefined ||
    versionNumberRaw === undefined ||
    sourceSha256 === undefined ||
    !safeMarkerSegment.test(sourceFileId) ||
    !safeMarkerSegment.test(sourceVersionId) ||
    !/^[1-9][0-9]{0,8}$/.test(versionNumberRaw) ||
    !sha256HexPattern.test(sourceSha256)
  ) {
    return null;
  }
  const sourceVersionNumber = Number.parseInt(versionNumberRaw, 10);
  if (!Number.isSafeInteger(sourceVersionNumber) || sourceVersionNumber < 1) {
    return null;
  }
  return {
    schemaVersion: studioCompanionPdfProvenanceVersion,
    sourceFileId,
    sourceVersionId,
    sourceVersionNumber,
    sourceSha256: sourceSha256.toLowerCase(),
  };
};

/**
 * Verifies that a companion PDF belongs strictly to the expected committed
 * `(sourceFileId, sourceVersionId, sourceVersionNumber, sourceSha256)` — and,
 * when provided on both sides, matches the expected PDF byte digest.
 */
export const verifyCompanionPdfProvenance = (
  actual: StudioCompanionPdfProvenance | null | undefined,
  expected: StudioCompanionPdfProvenance,
): StudioCompanionPdfVerificationResult => {
  if (actual === null || actual === undefined || actual.schemaVersion !== 1) {
    return { ok: false, reason: "missing_provenance" };
  }
  if (actual.sourceFileId !== expected.sourceFileId) {
    return { ok: false, reason: "file_id_mismatch" };
  }
  if (actual.sourceVersionId !== expected.sourceVersionId) {
    return { ok: false, reason: "version_id_mismatch" };
  }
  if (actual.sourceVersionNumber !== expected.sourceVersionNumber) {
    return { ok: false, reason: "version_number_mismatch" };
  }
  if (actual.sourceSha256.toLowerCase() !== expected.sourceSha256.toLowerCase()) {
    return { ok: false, reason: "source_sha256_mismatch" };
  }
  if (
    expected.pdfSha256 !== undefined &&
    (actual.pdfSha256 === undefined ||
      actual.pdfSha256.toLowerCase() !== expected.pdfSha256.toLowerCase())
  ) {
    return { ok: false, reason: "pdf_sha256_mismatch" };
  }
  return { ok: true };
};

export const studioMaxSlidesExportChartInstances = 64;
export const studioMaxSlidesExportChartDataPoints = 64_000;
export const studioMaxSlidesExportTableCells = 20_000;

export type StudioSlidesExportBudgetResult =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

/** The document's charts by id, the first of any repeated id winning, as a chart object looks them up. */
export const studioSlidesChartsById = (
  charts: ReadonlyArray<StudioChartSpec>,
): ReadonlyMap<string, StudioChartSpec> => {
  const chartById = new Map<string, StudioChartSpec>();
  for (const chart of charts) {
    if (!chartById.has(chart.id)) {
      chartById.set(chart.id, chart);
    }
  }
  return chartById;
};

/** The data points one chart object draws, as export counts them; none when its chart is missing. */
export const studioSlideChartElementDataPoints = (
  el: StudioSlideChartElement,
  chartById: ReadonlyMap<string, StudioChartSpec>,
): number => {
  const spec = el.chart ?? (el.chartId !== undefined ? chartById.get(el.chartId) : undefined);
  if (spec === undefined) {
    return 0;
  }
  let points = 0;
  for (const series of spec.series) {
    points += series.values.length;
  }
  return Math.max(points, spec.categories.length);
};

/** The chart objects a deck places and the data points they draw, as the export budget counts them. */
export const countStudioSlidesChartLoad = (
  deck: StudioSlidesDeck,
  charts: ReadonlyArray<StudioChartSpec>,
): { readonly placements: number; readonly points: number } => {
  const chartById = studioSlidesChartsById(charts);
  let placements = 0;
  let points = 0;
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.kind === "chart") {
        placements += 1;
        points += studioSlideChartElementDataPoints(el, chartById);
      }
    }
  }
  return { placements, points };
};

/**
 * O(elements) pre-materialization expansion guard preventing a small deck with
 * many repeated chart/table references from exploding into hundreds of megabytes
 * of SVG markup or embedded OOXML workbooks before output size checks run.
 */
export const checkStudioSlidesExportBudget = (
  deck: StudioSlidesDeck,
  charts: ReadonlyArray<StudioChartSpec>,
): StudioSlidesExportBudgetResult => {
  const chartById = studioSlidesChartsById(charts);

  let chartInstances = 0;
  let chartDataPoints = 0;
  let tableCells = 0;

  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      // Counts charts as countStudioSlidesChartLoad does, through the same per-object
      // helper, so the editor's limits match what export accepts.
      if (el.kind === "chart") {
        chartInstances += 1;
        if (chartInstances > studioMaxSlidesExportChartInstances) {
          return {
            ok: false,
            message: `Slides export exceeds maximum of ${studioMaxSlidesExportChartInstances} chart placements.`,
          };
        }
        chartDataPoints += studioSlideChartElementDataPoints(el, chartById);
        if (chartDataPoints > studioMaxSlidesExportChartDataPoints) {
          return {
            ok: false,
            message: `Slides export exceeds maximum of ${studioMaxSlidesExportChartDataPoints} cumulative chart data points.`,
          };
        }
      } else if (el.kind === "table") {
        for (const row of el.rows) {
          tableCells += row.length;
        }
        if (tableCells > studioMaxSlidesExportTableCells) {
          return {
            ok: false,
            message: `Slides export exceeds maximum of ${studioMaxSlidesExportTableCells} cumulative table cells.`,
          };
        }
      }
    }
  }

  return { ok: true };
};

export class StudioSlidesPrintLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioSlidesPrintLimitError";
  }
}

const utf8ByteLengthOf = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

export interface RenderStudioSlidesPrintHtmlArgs {
  readonly title: string;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly assetHrefById?: Readonly<Record<string, string>>;
  readonly provenance?: StudioCompanionPdfProvenance;
  readonly maxBytes?: number;
}

const printCsp = "default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';";

/**
 * Builds a self-contained static HTML print document for isolated Electron
 * `printToPDF` (`13.333333in × 7.5in` 16:9 widescreen, zero scripts, zero
 * external fetches, strict CSP).
 */
export const renderStudioSlidesPrintHtml = (args: RenderStudioSlidesPrintHtmlArgs): string => {
  const { title, deck, charts, resolvedAssets, assetHrefById, provenance, maxBytes } = args;

  const provenanceMeta =
    provenance !== undefined
      ? `<meta name="keywords" content="${escapeSvgText(formatStudioCompanionPdfMarker(provenance))}">`
      : "";

  const head = [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${printCsp}">`,
    `<meta name="author" content="Zeke Studio">`,
    provenanceMeta,
    `<title>${escapeSvgText(title)}</title>`,
    `<style>`,
    `@page { size: 13.333333in 7.5in; margin: 0; }`,
    `* { box-sizing: border-box; }`,
    `html, body { margin: 0; padding: 0; background: #ffffff; }`,
    `.slide-page { width: 13.333333in; height: 7.5in; overflow: hidden; page-break-after: always; break-after: page; }`,
    `.slide-page:last-child { page-break-after: auto; break-after: auto; }`,
    `.slide-page > svg { display: block; width: 100%; height: 100%; }`,
    `</style>`,
    `</head>`,
    `<body>`,
  ].join("");
  const tail = `</body></html>`;

  const chunks: Array<string> = [head];
  let totalBytes = utf8ByteLengthOf(head) + utf8ByteLengthOf(tail);
  if (maxBytes !== undefined && totalBytes > maxBytes) {
    throw new StudioSlidesPrintLimitError("Slides print document exceeds maximum export size.");
  }

  for (let slideIndex = 0; slideIndex < deck.slides.length; slideIndex += 1) {
    const slide = deck.slides[slideIndex]!;
    const svg = renderStudioSlideSvg({
      slide,
      theme: deck.theme,
      charts,
      resolvedAssets,
      ...(assetHrefById !== undefined ? { assetHrefById } : {}),
      slideIndex,
    });
    const section = `<section class="slide-page" data-slide-id="${escapeSvgText(slide.id)}">${svg}</section>`;
    totalBytes += utf8ByteLengthOf(section);
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      throw new StudioSlidesPrintLimitError("Slides print document exceeds maximum export size.");
    }
    chunks.push(section);
  }

  chunks.push(tail);
  return chunks.join("");
};
