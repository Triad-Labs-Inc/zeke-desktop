import { readDocImageUrl } from "@zeke/shared/docImageRules";
import {
  computeStudioChartLayout,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "@zeke/shared/studioCharts";
import {
  layoutStudioSlideText,
  type StudioSlide,
  type StudioSlideChartElement,
  type StudioSlideElement,
  studioSlideFontCss,
  studioSlideFontWeightNumber,
  studioSlideHeight,
  type StudioSlideImageElement,
  type StudioSlideResolvedAsset,
  type StudioSlideShapeElement,
  type StudioSlideTableElement,
  studioSlideTableCellPadding,
  studioSlideTableDefaultFontSize,
  studioSlideTableLineHeight,
  type StudioSlideTextElement,
  type StudioSlideTextSegment,
  type StudioSlideTheme,
  studioSlideTextAnchor,
  studioSlideWidth,
  wrapStudioSlideText,
} from "@zeke/shared/studioSlides";
import { elementsBottomUp } from "@zeke/shared/studioSlidesGeometry";
import {
  studioSlideCroppedPictureRect,
  studioSlideLineDrawing,
  studioSlideLineWeight,
} from "@zeke/shared/studioSlidesObjects";
import {
  type StudioSlideTableCell,
  studioSlideTableCellFill,
  studioSlideTableColumnAlign,
  studioSlideTableLayout,
  studioSlideTableLines,
  studioSlideTableRowKind,
  studioSlideTableTextAnchor,
} from "@zeke/shared/studioSlidesTables";
import { memo, useId, useMemo } from "react";
import { cn } from "../../lib/utils.ts";
import { StudioChartSvgPrimitives } from "./studio-chart-svg.tsx";

export interface StudioSlideCanvasProps {
  readonly slide: StudioSlide;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly compact?: boolean;
  readonly className?: string;
  /** A text box being edited: its text is left out, as the editor draws it in place. */
  readonly editingTextId?: string | null;
  /** A table cell being typed in: its text is left out, as the editor draws it in place. */
  readonly editingCell?: (StudioSlideTableCell & { readonly elementId: string }) | null;
  /**
   * Outlines each empty text box, such as a layout's starter box, with a
   * hint to type in it. Only the editor shows them; thumbnails, presenting
   * and exports never do.
   */
  readonly emptyTextHints?: boolean;
}

const isEmptyText = (el: StudioSlideTextElement): boolean =>
  el.paragraphs.every((paragraph) => paragraph.runs.every((run) => run.text.length === 0));

/** An empty text box's outline and hint, in the theme's muted colour. */
function EmptyTextHint({
  el,
  theme,
}: {
  readonly el: StudioSlideTextElement;
  readonly theme: StudioSlideTheme;
}) {
  const fontSize = Math.min(el.fontSize ?? 24, 40);
  const align = el.align ?? "left";
  const inset = 12;
  const x =
    align === "center"
      ? el.x + el.width / 2
      : align === "right"
        ? el.x + el.width - inset
        : el.x + inset;
  return (
    <g data-empty-text-hint="" aria-hidden="true">
      <rect
        x={el.x}
        y={el.y}
        width={el.width}
        height={el.height}
        fill="none"
        stroke={theme.mutedForeground}
        strokeOpacity={0.5}
        strokeDasharray="6 6"
        vectorEffect="non-scaling-stroke"
      />
      <text
        x={x}
        y={el.y + el.height / 2 + fontSize * 0.35}
        textAnchor={align === "center" ? "middle" : align === "right" ? "end" : "start"}
        fill={theme.mutedForeground}
        fontFamily={studioSlideFontCss(el.fontFamily ?? "sans", theme)}
        fontSize={fontSize}
      >
        Click to add text
      </text>
    </g>
  );
}

const safeRasterDataUrlPattern = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

const isSafeRasterDataUrl = (url: string | undefined): url is string =>
  typeof url === "string" && safeRasterDataUrlPattern.test(url);

/**
 * A picture address a slide may draw: a raster data URL (Studio's), or a
 * Space deck's doc image address (`zeke-file://doc-image/…`, read back
 * whole by `readDocImageUrl`), which main answers with the account's
 * token. Never any other scheme, host or file.
 */
export const isSafeSlideImageUrl = (url: string | undefined): url is string =>
  isSafeRasterDataUrl(url) || (typeof url === "string" && readDocImageUrl(url) !== undefined);

const getOwnResolvedAsset = (
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
  assetId: string | undefined,
): StudioSlideResolvedAsset | undefined =>
  assetId !== undefined && Object.hasOwn(resolvedAssets, assetId)
    ? resolvedAssets[assetId]
    : undefined;

function TextSegments({ segments }: { readonly segments: ReadonlyArray<StudioSlideTextSegment> }) {
  return segments.map((segment, idx) =>
    segment.bold || segment.italic || segment.underline || segment.color !== undefined ? (
      <tspan
        key={idx}
        fontWeight={segment.bold ? 700 : undefined}
        fontStyle={segment.italic ? "italic" : undefined}
        textDecoration={segment.underline ? "underline" : undefined}
        fill={segment.color}
      >
        {segment.text}
      </tspan>
    ) : (
      segment.text
    ),
  );
}

function TextElementSvg({
  el,
  theme,
  clipId,
  hideText,
}: {
  readonly el: StudioSlideTextElement;
  readonly theme: StudioSlideTheme;
  readonly clipId: string;
  readonly hideText: boolean;
}) {
  const layout = layoutStudioSlideText(el);
  const fontCss = studioSlideFontCss(el.fontFamily ?? "sans", theme);
  const weight = studioSlideFontWeightNumber[el.fontWeight ?? "normal"];
  const fill = el.color ?? theme.foreground;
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
      <g clipPath={`url(#${clipId})`} display={hideText ? "none" : undefined}>
        {layout.lines.map((line, idx) => {
          const textNode = (
            <text
              key={idx}
              x={line.x}
              y={line.y}
              textAnchor={line.anchor}
              fill={fill}
              fontFamily={fontCss}
              fontSize={layout.fontSize}
              fontWeight={weight}
            >
              <TextSegments segments={line.segments} />
            </text>
          );
          if (!line.inBullet) {
            return textNode;
          }
          return (
            <g key={idx}>
              {line.bulletAt !== null ? (
                <text
                  x={line.bulletAt.x}
                  y={line.bulletAt.y}
                  fill={theme.accent}
                  fontFamily={fontCss}
                  fontSize={layout.bulletSize}
                >
                  ●
                </text>
              ) : null}
              {textNode}
            </g>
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
    const lineColor = stroke === "none" ? theme.border : stroke;
    const drawing = studioSlideLineDrawing(el);
    geometryNode = (
      <>
        <line
          x1={drawing.from.x}
          y1={drawing.from.y}
          x2={drawing.to.x}
          y2={drawing.to.y}
          stroke={lineColor}
          strokeWidth={studioSlideLineWeight(el)}
          strokeLinecap="round"
        />
        {drawing.heads.map((head, idx) => (
          <polygon
            key={idx}
            data-arrow-head=""
            points={head.map((point) => `${point.x},${point.y}`).join(" ")}
            fill={lineColor}
          />
        ))}
      </>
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
            textAnchor={studioSlideTextAnchor(align)}
            fill={label.color ?? theme.foreground}
            fontFamily={theme.sansFont}
            fontSize={fontSize}
            fontWeight={studioSlideFontWeightNumber[label.fontWeight ?? "medium"]}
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
  readonly asset: StudioSlideResolvedAsset | undefined;
  readonly clipId: string;
}) {
  const radius = el.borderRadius ?? 0;
  if (asset === undefined || !isSafeSlideImageUrl(asset.dataUrl)) {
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

  const cropped = studioSlideCroppedPictureRect(el);
  const picture = cropped ?? el;
  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={el.x} y={el.y} width={el.width} height={el.height} rx={radius} />
        </clipPath>
      </defs>
      <image
        href={asset.dataUrl}
        x={picture.x}
        y={picture.y}
        width={picture.width}
        height={picture.height}
        preserveAspectRatio={
          cropped !== null ? "none" : el.fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"
        }
        clipPath={`url(#${clipId})`}
        data-asset-id={el.assetId}
      >
        {el.alt !== undefined && el.alt.length > 0 ? <title>{el.alt}</title> : null}
      </image>
      {el.stroke !== undefined ? (
        <rect
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          rx={radius}
          fill="none"
          stroke={el.stroke}
          strokeWidth={el.strokeWidth ?? 1}
        />
      ) : null}
    </g>
  );
}

function TableElementSvg({
  el,
  theme,
  clipId,
  hiddenCell,
}: {
  readonly el: StudioSlideTableElement;
  readonly theme: StudioSlideTheme;
  readonly clipId: string;
  /** The cell being typed in, whose text the editor shows instead. */
  readonly hiddenCell: StudioSlideTableCell | null;
}) {
  const fontSize = el.fontSize ?? studioSlideTableDefaultFontSize;
  const lineStep = fontSize * studioSlideTableLineHeight;
  const pad = studioSlideTableCellPadding;
  const headerFill = el.headerFill ?? theme.surface;
  const headerColor = el.headerColor ?? theme.foreground;
  const stripeFill = el.stripeFill ?? theme.surface;
  const borderColor = el.borderColor ?? theme.border;
  const cellColor = el.cellColor ?? theme.foreground;
  const layout = studioSlideTableLayout(el);
  const lines = studioSlideTableLines(el);
  const renderedHeight = Math.min(el.height, Math.max(0, layout.contentHeight));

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
          const { y: ry, height: rh } = layout.rows[rIdx] ?? { y: el.y, height: 32 };
          const kind = studioSlideTableRowKind(el, rIdx);
          const rowFill =
            kind === "header" ? headerFill : kind === "stripe" ? stripeFill : theme.background;
          return (
            <g key={rIdx}>
              <rect x={el.x} y={ry} width={el.width} height={rh} fill={rowFill} />
              {row.map((_cell, cIdx) => {
                const fill = studioSlideTableCellFill(el, { row: rIdx, column: cIdx });
                const column = layout.columns[cIdx];
                return fill !== null && column !== undefined ? (
                  <rect
                    key={cIdx}
                    x={column.x}
                    y={ry}
                    width={column.width}
                    height={rh}
                    fill={fill}
                  />
                ) : null;
              })}
              {rIdx > 0 && lines.rows ? (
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
                const { x: cx, width: cw } = layout.columns[cIdx] ?? { x: el.x, width: 100 };
                const hidden = hiddenCell?.row === rIdx && hiddenCell.column === cIdx;
                const wrapped = hidden
                  ? []
                  : wrapStudioSlideText(cell, Math.max(fontSize, cw - pad.x * 2), fontSize, "sans");
                const anchor = studioSlideTableTextAnchor(
                  studioSlideTableColumnAlign(el, cIdx),
                  { x: cx, width: cw },
                  pad.x,
                );
                return (
                  <g key={cIdx}>
                    {cIdx > 0 && lines.columns ? (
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
                        x={anchor.x}
                        y={ry + pad.y + fontSize * 0.85 + lIdx * lineStep}
                        textAnchor={anchor.anchor === "start" ? undefined : anchor.anchor}
                        fill={kind === "header" ? headerColor : cellColor}
                        fontFamily={theme.sansFont}
                        fontSize={fontSize}
                        fontWeight={kind === "header" ? 600 : 400}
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
        {lines.frame ? (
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
        ) : null}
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
 * One object on the slide. It redraws only when it changes, so dragging a few
 * objects on a busy slide stays smooth.
 */
const SlideElementSvg = memo(function SlideElementSvg({
  el,
  theme,
  charts,
  asset,
  clipId,
  hideText,
  hiddenCell,
  hint,
}: {
  readonly el: StudioSlideElement;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly asset: StudioSlideResolvedAsset | undefined;
  readonly clipId: string;
  readonly hideText: boolean;
  readonly hiddenCell: StudioSlideTableCell | null;
  readonly hint: boolean;
}) {
  const transform =
    el.rotation !== undefined && el.rotation !== 0
      ? `rotate(${el.rotation} ${el.x + el.width / 2} ${el.y + el.height / 2})`
      : undefined;
  return (
    <g
      data-element-id={el.id}
      data-element-kind={el.kind}
      opacity={el.opacity}
      transform={transform}
    >
      {el.kind === "text" ? (
        <>
          <TextElementSvg el={el} theme={theme} clipId={clipId} hideText={hideText} />
          {hint && !hideText && isEmptyText(el) ? <EmptyTextHint el={el} theme={theme} /> : null}
        </>
      ) : el.kind === "shape" ? (
        <ShapeElementSvg el={el} theme={theme} clipId={clipId} />
      ) : el.kind === "image" ? (
        <ImageElementSvg el={el} theme={theme} asset={asset} clipId={clipId} />
      ) : el.kind === "table" ? (
        <TableElementSvg el={el} theme={theme} clipId={clipId} hiddenCell={hiddenCell} />
      ) : (
        <ChartElementSvg el={el} theme={theme} charts={charts} />
      )}
    </g>
  );
});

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
  editingTextId = null,
  editingCell = null,
  emptyTextHints = false,
}: StudioSlideCanvasProps) {
  const idPrefix = useId().replaceAll(":", "");

  const orderedElements = useMemo(() => elementsBottomUp(slide.elements), [slide.elements]);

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
      {bgAsset !== undefined && isSafeSlideImageUrl(bgAsset.dataUrl) ? (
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

      {orderedElements.map((el, idx) => (
        <SlideElementSvg
          key={el.id}
          el={el}
          theme={theme}
          charts={charts}
          asset={el.kind === "image" ? getOwnResolvedAsset(resolvedAssets, el.assetId) : undefined}
          clipId={`${idPrefix}-clip-${idx}`}
          hideText={el.id === editingTextId}
          hiddenCell={el.id === editingCell?.elementId ? editingCell : null}
          hint={emptyTextHints}
        />
      ))}
    </svg>
  );
});
