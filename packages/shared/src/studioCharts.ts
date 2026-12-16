import {
  computeAxisScale,
  escapeSvgText,
  formatPlainNumber,
  formatStudioChartValue,
  round2,
  type StudioChartBarPrimitive,
  studioChartDefaultDarkPalette,
  studioChartDefaultLightPalette,
  type StudioChartLayout,
  type StudioChartLegendItem,
  type StudioChartLegendPosition,
  type StudioChartLinePrimitive,
  type StudioChartLineSeriesPrimitive,
  studioChartMaxHeight,
  studioChartMaxWidth,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartNormalizedDatum,
  type StudioChartPointPrimitive,
  type StudioChartRect,
  type StudioChartRenderOptions,
  type StudioChartSlicePrimitive,
  type StudioChartSpec,
  type StudioChartTextPrimitive,
  studioChartThemeTokenNames,
  type StudioChartTickLabel,
  validateStudioChartSpec,
} from "./studioChartSpec.ts";

export {
  escapeSvgText,
  formatStudioChartValue,
  isValidStudioChartHexColor,
  type StudioChartBarPrimitive,
  studioChartDefaultDarkPalette,
  studioChartDefaultLightPalette,
  type StudioChartKind,
  studioChartKinds,
  type StudioChartLayout,
  type StudioChartLegendItem,
  type StudioChartLegendPosition,
  studioChartLegendPositions,
  type StudioChartLinePrimitive,
  type StudioChartLineSeriesPrimitive,
  studioChartMaxCategories,
  studioChartMaxHeight,
  studioChartMaxIdLength,
  studioChartMaxLabelLength,
  studioChartMaxSeries,
  studioChartMaxTitleLength,
  studioChartMaxUnitLength,
  studioChartMaxWidth,
  studioChartMinHeight,
  studioChartMinWidth,
  type StudioChartNormalizedDatum,
  type StudioChartPointPrimitive,
  type StudioChartRect,
  type StudioChartRenderOptions,
  type StudioChartSeries,
  type StudioChartSlicePrimitive,
  type StudioChartSpec,
  type StudioChartTextPrimitive,
  studioChartThemeTokenNames,
  type StudioChartTickLabel,
  type StudioChartValidationIssue,
  type StudioChartValidationResult,
  type StudioChartValueAxis,
  type StudioChartValueFormat,
  studioChartValueFormats,
  validateStudioChartSpec,
} from "./studioChartSpec.ts";

const resolveSeriesColor = (
  index: number,
  explicitColor: string | undefined,
  customPalette: ReadonlyArray<string> | undefined,
  theme: "light" | "dark",
): { readonly color: string; readonly cssColor: string } => {
  if (explicitColor !== undefined) {
    return { color: explicitColor, cssColor: explicitColor };
  }
  if (customPalette !== undefined && customPalette.length > 0) {
    const chosen = customPalette[index % customPalette.length] ?? "#5b6b8c";
    return { color: chosen, cssColor: chosen };
  }
  const defaultPalette =
    theme === "dark" ? studioChartDefaultDarkPalette : studioChartDefaultLightPalette;
  const hex = defaultPalette[index % defaultPalette.length] ?? "#5b6b8c";
  const tokenName = studioChartThemeTokenNames[index];
  return {
    color: hex,
    cssColor: tokenName !== undefined ? `var(${tokenName}, ${hex})` : hex,
  };
};

const clampDimension = (
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.round(Math.min(max, Math.max(min, value)));
};

const polarToCartesian = (
  cx: number,
  cy: number,
  radius: number,
  angleRadians: number,
): { readonly x: number; readonly y: number } => ({
  x: round2(cx + radius * Math.cos(angleRadians)),
  y: round2(cy + radius * Math.sin(angleRadians)),
});

