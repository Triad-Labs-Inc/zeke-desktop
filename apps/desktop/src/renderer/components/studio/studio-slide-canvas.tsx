import {
  computeStudioChartLayout,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "@zeke/shared/studioCharts";
import {
  computeStudioTableRowHeights,
  resolveStudioTableColumnWidths,
  type StudioSlide,
  type StudioSlideChartElement,
  type StudioSlideFontFamily,
  type StudioSlideFontWeight,
  studioSlideHeight,
  type StudioSlideImageElement,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  type StudioSlideTextAlign,
  type StudioSlideTextElement,
  type StudioSlideTheme,
  studioSlideWidth,
  wrapStudioSlideText,
} from "@zeke/shared/studioSlides";
import { memo, useId, useMemo } from "react";
import type { StudioResolvedPreviewAsset } from "../../../studioIpc.ts";
import { cn } from "../../lib/utils.ts";
import { StudioChartSvgPrimitives } from "./studio-chart-svg.tsx";

export interface StudioSlideCanvasProps {
  readonly slide: StudioSlide;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>>;
  readonly compact?: boolean;
  readonly className?: string;
}

const fontWeightNumber: Readonly<Record<StudioSlideFontWeight, number>> = {
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
};

const textAnchorFor = (align: StudioSlideTextAlign | undefined): "start" | "middle" | "end" => {
  if (align === "center") return "middle";
  if (align === "right") return "end";
  return "start";
};

const resolveFontCss = (
  family: StudioSlideFontFamily | undefined,
  theme: StudioSlideTheme,
): string => {
  if (family === "serif") return theme.serifFont;
  if (family === "mono") return theme.monoFont;
  return theme.sansFont;
};

const safeRasterDataUrlPattern = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

const isSafeRasterDataUrl = (url: string | undefined): url is string =>
  typeof url === "string" && safeRasterDataUrlPattern.test(url);

const getOwnResolvedAsset = (
  resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>>,
  assetId: string | undefined,
): StudioResolvedPreviewAsset | undefined =>
  assetId !== undefined && Object.hasOwn(resolvedAssets, assetId)
    ? resolvedAssets[assetId]
    : undefined;

function TextElementSvg({
  el,
  theme,
  clipId,
}: {
  readonly el: StudioSlideTextElement;
  readonly theme: StudioSlideTheme;
  readonly clipId: string;
}) {
  const padding = el.padding ?? 8;
  const fontSize = el.fontSize ?? 20;
  const lineHeight = el.lineHeight ?? 1.35;
  const lineStep = fontSize * lineHeight;
  const fontFamily = el.fontFamily ?? "sans";
  const fontCss = resolveFontCss(fontFamily, theme);
  const weight = fontWeightNumber[el.fontWeight ?? "normal"];
  const align = el.align ?? "left";
  const anchor = textAnchorFor(align);
  const fill = el.color ?? theme.foreground;
  const innerWidth = Math.max(fontSize, el.width - padding * 2);

  const mainLines =
    el.text.trim().length > 0 ? wrapStudioSlideText(el.text, innerWidth, fontSize, fontFamily) : [];
  const bulletIndent = Math.round(fontSize * 1.15);
  const bulletWidth = Math.max(fontSize, innerWidth - bulletIndent);
  const gapPx = Math.round(fontSize * 0.3);

  interface LaidOutLine {
    readonly text: string;
    readonly yOffset: number;
    readonly isBulletStart: boolean;
    readonly indented: boolean;
  }

  const laidOut: Array<LaidOutLine> = [];
  let cursorY = 0;

  for (const line of mainLines) {
    laidOut.push({ text: line, yOffset: cursorY, isBulletStart: false, indented: false });
    cursorY += lineStep;
  }

  if (el.bullets !== undefined && el.bullets.length > 0) {
    if (mainLines.length > 0) {
      cursorY += gapPx;
    }
    for (let b = 0; b < el.bullets.length; b += 1) {
      if (b > 0) {
        cursorY += gapPx;
      }
      const bLines = wrapStudioSlideText(el.bullets[b]!, bulletWidth, fontSize, fontFamily);
      const effectiveLines = bLines.length > 0 ? bLines : [""];
      for (let i = 0; i < effectiveLines.length; i += 1) {
        laidOut.push({
          text: effectiveLines[i]!,
          yOffset: cursorY,
          isBulletStart: i === 0,
          indented: true,
        });
        cursorY += lineStep;
      }
    }
  }

  const contentHeight = cursorY;
  const availableHeight = Math.max(0, el.height - padding * 2);
  let startY = el.y + padding + fontSize * 0.85;
  if (el.verticalAlign === "middle") {
    startY = el.y + padding + Math.max(0, (availableHeight - contentHeight) / 2) + fontSize * 0.85;
  } else if (el.verticalAlign === "bottom") {
    startY = el.y + padding + Math.max(0, availableHeight - contentHeight) + fontSize * 0.85;
  }

  const baseTextX =
    align === "center"
      ? el.x + el.width / 2
      : align === "right"
        ? el.x + el.width - padding
        : el.x + padding;

  const radius = el.borderRadius ?? 0;

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={el.x} y={el.y} width={el.width} height={el.height} rx={radius} />
        </clipPath>
      </defs>
      {(el.backgroundColor !== undefined || el.borderColor !== undefined) && (
        <rect
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          rx={radius}
          fill={el.backgroundColor ?? "none"}
          stroke={el.borderColor ?? "none"}
          strokeWidth={el.borderColor !== undefined ? 1.5 : 0}
        />
      )}
      <g clipPath={`url(#${clipId})`}>
        {laidOut.map((item, idx) => {
          const yPos = startY + item.yOffset;
          if (item.indented) {
            const bulletX = el.x + padding;
            const textX = bulletX + bulletIndent;
            return (
              <g key={idx}>
                {item.isBulletStart ? (
                  <text
                    x={bulletX + fontSize * 0.25}
                    y={yPos - fontSize * 0.08}
                    fill={theme.accent}
                    fontFamily={fontCss}
                    fontSize={Math.max(8, Math.round(fontSize * 0.55))}
                  >
                    ●
                  </text>
                ) : null}
                <text
                  x={textX}
                  y={yPos}
                  textAnchor="start"
                  fill={fill}
                  fontFamily={fontCss}
                  fontSize={fontSize}
                  fontWeight={weight}
                >
                  {item.text}
                </text>
              </g>
            );
          }
          return (
            <text
              key={idx}
              x={baseTextX}
              y={yPos}
              textAnchor={anchor}
              fill={fill}
              fontFamily={fontCss}
              fontSize={fontSize}
              fontWeight={weight}
            >
              {item.text}
            </text>
          );
        })}
      </g>
    </g>
  );
}

