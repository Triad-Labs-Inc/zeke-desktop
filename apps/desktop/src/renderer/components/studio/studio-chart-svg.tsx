import {
  computeStudioChartLayout,
  type StudioChartLayout,
  type StudioChartRenderOptions,
  type StudioChartSpec,
  validateStudioChartSpec,
} from "@zeke/shared/studioCharts";
import { memo, useMemo } from "react";

export interface StudioChartSvgProps extends StudioChartRenderOptions {
  readonly spec: StudioChartSpec;
  readonly className?: string;
}

/**
 * Pure SVG primitives for a precomputed `StudioChartLayout`, shared by
 * standalone `<StudioChartSvg>` and embedded slide charts in `<StudioSlideCanvas>`.
 */
export const StudioChartSvgPrimitives = memo(function StudioChartSvgPrimitives({
  layout,
  backgroundFill = "var(--card, #ffffff)",
  foregroundFill = "var(--foreground, #37352f)",
  mutedFill = "var(--muted-foreground, #72716e)",
  borderStroke = "var(--border, #e9e9e7)",
  // Named, not the text token: a chart looks the same whatever font the window is in.
  fontFamily = '"Geist Variable", "Geist", system-ui, sans-serif',
}: {
  readonly layout: StudioChartLayout;
  readonly backgroundFill?: string;
  readonly foregroundFill?: string;
  readonly mutedFill?: string;
  readonly borderStroke?: string;
  readonly fontFamily?: string;
}) {
  return (
    <>
      <rect x={0} y={0} width={layout.width} height={layout.height} fill={backgroundFill} />

      {layout.title !== null && (
        <text
          x={layout.title.x}
          y={layout.title.y}
          fill={foregroundFill}
          fontFamily={fontFamily}
          fontSize={15}
          fontWeight={600}
        >
          {layout.title.text}
        </text>
      )}

      {layout.subtitle !== null && (
        <text
          x={layout.subtitle.x}
          y={layout.subtitle.y}
          fill={mutedFill}
          fontFamily={fontFamily}
          fontSize={12}
        >
          {layout.subtitle.text}
        </text>
      )}

      {layout.gridlines.map((line, index) => (
        <line
          key={`grid-${index}`}
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
          stroke={borderStroke}
          strokeWidth={1}
        />
      ))}

      {layout.axes.map((axis, index) => (
        <line
          key={`axis-${index}`}
          x1={axis.x1}
          y1={axis.y1}
          x2={axis.x2}
          y2={axis.y2}
          stroke={mutedFill}
          strokeWidth={1}
        />
      ))}

      {layout.yTicks.map((tick, index) => (
        <text
          key={`ytick-${index}`}
          x={tick.x}
          y={tick.y}
          textAnchor={tick.anchor}
          fill={mutedFill}
          fontFamily={fontFamily}
          fontSize={11}
        >
          {tick.label}
        </text>
      ))}

      {layout.xTicks.map((tick, index) => (
        <text
          key={`xtick-${index}`}
          x={tick.x}
          y={tick.y}
          textAnchor={tick.anchor}
          fill={mutedFill}
          fontFamily={fontFamily}
          fontSize={11}
        >
          {tick.label}
        </text>
      ))}

      {layout.bars.map((bar) => (
        <rect
          key={`bar-${bar.seriesId}-${bar.categoryIndex}`}
          x={bar.x}
          y={bar.y}
          width={bar.width}
          height={bar.height}
          rx={2}
          fill={bar.cssColor}
          data-chart-id={layout.chartId}
          data-series-id={bar.seriesId}
          data-value={bar.value}
        />
      ))}

      {layout.lines.map((series) => (
        <g key={`line-${series.seriesId}`}>
          {series.areaPath !== null && (
            <path
              d={series.areaPath}
              fill={series.cssColor}
              fillOpacity={0.2}
              data-chart-id={layout.chartId}
              data-series-id={series.seriesId}
            />
          )}
          {series.strokePath.length > 0 && (
            <path
              d={series.strokePath}
              fill="none"
              stroke={series.cssColor}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              data-chart-id={layout.chartId}
              data-series-id={series.seriesId}
            />
          )}
          {series.points.map((pt) => (
            <circle
              key={`pt-${pt.seriesId}-${pt.pointIndex}`}
              cx={pt.cx}
              cy={pt.cy}
              r={pt.r}
              fill={pt.cssColor}
              data-chart-id={layout.chartId}
              data-series-id={pt.seriesId}
              data-value={pt.value}
            />
          ))}
        </g>
      ))}

      {layout.slices.map((slice) => (
        <path
          key={`slice-${slice.seriesId}-${slice.categoryIndex}`}
          d={slice.path}
          fill={slice.cssColor}
          stroke={backgroundFill}
          strokeWidth={1.5}
          data-chart-id={layout.chartId}
          data-series-id={slice.seriesId}
          data-value={slice.value}
        />
      ))}

      {layout.scatterPoints.map((pt) => (
        <circle
          key={`scatter-${pt.seriesId}-${pt.pointIndex}`}
          cx={pt.cx}
          cy={pt.cy}
          r={pt.r}
          fill={pt.cssColor}
          data-chart-id={layout.chartId}
          data-series-id={pt.seriesId}
          data-value={pt.value}
        />
      ))}

      {layout.dataLabels.map((label, index) => (
        <text
          key={`label-${index}`}
          x={label.x}
          y={label.y}
          textAnchor={label.anchor}
          fill={foregroundFill}
          fontFamily={fontFamily}
          fontSize={10}
        >
          {label.text}
        </text>
      ))}

      {layout.legend.map((item) => (
        <g key={`legend-${item.id}`}>
          <rect x={item.x} y={item.y - 8} width={10} height={10} rx={2} fill={item.cssColor} />
          <text
            x={item.x + 15}
            y={item.y + 1}
            fill={foregroundFill}
            fontFamily={fontFamily}
            fontSize={11}
          >
            {item.label}
          </text>
        </g>
      ))}
    </>
  );
});

/**
 * Plain React SVG chart renderer backed directly by `computeStudioChartLayout`.
 *
 * Uses theme CSS custom properties (`--foreground`, `--muted-foreground`,
 * `--border`, `--chart-1..5`) when no custom hex palette is set and never
 * injects raw HTML or SVG markup.
 */
export const StudioChartSvg = memo(function StudioChartSvg({
  spec,
  width = 640,
  height = 360,
  theme = "light",
  className,
}: StudioChartSvgProps) {
  const layout = useMemo(() => {
    const validated = validateStudioChartSpec(spec);
    if (!validated.ok) {
      return null;
    }
    return computeStudioChartLayout(validated.value, { width, height, theme });
  }, [spec, width, height, theme]);

  if (layout === null) {
    return (
      <div
        className={className}
        role="status"
        style={{
          color: "var(--muted-foreground, #72716e)",
          fontSize: 12,
          padding: 12,
        }}
      >
        Chart data could not be displayed.
      </div>
    );
  }

  const ariaLabel = layout.title?.text ?? `${layout.kind} chart`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={layout.width}
      height={layout.height}
      role="img"
      aria-label={ariaLabel}
      data-chart-id={layout.chartId}
      data-chart-kind={layout.kind}
      className={className}
    >
      <StudioChartSvgPrimitives layout={layout} />
    </svg>
  );
});