const describeArcSlice = (
  cx: number,
  cy: number,
  outerRadius: number,
  innerRadius: number,
  startAngle: number,
  endAngle: number,
): string => {
  const sweep = endAngle - startAngle;
  // Full circle: split into two 180-degree arcs so SVG path is valid.
  if (sweep >= Math.PI * 2 - 1e-4) {
    const mid = startAngle + Math.PI;
    const p1 = polarToCartesian(cx, cy, outerRadius, startAngle);
    const p2 = polarToCartesian(cx, cy, outerRadius, mid);
    if (innerRadius <= 0) {
      return `M ${p1.x} ${p1.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 1 1 ${p2.x} ${p2.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 1 1 ${p1.x} ${p1.y} Z`;
    }
    const i1 = polarToCartesian(cx, cy, innerRadius, startAngle);
    const i2 = polarToCartesian(cx, cy, innerRadius, mid);
    return `M ${p1.x} ${p1.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 1 1 ${p2.x} ${p2.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 1 1 ${p1.x} ${p1.y} M ${i1.x} ${i1.y} A ${round2(innerRadius)} ${round2(innerRadius)} 0 1 0 ${i2.x} ${i2.y} A ${round2(innerRadius)} ${round2(innerRadius)} 0 1 0 ${i1.x} ${i1.y} Z`;
  }
  const largeArc = sweep > Math.PI ? 1 : 0;
  const outerStart = polarToCartesian(cx, cy, outerRadius, startAngle);
  const outerEnd = polarToCartesian(cx, cy, outerRadius, endAngle);
  if (innerRadius <= 0) {
    return `M ${round2(cx)} ${round2(cy)} L ${outerStart.x} ${outerStart.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 ${largeArc} 1 ${outerEnd.x} ${outerEnd.y} Z`;
  }
  const innerEnd = polarToCartesian(cx, cy, innerRadius, endAngle);
  const innerStart = polarToCartesian(cx, cy, innerRadius, startAngle);
  return `M ${outerStart.x} ${outerStart.y} A ${round2(outerRadius)} ${round2(outerRadius)} 0 ${largeArc} 1 ${outerEnd.x} ${outerEnd.y} L ${innerEnd.x} ${innerEnd.y} A ${round2(innerRadius)} ${round2(innerRadius)} 0 ${largeArc} 0 ${innerStart.x} ${innerStart.y} Z`;
};