function ShapeElementSvg({
  el,
  theme,
  clipId,
}: {
  readonly el: StudioSlideShapeElement;
  readonly theme: StudioSlideTheme;
  readonly clipId: string;
}) {
  const fill = el.fill ?? (el.shape === "line" ? "none" : theme.surface);
  const stroke = el.stroke ?? (el.shape === "line" ? theme.border : "none");
  const strokeWidth = el.strokeWidth ?? (el.stroke !== undefined || el.shape === "line" ? 2 : 0);

  let geometryNode = null;
  if (el.shape === "line") {
    geometryNode = (
      <line
        x1={el.x}
        y1={el.y}
        x2={el.x + el.width}
        y2={el.y + el.height}
        stroke={stroke === "none" ? theme.border : stroke}
        strokeWidth={Math.max(1, strokeWidth)}
        strokeLinecap="round"
      />
    );
  } else if (el.shape === "ellipse") {
    geometryNode = (
      <ellipse
        cx={el.x + el.width / 2}
        cy={el.y + el.height / 2}
        rx={el.width / 2}
        ry={el.height / 2}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
      />
    );
  } else {
    const rx =
      el.shape === "pill"
        ? Math.min(el.width, el.height) / 2
        : el.shape === "roundRect"
          ? (el.borderRadius ?? 12)
          : (el.borderRadius ?? 0);
    geometryNode = (
      <rect
        x={el.x}
        y={el.y}
        width={el.width}
        height={el.height}
        rx={rx}
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
      />
    );
  }

  const label = el.label;
  if (label === undefined || label.text.trim().length === 0) {
    return <g>{geometryNode}</g>;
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

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={el.x} y={el.y} width={el.width} height={el.height} />
        </clipPath>
      </defs>
      {geometryNode}
      <g clipPath={`url(#${clipId})`}>
        {lines.map((line, idx) => (
          <text
            key={idx}
            x={textX}
            y={startY + idx * lineStep}
            textAnchor={textAnchorFor(align)}
            fill={label.color ?? theme.foreground}
            fontFamily={theme.sansFont}
            fontSize={fontSize}
            fontWeight={fontWeightNumber[label.fontWeight ?? "medium"]}
          >
            {line}
          </text>
        ))}
      </g>
    </g>
  );
}

function ImageElementSvg({
  el,
  theme,
  asset,
  clipId,
}: {
  readonly el: StudioSlideImageElement;
  readonly theme: StudioSlideTheme;
  readonly asset: StudioResolvedPreviewAsset | undefined;
  readonly clipId: string;
}) {
  const radius = el.borderRadius ?? 0;
  if (asset === undefined || !isSafeRasterDataUrl(asset.dataUrl)) {
    return (
      <g>
        <rect
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          rx={radius}
          fill={theme.surface}
          stroke={theme.border}
          strokeWidth={1.5}
        />
        <text
          x={el.x + el.width / 2}
          y={el.y + el.height / 2 + 5}
          textAnchor="middle"
          fill={theme.mutedForeground}
          fontFamily={theme.sansFont}
          fontSize={14}
        >
          Image unavailable
        </text>
      </g>
    );
  }

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={el.x} y={el.y} width={el.width} height={el.height} rx={radius} />
        </clipPath>
      </defs>
      <image
        href={asset.dataUrl}
        x={el.x}
        y={el.y}
        width={el.width}
        height={el.height}
        preserveAspectRatio={el.fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"}
        clipPath={`url(#${clipId})`}
        data-asset-id={el.assetId}
      >
        {el.alt !== undefined && el.alt.length > 0 ? <title>{el.alt}</title> : null}
      </image>
    </g>
  );
}

function TableElementSvg({
  el,
  theme,
  clipId,
}: {
  readonly el: StudioSlideTableElement;
  readonly theme: StudioSlideTheme;
  readonly clipId: string;
}) {
  const fontSize = el.fontSize ?? 14;
  const lineStep = fontSize * 1.3;
  const cellPadX = 10;
  const cellPadY = 8;
  const hasHeader = el.headerRow !== false;
  const headerFill = el.headerFill ?? theme.surface;
  const headerColor = el.headerColor ?? theme.foreground;
  const stripeFill = el.stripeFill ?? theme.surface;
  const borderColor = el.borderColor ?? theme.border;
  const cellColor = el.cellColor ?? theme.foreground;

  const colWidths = resolveStudioTableColumnWidths(el);
  const rowHeights = computeStudioTableRowHeights(el);
  const colOffsets: Array<number> = [];
  let xCursor = el.x;
  for (const w of colWidths) {
    colOffsets.push(xCursor);
    xCursor += w;
  }

  const rowOffsets: Array<number> = [];
  let yCursor = el.y;
  for (const h of rowHeights) {
    rowOffsets.push(yCursor);
    yCursor += h;
  }
  const renderedHeight = Math.min(el.height, Math.max(0, yCursor - el.y));

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={el.x} y={el.y} width={el.width} height={el.height} rx={4} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect x={el.x} y={el.y} width={el.width} height={renderedHeight} fill={theme.background} />
        {el.rows.map((row, rIdx) => {
          const ry = rowOffsets[rIdx] ?? el.y;
          const rh = rowHeights[rIdx] ?? 32;
          const isHeader = hasHeader && rIdx === 0;
          const isStriped = !isHeader && (hasHeader ? rIdx % 2 === 0 : rIdx % 2 === 1);
          const rowFill = isHeader ? headerFill : isStriped ? stripeFill : theme.background;
          return (
            <g key={rIdx}>
              <rect x={el.x} y={ry} width={el.width} height={rh} fill={rowFill} />
              {rIdx > 0 ? (
                <line
                  x1={el.x}
                  y1={ry}
                  x2={el.x + el.width}
                  y2={ry}
                  stroke={borderColor}
                  strokeWidth={1}
                />
              ) : null}
              {row.map((cell, cIdx) => {
                const cx = colOffsets[cIdx] ?? el.x;
                const cw = colWidths[cIdx] ?? 100;
                const wrapped = wrapStudioSlideText(
                  cell,
                  Math.max(fontSize, cw - cellPadX * 2),
                  fontSize,
                  "sans",
                );
                return (
                  <g key={cIdx}>
                    {cIdx > 0 ? (
                      <line
                        x1={cx}
                        y1={ry}
                        x2={cx}
                        y2={ry + rh}
                        stroke={borderColor}
                        strokeWidth={1}
                      />
                    ) : null}
                    {wrapped.map((line, lIdx) => (
                      <text
                        key={lIdx}
                        x={cx + cellPadX}
                        y={ry + cellPadY + fontSize * 0.85 + lIdx * lineStep}
                        fill={isHeader ? headerColor : cellColor}
                        fontFamily={theme.sansFont}
                        fontSize={fontSize}
                        fontWeight={isHeader ? 600 : 400}
                      >
                        {line}
                      </text>
                    ))}
                  </g>
                );
              })}
            </g>
          );
        })}
        <rect
          x={el.x}
          y={el.y}
          width={el.width}
          height={renderedHeight}
          rx={4}
          fill="none"
          stroke={borderColor}
          strokeWidth={1.25}
        />
      </g>
    </g>
  );
}