/** Computes deterministic chart geometry and normalized values from a validated `StudioChartSpec`. */
export const computeStudioChartLayout = (
  specInput: StudioChartSpec,
  options: StudioChartRenderOptions = {},
): StudioChartLayout => {
  const checked = validateStudioChartSpec(specInput);
  if (!checked.ok) {
    const first = checked.issues[0];
    throw new Error(
      `Invalid StudioChartSpec${first !== undefined ? ` (${first.path || "root"}: ${first.message})` : ""}.`,
    );
  }
  const spec = checked.value;
  const width = clampDimension(options.width, 640, studioChartMinWidth, studioChartMaxWidth);
  const height = clampDimension(options.height, 360, studioChartMinHeight, studioChartMaxHeight);
  const theme = options.theme ?? "light";
  const format = spec.valueAxis?.format ?? "number";
  const unit = spec.valueAxis?.unit;
  const showGridlines = spec.showGridlines ?? true;
  const showDataLabels = spec.showDataLabels ?? false;
  const stacked = spec.stacked === true && (spec.kind === "bar" || spec.kind === "column");
  const isCircular = spec.kind === "pie" || spec.kind === "doughnut";
  const legendPosition: StudioChartLegendPosition =
    spec.legendPosition ?? (spec.series.length > 1 || isCircular ? "bottom" : "none");

  const titleHeight = spec.title !== undefined && spec.title.length > 0 ? 26 : 0;
  const subtitleHeight = spec.subtitle !== undefined && spec.subtitle.length > 0 ? 18 : 0;
  const headerBottom = 16 + titleHeight + subtitleHeight;
  const topLegendHeight = legendPosition === "top" ? 26 : 0;
  const bottomLegendHeight = legendPosition === "bottom" ? 28 : 0;
  const rightLegendWidth = legendPosition === "right" ? Math.min(160, Math.round(width * 0.28)) : 0;

  const leftPad = isCircular ? 20 : spec.kind === "bar" ? 88 : 64;
  const rightPad = 20 + rightLegendWidth;
  const topPad = headerBottom + topLegendHeight + 8;
  const bottomPad = (isCircular ? 16 : 44) + bottomLegendHeight;

  const plotArea: StudioChartRect = {
    x: leftPad,
    y: topPad,
    width: Math.max(40, width - leftPad - rightPad),
    height: Math.max(40, height - topPad - bottomPad),
  };

  const title =
    spec.title !== undefined && spec.title.length > 0 ? { text: spec.title, x: 20, y: 28 } : null;
  const subtitle =
    spec.subtitle !== undefined && spec.subtitle.length > 0
      ? { text: spec.subtitle, x: 20, y: title !== null ? 46 : 28 }
      : null;

  const normalizedValues: Array<StudioChartNormalizedDatum> = [];
  for (let sIdx = 0; sIdx < spec.series.length; sIdx += 1) {
    const s = spec.series[sIdx]!;
    for (let cIdx = 0; cIdx < s.values.length; cIdx += 1) {
      const val = s.values[cIdx] ?? null;
      const cat = spec.categories[cIdx] ?? String(spec.xValues?.[cIdx] ?? cIdx);
      const xVal = spec.kind === "scatter" ? (spec.xValues?.[cIdx] ?? cIdx) : null;
      normalizedValues.push({
        seriesId: s.id,
        seriesName: s.name,
        categoryIndex: cIdx,
        category: cat,
        xValue: xVal,
        value: val,
        formattedValue: val === null ? "" : formatStudioChartValue(val, format, unit),
      });
    }
  }

  // Compute legend items
  const legend: Array<StudioChartLegendItem> = [];
  if (legendPosition !== "none") {
    const legendEntries = isCircular
      ? spec.categories.map((cat, idx) => {
          const colors = resolveSeriesColor(idx, undefined, spec.palette, theme);
          return { id: `${spec.series[0]!.id}:${idx}`, label: cat, ...colors };
        })
      : spec.series.map((s, idx) => {
          const colors = resolveSeriesColor(idx, s.color, spec.palette, theme);
          return { id: s.id, label: s.name, ...colors };
        });

    if (legendPosition === "right") {
      const lx = round2(plotArea.x + plotArea.width + 16);
      for (let i = 0; i < legendEntries.length; i += 1) {
        const item = legendEntries[i]!;
        legend.push({ ...item, x: lx, y: round2(plotArea.y + 12 + i * 20) });
      }
    } else {
      const ly = legendPosition === "top" ? round2(headerBottom + 12) : round2(height - 14);
      const stepX = Math.max(72, Math.min(150, (width - 40) / Math.max(1, legendEntries.length)));
      for (let i = 0; i < legendEntries.length; i += 1) {
        const item = legendEntries[i]!;
        legend.push({ ...item, x: round2(20 + i * stepX), y: ly });
      }
    }
  }

  const gridlines: Array<StudioChartLinePrimitive> = [];
  const axes: Array<StudioChartLinePrimitive> = [];
  const xTicks: Array<StudioChartTickLabel> = [];
  const yTicks: Array<StudioChartTickLabel> = [];
  const bars: Array<StudioChartBarPrimitive> = [];
  const lines: Array<StudioChartLineSeriesPrimitive> = [];
  const slices: Array<StudioChartSlicePrimitive> = [];
  const scatterPoints: Array<StudioChartPointPrimitive> = [];
  const dataLabels: Array<StudioChartTextPrimitive> = [];

  if (isCircular) {
    const primary = spec.series[0]!;
    let total = 0;
    for (const v of primary.values) {
      if (v !== null && Number.isFinite(v) && v > 0) {
        total += v;
      }
    }
    const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
    const cx = round2(plotArea.x + plotArea.width / 2);
    const cy = round2(plotArea.y + plotArea.height / 2);
    const outerRadius = round2(Math.max(16, Math.min(plotArea.width, plotArea.height) * 0.44));
    const innerRadius = spec.kind === "doughnut" ? round2(outerRadius * 0.56) : 0;
    let angle = -Math.PI / 2;

    for (let i = 0; i < primary.values.length; i += 1) {
      const val = primary.values[i];
      if (val === null || val === undefined || val <= 0 || safeTotal <= 0) {
        continue;
      }
      const fraction = val / safeTotal;
      const sweep = fraction * Math.PI * 2;
      const nextAngle = angle + sweep;
      const midAngle = angle + sweep / 2;
      const labelRadius = innerRadius > 0 ? (outerRadius + innerRadius) / 2 : outerRadius * 0.65;
      const labelPos = polarToCartesian(cx, cy, labelRadius, midAngle);
      const colors = resolveSeriesColor(i, undefined, spec.palette, theme);
      const formatted = formatStudioChartValue(val, format, unit);
      const cat = spec.categories[i] ?? String(i);
      slices.push({
        seriesId: primary.id,
        seriesName: primary.name,
        categoryIndex: i,
        category: cat,
        value: val,
        percentage: round2(fraction * 100),
        formattedValue: formatted,
        path: describeArcSlice(cx, cy, outerRadius, innerRadius, angle, nextAngle),
        labelX: labelPos.x,
        labelY: labelPos.y,
        color: colors.color,
        cssColor: colors.cssColor,
      });
      if (showDataLabels) {
        dataLabels.push({
          x: labelPos.x,
          y: labelPos.y,
          text: formatted,
          anchor: "middle",
          seriesId: primary.id,
          value: val,
        });
      }
      angle = nextAngle;
    }

    return {
      chartId: spec.id,
      kind: spec.kind,
      width,
      height,
      theme,
      title,
      subtitle,
      plotArea,
      valueDomain: {
        min: 0,
        max: safeTotal > 0 ? safeTotal : 1,
        step: safeTotal > 0 ? safeTotal : 1,
      },
      xDomain: null,
      gridlines,
      axes,
      xTicks,
      yTicks,
      bars,
      lines,
      slices,
      scatterPoints,
      dataLabels,
      legend,
      normalizedValues,
    };
  }

  // Compute numeric value domain across series
  let dataMin = Number.POSITIVE_INFINITY;
  let dataMax = Number.NEGATIVE_INFINITY;
  if (stacked) {
    for (let cIdx = 0; cIdx < spec.categories.length; cIdx += 1) {
      let posSum = 0;
      let negSum = 0;
      for (const s of spec.series) {
        const v = s.values[cIdx];
        if (v !== null && v !== undefined) {
          if (v >= 0) {
            posSum += v;
          } else {
            negSum += v;
          }
        }
      }
      dataMin = Math.min(dataMin, negSum);
      dataMax = Math.max(dataMax, posSum);
    }
  } else {
    for (const s of spec.series) {
      for (const v of s.values) {
        if (v !== null) {
          dataMin = Math.min(dataMin, v);
          dataMax = Math.max(dataMax, v);
        }
      }
    }
  }

  const includeZero = spec.kind === "bar" || spec.kind === "column" || spec.kind === "area";
  const valueScale = computeAxisScale(dataMin, dataMax, includeZero, spec.valueAxis);
  const valueSpan = Math.max(1e-9, valueScale.max - valueScale.min);

  const mapValueToY = (val: number): number => {
    const ratio = (val - valueScale.min) / valueSpan;
    const clampedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    return round2(plotArea.y + plotArea.height - clampedRatio * plotArea.height);
  };
  const mapValueToX = (val: number): number => {
    const ratio = (val - valueScale.min) / valueSpan;
    const clampedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    return round2(plotArea.x + clampedRatio * plotArea.width);
  };
  const clampedBaselineVal = Math.min(Math.max(0, valueScale.min), valueScale.max);

  // Horizontal bar chart: categories on Y-axis, values on X-axis
  if (spec.kind === "bar") {
    const zeroX = mapValueToX(Math.min(Math.max(0, valueScale.min), valueScale.max));
    axes.push(
      { x1: zeroX, y1: plotArea.y, x2: zeroX, y2: round2(plotArea.y + plotArea.height) },
      {
        x1: plotArea.x,
        y1: round2(plotArea.y + plotArea.height),
        x2: round2(plotArea.x + plotArea.width),
        y2: round2(plotArea.y + plotArea.height),
      },
    );
    for (const tick of valueScale.ticks) {
      const tx = mapValueToX(tick);
      if (showGridlines) {
        gridlines.push({
          x1: tx,
          y1: plotArea.y,
          x2: tx,
          y2: round2(plotArea.y + plotArea.height),
        });
      }
      xTicks.push({
        x: tx,
        y: round2(plotArea.y + plotArea.height + 16),
        value: tick,
        label: formatStudioChartValue(tick, format, unit),
        anchor: "middle",
      });
    }

    const catCount = Math.max(1, spec.categories.length);
    const bandHeight = plotArea.height / catCount;
    const innerPad = bandHeight * 0.16;
    const usableBand = Math.max(2, bandHeight - innerPad * 2);

    for (let cIdx = 0; cIdx < spec.categories.length; cIdx += 1) {
      const cat = spec.categories[cIdx]!;
      const bandTop = plotArea.y + cIdx * bandHeight;
      yTicks.push({
        x: round2(plotArea.x - 8),
        y: round2(bandTop + bandHeight / 2 + 4),
        value: cat,
        label: cat,
        anchor: "end",
      });
      let posCursor = 0;
      let negCursor = 0;
      const barH = stacked ? usableBand : Math.max(2, usableBand / spec.series.length);

      for (let sIdx = 0; sIdx < spec.series.length; sIdx += 1) {
        const s = spec.series[sIdx]!;
        const val = s.values[cIdx];
        if (val === null || val === undefined) {
          continue;
        }
        const colors = resolveSeriesColor(sIdx, s.color, spec.palette, theme);
        const startVal = stacked ? (val >= 0 ? posCursor : negCursor) : clampedBaselineVal;
        const endVal = stacked ? startVal + val : val;
        if (stacked) {
          if (val >= 0) posCursor = endVal;
          else negCursor = endVal;
        }
        const x1 = mapValueToX(startVal);
        const x2 = mapValueToX(endVal);
        const bx = round2(Math.min(x1, x2));
        const bw = round2(Math.max(1, Math.abs(x2 - x1)));
        const by = round2(stacked ? bandTop + innerPad : bandTop + innerPad + sIdx * barH);
        const formatted = formatStudioChartValue(val, format, unit);
        bars.push({
          seriesId: s.id,
          seriesName: s.name,
          categoryIndex: cIdx,
          category: cat,
          value: val,
          formattedValue: formatted,
          x: bx,
          y: by,
          width: bw,
          height: round2(Math.max(1, barH - (stacked ? 0 : 1))),
          color: colors.color,
          cssColor: colors.cssColor,
        });
        if (showDataLabels) {
          dataLabels.push({
            x: round2(val >= 0 ? bx + bw + 4 : bx - 4),
            y: round2(by + barH / 2 + 4),
            text: formatted,
            anchor: val >= 0 ? "start" : "end",
            seriesId: s.id,
            value: val,
          });
        }
      }
    }

    return {
      chartId: spec.id,
      kind: spec.kind,
      width,
      height,
      theme,
      title,
      subtitle,
      plotArea,
      valueDomain: { min: valueScale.min, max: valueScale.max, step: valueScale.step },
      xDomain: null,
      gridlines,
      axes,
      xTicks,
      yTicks,
      bars,
      lines,
      slices,
      scatterPoints,
      dataLabels,
      legend,
      normalizedValues,
    };
  }

  // Standard vertical value axis (column, line, area, scatter)
  const zeroY = mapValueToY(Math.min(Math.max(0, valueScale.min), valueScale.max));
  axes.push(
    { x1: plotArea.x, y1: plotArea.y, x2: plotArea.x, y2: round2(plotArea.y + plotArea.height) },
    { x1: plotArea.x, y1: zeroY, x2: round2(plotArea.x + plotArea.width), y2: zeroY },
  );
  for (const tick of valueScale.ticks) {
    const ty = mapValueToY(tick);
    if (showGridlines) {
      gridlines.push({ x1: plotArea.x, y1: ty, x2: round2(plotArea.x + plotArea.width), y2: ty });
    }
    yTicks.push({
      x: round2(plotArea.x - 8),
      y: round2(ty + 4),
      value: tick,
      label: formatStudioChartValue(tick, format, unit),
      anchor: "end",
    });
  }

  // Scatter chart: numeric X-axis
  if (spec.kind === "scatter") {
    const xs = spec.xValues !== undefined ? spec.xValues : spec.categories.map((_cat, idx) => idx);
    let xMin = Number.POSITIVE_INFINITY;
    let xMax = Number.NEGATIVE_INFINITY;
    for (const xv of xs) {
      xMin = Math.min(xMin, xv);
      xMax = Math.max(xMax, xv);
    }
    const xScale = computeAxisScale(xMin, xMax, false);
    const xSpan = Math.max(1e-9, xScale.max - xScale.min);
    const mapX = (xv: number): number => {
      const ratio = (xv - xScale.min) / xSpan;
      const clampedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
      return round2(plotArea.x + clampedRatio * plotArea.width);
    };

    for (const xt of xScale.ticks) {
      const tx = mapX(xt);
      if (showGridlines) {
        gridlines.push({
          x1: tx,
          y1: plotArea.y,
          x2: tx,
          y2: round2(plotArea.y + plotArea.height),
        });
      }
      xTicks.push({
        x: tx,
        y: round2(plotArea.y + plotArea.height + 16),
        value: xt,
        label: formatPlainNumber(xt),
        anchor: "middle",
      });
    }

    for (let sIdx = 0; sIdx < spec.series.length; sIdx += 1) {
      const s = spec.series[sIdx]!;
      const colors = resolveSeriesColor(sIdx, s.color, spec.palette, theme);
      for (let pIdx = 0; pIdx < s.values.length; pIdx += 1) {
        const val = s.values[pIdx];
        const xv = xs[pIdx];
        if (val === null || val === undefined || xv === undefined) {
          continue;
        }
        const cx = mapX(xv);
        const cy = mapValueToY(val);
        const formatted = formatStudioChartValue(val, format, unit);
        scatterPoints.push({
          seriesId: s.id,
          seriesName: s.name,
          pointIndex: pIdx,
          category: spec.categories[pIdx] ?? formatPlainNumber(xv),
          xValue: xv,
          value: val,
          formattedValue: formatted,
          cx,
          cy,
          r: 4.5,
          color: colors.color,
          cssColor: colors.cssColor,
        });
        if (showDataLabels) {
          dataLabels.push({
            x: cx,
            y: round2(cy - 8),
            text: formatted,
            anchor: "middle",
            seriesId: s.id,
            value: val,
          });
        }
      }
    }

    return {
      chartId: spec.id,
      kind: spec.kind,
      width,
      height,
      theme,
      title,
      subtitle,
      plotArea,
      valueDomain: { min: valueScale.min, max: valueScale.max, step: valueScale.step },
      xDomain: { min: xScale.min, max: xScale.max, step: xScale.step },
      gridlines,
      axes,
      xTicks,
      yTicks,
      bars,
      lines,
      slices,
      scatterPoints,
      dataLabels,
      legend,
      normalizedValues,
    };
  }

  // Category X-axis for column, line, area
  const catCount = Math.max(1, spec.categories.length);
  const bandWidth = plotArea.width / catCount;
  const maxXLabels = Math.max(2, Math.floor(plotArea.width / 56));
  const labelStride = Math.max(1, Math.ceil(catCount / maxXLabels));

  for (let cIdx = 0; cIdx < spec.categories.length; cIdx += 1) {
    if (cIdx % labelStride === 0 || cIdx === spec.categories.length - 1) {
      const cat = spec.categories[cIdx]!;
      xTicks.push({
        x: round2(plotArea.x + cIdx * bandWidth + bandWidth / 2),
        y: round2(plotArea.y + plotArea.height + 16),
        value: cat,
        label: cat,
        anchor: "middle",
      });
    }
  }

  if (spec.kind === "column") {
    const innerPad = bandWidth * 0.16;
    const usableBand = Math.max(2, bandWidth - innerPad * 2);
    const barW = stacked ? usableBand : Math.max(2, usableBand / spec.series.length);

    for (let cIdx = 0; cIdx < spec.categories.length; cIdx += 1) {
      const cat = spec.categories[cIdx]!;
      const bandLeft = plotArea.x + cIdx * bandWidth;
      let posCursor = 0;
      let negCursor = 0;

      for (let sIdx = 0; sIdx < spec.series.length; sIdx += 1) {
        const s = spec.series[sIdx]!;
        const val = s.values[cIdx];
        if (val === null || val === undefined) {
          continue;
        }
        const colors = resolveSeriesColor(sIdx, s.color, spec.palette, theme);
        const startVal = stacked ? (val >= 0 ? posCursor : negCursor) : clampedBaselineVal;
        const endVal = stacked ? startVal + val : val;
        if (stacked) {
          if (val >= 0) posCursor = endVal;
          else negCursor = endVal;
        }
        const y1 = mapValueToY(startVal);
        const y2 = mapValueToY(endVal);
        const by = round2(Math.min(y1, y2));
        const bh = round2(Math.max(1, Math.abs(y2 - y1)));
        const bx = round2(stacked ? bandLeft + innerPad : bandLeft + innerPad + sIdx * barW);
        const formatted = formatStudioChartValue(val, format, unit);
        bars.push({
          seriesId: s.id,
          seriesName: s.name,
          categoryIndex: cIdx,
          category: cat,
          value: val,
          formattedValue: formatted,
          x: bx,
          y: by,
          width: round2(Math.max(1, barW - (stacked ? 0 : 1))),
          height: bh,
          color: colors.color,
          cssColor: colors.cssColor,
        });
        if (showDataLabels) {
          dataLabels.push({
            x: round2(bx + barW / 2),
            y: round2(val >= 0 ? by - 5 : by + bh + 12),
            text: formatted,
            anchor: "middle",
            seriesId: s.id,
            value: val,
          });
        }
      }
    }
  } else {
    // line or area
    for (let sIdx = 0; sIdx < spec.series.length; sIdx += 1) {
      const s = spec.series[sIdx]!;
      const colors = resolveSeriesColor(sIdx, s.color, spec.palette, theme);
      const points: Array<StudioChartPointPrimitive> = [];
      const segments: Array<ReadonlyArray<StudioChartPointPrimitive>> = [];
      let currentSegment: Array<StudioChartPointPrimitive> = [];

      for (let cIdx = 0; cIdx < s.values.length; cIdx += 1) {
        const val = s.values[cIdx];
        if (val === null || val === undefined) {
          if (currentSegment.length > 0) {
            segments.push(currentSegment);
            currentSegment = [];
          }
          continue;
        }
        const cx = round2(plotArea.x + cIdx * bandWidth + bandWidth / 2);
        const cy = mapValueToY(val);
        const formatted = formatStudioChartValue(val, format, unit);
        const pt: StudioChartPointPrimitive = {
          seriesId: s.id,
          seriesName: s.name,
          pointIndex: cIdx,
          category: spec.categories[cIdx] ?? String(cIdx),
          xValue: cIdx,
          value: val,
          formattedValue: formatted,
          cx,
          cy,
          r: 3.5,
          color: colors.color,
          cssColor: colors.cssColor,
        };
        points.push(pt);
        currentSegment.push(pt);
        if (showDataLabels) {
          dataLabels.push({
            x: cx,
            y: round2(cy - 8),
            text: formatted,
            anchor: "middle",
            seriesId: s.id,
            value: val,
          });
        }
      }
      if (currentSegment.length > 0) {
        segments.push(currentSegment);
      }

      const strokePath = segments
        .map((seg) => seg.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.cx} ${pt.cy}`).join(" "))
        .join(" ");

      const areaPath =
        spec.kind === "area" && segments.length > 0
          ? segments
              .map((seg) => {
                const first = seg[0]!;
                const last = seg[seg.length - 1]!;
                const top = seg
                  .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.cx} ${pt.cy}`)
                  .join(" ");
                return `${top} L ${last.cx} ${zeroY} L ${first.cx} ${zeroY} Z`;
              })
              .join(" ")
          : null;

      lines.push({
        seriesId: s.id,
        seriesName: s.name,
        color: colors.color,
        cssColor: colors.cssColor,
        strokePath,
        areaPath,
        points,
      });
    }
  }

  return {
    chartId: spec.id,
    kind: spec.kind,
    width,
    height,
    theme,
    title,
    subtitle,
    plotArea,
    valueDomain: { min: valueScale.min, max: valueScale.max, step: valueScale.step },
    xDomain: null,
    gridlines,
    axes,
    xTicks,
    yTicks,
    bars,
    lines,
    slices,
    scatterPoints,
    dataLabels,
    legend,
    normalizedValues,
  };
};