function ChartElementSvg({
  el,
  theme,
  charts,
}: {
  readonly el: StudioSlideChartElement;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
}) {
  const spec =
    el.chart ?? (el.chartId !== undefined ? charts.find((c) => c.id === el.chartId) : undefined);

  const layout = useMemo(() => {
    if (spec === undefined) {
      return null;
    }
    const validated = validateStudioChartSpec(spec);
    if (!validated.ok) {
      return null;
    }
    return computeStudioChartLayout(validated.value, {
      width: Math.max(studioChartMinWidth, Math.round(el.width)),
      height: Math.max(studioChartMinHeight, Math.round(el.height)),
      theme: "light",
    });
  }, [spec, el.width, el.height]);

  if (layout === null) {
    return (
      <g>
        <rect
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          rx={6}
          fill={theme.surface}
          stroke={theme.border}
          strokeWidth={1.5}
        />
        <text
          x={el.x + el.width / 2}
          y={el.y + el.height / 2 + 5}
          textAnchor="middle"
          fill={theme.mutedForeground}
          fontFamily={theme.sansFont}
          fontSize={14}
        >
          Chart unavailable
        </text>
      </g>
    );
  }

  return (
    <svg
      x={el.x}
      y={el.y}
      width={el.width}
      height={el.height}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      data-chart-id={layout.chartId}
      data-chart-kind={layout.kind}
    >
      <StudioChartSvgPrimitives
        layout={layout}
        backgroundFill={theme.background}
        foregroundFill={theme.foreground}
        mutedFill={theme.mutedForeground}
        borderStroke={theme.border}
        fontFamily={theme.sansFont}
      />
    </svg>
  );
}

/**
 * Pure React + SVG renderer for a single 1280×720 Native Slide.
 * Zero Effect imports, zero external network loads, zero manual editing chrome.
 */
export const StudioSlideCanvas = memo(function StudioSlideCanvas({
  slide,
  theme,
  charts,
  resolvedAssets,
  compact = false,
  className,
}: StudioSlideCanvasProps) {
  const idPrefix = useId().replaceAll(":", "");

  const orderedElements = useMemo(
    () =>
      slide.elements
        .map((el, idx) => ({ el, idx }))
        .toSorted((a, b) => (a.el.zIndex ?? 0) - (b.el.zIndex ?? 0) || a.idx - b.idx)
        .map((entry) => entry.el),
    [slide.elements],
  );

  const bgAsset = getOwnResolvedAsset(resolvedAssets, slide.background?.assetId);
  const bgColor = slide.background?.color ?? theme.background;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${studioSlideWidth} ${studioSlideHeight}`}
      role={compact ? undefined : "img"}
      aria-hidden={compact ? "true" : undefined}
      aria-label={compact ? undefined : (slide.title ?? `Slide ${slide.id}`)}
      data-slide-id={slide.id}
      className={cn(
        "block aspect-video w-full select-none overflow-hidden rounded-md border border-border bg-white",
        compact ? "shadow-none" : "shadow-sm",
        className,
      )}
    >
      <rect x={0} y={0} width={studioSlideWidth} height={studioSlideHeight} fill={bgColor} />
      {bgAsset !== undefined && isSafeRasterDataUrl(bgAsset.dataUrl) ? (
        <image
          href={bgAsset.dataUrl}
          x={0}
          y={0}
          width={studioSlideWidth}
          height={studioSlideHeight}
          preserveAspectRatio="xMidYMid slice"
          data-asset-id={slide.background?.assetId}
        />
      ) : null}

      {orderedElements.map((el, idx) => {
        const clipId = `${idPrefix}-clip-${idx}`;
        const transform =
          el.rotation !== undefined && el.rotation !== 0
            ? `rotate(${el.rotation} ${el.x + el.width / 2} ${el.y + el.height / 2})`
            : undefined;
        return (
          <g
            key={el.id}
            data-element-id={el.id}
            data-element-kind={el.kind}
            opacity={el.opacity}
            transform={transform}
          >
            {el.kind === "text" ? (
              <TextElementSvg el={el} theme={theme} clipId={clipId} />
            ) : el.kind === "shape" ? (
              <ShapeElementSvg el={el} theme={theme} clipId={clipId} />
            ) : el.kind === "image" ? (
              <ImageElementSvg
                el={el}
                theme={theme}
                asset={getOwnResolvedAsset(resolvedAssets, el.assetId)}
                clipId={clipId}
              />
            ) : el.kind === "table" ? (
              <TableElementSvg el={el} theme={theme} clipId={clipId} />
            ) : (
              <ChartElementSvg el={el} theme={theme} charts={charts} />
            )}
          </g>
        );
      })}
    </svg>
  );
});