/** Deterministic, XSS-safe pure SVG serializer built directly from `computeStudioChartLayout`. */
export const renderStudioChartSvg = (
  spec: StudioChartSpec,
  options: StudioChartRenderOptions = {},
): string => {
  const layout = computeStudioChartLayout(spec, options);
  const bg = layout.theme === "dark" ? "#191816" : "#ffffff";
  const fg = layout.theme === "dark" ? "#f2f1ef" : "#37352f";
  const muted = layout.theme === "dark" ? "#a39f9a" : "#72716e";
  const border = layout.theme === "dark" ? "#2e2c2a" : "#e9e9e7";
  const chartIdAttr = escapeSvgText(layout.chartId);
  const ariaLabel = escapeSvgText(layout.title?.text ?? `${layout.kind} chart`);

  const parts: Array<string> = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="img" aria-label="${ariaLabel}" data-chart-id="${chartIdAttr}" data-chart-kind="${layout.kind}">`,
    `<rect x="0" y="0" width="${layout.width}" height="${layout.height}" fill="${bg}"/>`,
  ];

  if (layout.title !== null) {
    parts.push(
      `<text x="${layout.title.x}" y="${layout.title.y}" fill="${fg}" font-family="system-ui, sans-serif" font-size="15" font-weight="600">${escapeSvgText(layout.title.text)}</text>`,
    );
  }
  if (layout.subtitle !== null) {
    parts.push(
      `<text x="${layout.subtitle.x}" y="${layout.subtitle.y}" fill="${muted}" font-family="system-ui, sans-serif" font-size="12">${escapeSvgText(layout.subtitle.text)}</text>`,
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
      `<text x="${t.x}" y="${t.y}" text-anchor="${t.anchor}" fill="${muted}" font-family="system-ui, sans-serif" font-size="11">${escapeSvgText(t.label)}</text>`,
    );
  }
  for (const t of layout.xTicks) {
    parts.push(
      `<text x="${t.x}" y="${t.y}" text-anchor="${t.anchor}" fill="${muted}" font-family="system-ui, sans-serif" font-size="11">${escapeSvgText(t.label)}</text>`,
    );
  }

  for (const bar of layout.bars) {
    parts.push(
      `<rect x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" rx="2" fill="${bar.color}" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(bar.seriesId)}" data-value="${bar.value}"/>`,
    );
  }

  for (const line of layout.lines) {
    const sId = escapeSvgText(line.seriesId);
    if (line.areaPath !== null) {
      parts.push(
        `<path d="${line.areaPath}" fill="${line.color}" fill-opacity="0.2" data-chart-id="${chartIdAttr}" data-series-id="${sId}"/>`,
      );
    }
    if (line.strokePath.length > 0) {
      parts.push(
        `<path d="${line.strokePath}" fill="none" stroke="${line.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" data-chart-id="${chartIdAttr}" data-series-id="${sId}"/>`,
      );
    }
    for (const pt of line.points) {
      parts.push(
        `<circle cx="${pt.cx}" cy="${pt.cy}" r="${pt.r}" fill="${pt.color}" data-chart-id="${chartIdAttr}" data-series-id="${sId}" data-value="${pt.value}"/>`,
      );
    }
  }

  for (const slice of layout.slices) {
    parts.push(
      `<path d="${slice.path}" fill="${slice.color}" stroke="${bg}" stroke-width="1.5" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(slice.seriesId)}" data-value="${slice.value}"/>`,
    );
  }

  for (const pt of layout.scatterPoints) {
    parts.push(
      `<circle cx="${pt.cx}" cy="${pt.cy}" r="${pt.r}" fill="${pt.color}" data-chart-id="${chartIdAttr}" data-series-id="${escapeSvgText(pt.seriesId)}" data-value="${pt.value}"/>`,
    );
  }

  for (const label of layout.dataLabels) {
    parts.push(
      `<text x="${label.x}" y="${label.y}" text-anchor="${label.anchor}" fill="${fg}" font-family="system-ui, sans-serif" font-size="10">${escapeSvgText(label.text)}</text>`,
    );
  }

  for (const item of layout.legend) {
    parts.push(
      `<rect x="${item.x}" y="${round2(item.y - 8)}" width="10" height="10" rx="2" fill="${item.color}"/>`,
      `<text x="${round2(item.x + 15)}" y="${round2(item.y + 1)}" fill="${fg}" font-family="system-ui, sans-serif" font-size="11">${escapeSvgText(item.label)}</text>`,
    );
  }

  parts.push("</svg>");
  return parts.join("");
};
