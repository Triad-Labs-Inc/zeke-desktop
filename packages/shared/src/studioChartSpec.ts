import { isWellFormedText, toWellFormedText } from "./wellFormedText.ts";
/**
 * Pure, Effect-free chart data model, bounded validator, deterministic layout
 * engine, and XSS-safe SVG serializer for Agentic Studio.
 *
 * Shared across Electron Main (document validation & SVG export), Runner,
 * and Desktop Renderer (`<StudioChartSvg>`), keeping a single source of truth
 * for numeric values, axis scaling, and theme-derived palettes.
 */

export const studioChartKinds = [
  "bar",
  "column",
  "line",
  "area",
  "pie",
  "doughnut",
  "scatter",
] as const;
export type StudioChartKind = (typeof studioChartKinds)[number];

export const studioChartValueFormats = ["number", "currency", "percent", "compact"] as const;
export type StudioChartValueFormat = (typeof studioChartValueFormats)[number];

export const studioChartLegendPositions = ["top", "bottom", "right", "none"] as const;
export type StudioChartLegendPosition = (typeof studioChartLegendPositions)[number];

export const studioChartMaxSeries = 16;
export const studioChartMaxCategories = 200;
export const studioChartMaxTitleLength = 200;
export const studioChartMaxLabelLength = 120;
export const studioChartMaxIdLength = 128;
export const studioChartMaxUnitLength = 24;
export const studioChartMinWidth = 160;
export const studioChartMaxWidth = 4096;
export const studioChartMinHeight = 120;
export const studioChartMaxHeight = 4096;
/** Bounded safe numeric magnitude preventing float overflow in sums, spans, and `* 100` rounding. */
export const studioChartMaxMagnitude = 1e15;

/** Theme CSS token names matching `apps/desktop/src/renderer/theme.css`. */
export const studioChartThemeTokenNames = [
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
] as const;

/** Default light palette derived from Zeke's `--chart-1..5` theme tokens + neutral extensions. */
export const studioChartDefaultLightPalette: ReadonlyArray<string> = [
  "#5b6b8c",
  "#6e8b6a",
  "#c2603f",
  "#8c7b5b",
  "#787774",
  "#4d7c8a",
  "#9c6b7e",
  "#7a8c5b",
];

/** Default dark palette derived from Zeke's `.dark --chart-1..5` theme tokens + neutral extensions. */
export const studioChartDefaultDarkPalette: ReadonlyArray<string> = [
  "#7c8db0",
  "#8fae8a",
  "#d9795a",
  "#b09c78",
  "#a39f9a",
  "#6ba0b0",
  "#be8da0",
  "#9cb078",
];

export interface StudioChartValueAxis {
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly format?: StudioChartValueFormat;
}

export interface StudioChartSeries {
  readonly id: string;
  readonly name: string;
  readonly values: ReadonlyArray<number | null>;
  readonly color?: string;
}

export interface StudioChartSpec {
  readonly id: string;
  readonly kind: StudioChartKind;
  readonly title?: string;
  readonly subtitle?: string;
  readonly categories: ReadonlyArray<string>;
  readonly series: ReadonlyArray<StudioChartSeries>;
  readonly xValues?: ReadonlyArray<number>;
  readonly valueAxis?: StudioChartValueAxis;
  readonly legendPosition?: StudioChartLegendPosition;
  readonly showDataLabels?: boolean;
  readonly showGridlines?: boolean;
  readonly stacked?: boolean;
  readonly palette?: ReadonlyArray<string>;
}

export interface StudioChartValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type StudioChartValidationResult =
  | { readonly ok: true; readonly value: StudioChartSpec }
  | { readonly ok: false; readonly issues: ReadonlyArray<StudioChartValidationIssue> };

export interface StudioChartRenderOptions {
  readonly width?: number;
  readonly height?: number;
  readonly theme?: "light" | "dark";
}

export interface StudioChartRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface StudioChartLinePrimitive {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface StudioChartTickLabel {
  readonly x: number;
  readonly y: number;
  readonly value: number | string;
  readonly label: string;
  readonly anchor: "start" | "middle" | "end";
}

export interface StudioChartBarPrimitive {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly categoryIndex: number;
  readonly category: string;
  readonly value: number;
  readonly formattedValue: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
  readonly cssColor: string;
}

export interface StudioChartPointPrimitive {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly pointIndex: number;
  readonly category: string;
  readonly xValue: number;
  readonly value: number;
  readonly formattedValue: string;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly color: string;
  readonly cssColor: string;
}

export interface StudioChartLineSeriesPrimitive {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly color: string;
  readonly cssColor: string;
  readonly strokePath: string;
  readonly areaPath: string | null;
  readonly points: ReadonlyArray<StudioChartPointPrimitive>;
}

export interface StudioChartSlicePrimitive {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly categoryIndex: number;
  readonly category: string;
  readonly value: number;
  readonly percentage: number;
  readonly formattedValue: string;
  readonly path: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly color: string;
  readonly cssColor: string;
}

export interface StudioChartTextPrimitive {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly anchor: "start" | "middle" | "end";
  readonly seriesId?: string;
  readonly value?: number;
}

export interface StudioChartLegendItem {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly cssColor: string;
  readonly x: number;
  readonly y: number;
}

export interface StudioChartNormalizedDatum {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly categoryIndex: number;
  readonly category: string;
  readonly xValue: number | null;
  readonly value: number | null;
  readonly formattedValue: string;
}

export interface StudioChartLayout {
  readonly chartId: string;
  readonly kind: StudioChartKind;
  readonly width: number;
  readonly height: number;
  readonly theme: "light" | "dark";
  readonly title: { readonly text: string; readonly x: number; readonly y: number } | null;
  readonly subtitle: { readonly text: string; readonly x: number; readonly y: number } | null;
  readonly plotArea: StudioChartRect;
  readonly valueDomain: { readonly min: number; readonly max: number; readonly step: number };
  readonly xDomain: { readonly min: number; readonly max: number; readonly step: number } | null;
  readonly gridlines: ReadonlyArray<StudioChartLinePrimitive>;
  readonly axes: ReadonlyArray<StudioChartLinePrimitive>;
  readonly xTicks: ReadonlyArray<StudioChartTickLabel>;
  readonly yTicks: ReadonlyArray<StudioChartTickLabel>;
  readonly bars: ReadonlyArray<StudioChartBarPrimitive>;
  readonly lines: ReadonlyArray<StudioChartLineSeriesPrimitive>;
  readonly slices: ReadonlyArray<StudioChartSlicePrimitive>;
  readonly scatterPoints: ReadonlyArray<StudioChartPointPrimitive>;
  readonly dataLabels: ReadonlyArray<StudioChartTextPrimitive>;
  readonly legend: ReadonlyArray<StudioChartLegendItem>;
  readonly normalizedValues: ReadonlyArray<StudioChartNormalizedDatum>;
}

const hexColorPattern = /^#[0-9a-fA-F]{6}$/;
const safeChartIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

const kindSet: ReadonlySet<string> = new Set(studioChartKinds);
const formatSet: ReadonlySet<string> = new Set(studioChartValueFormats);
const legendSet: ReadonlySet<string> = new Set(studioChartLegendPositions);

const isStudioChartKind = (value: unknown): value is StudioChartKind =>
  typeof value === "string" && kindSet.has(value);

const isStudioChartValueFormat = (value: unknown): value is StudioChartValueFormat =>
  typeof value === "string" && formatSet.has(value);

const isStudioChartLegendPosition = (value: unknown): value is StudioChartLegendPosition =>
  typeof value === "string" && legendSet.has(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBoundedChartNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= studioChartMaxMagnitude;

export const round2 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scaled = Math.round(value * 100) / 100;
  return Number.isFinite(scaled) ? (Object.is(scaled, -0) ? 0 : scaled) : value;
};

export const isValidStudioChartHexColor = (value: unknown): value is string =>
  typeof value === "string" && hexColorPattern.test(value);

const isXmlDisallowedCodeUnit = (code: number): boolean =>
  code <= 0x08 ||
  code === 0x0b ||
  code === 0x0c ||
  (code >= 0x0e && code <= 0x1f) ||
  code === 0xfffe ||
  code === 0xffff;

const hasXmlDisallowedChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (isXmlDisallowedCodeUnit(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
};

const stripXmlDisallowedChars = (value: string): string => {
  const wellFormed = toWellFormedText(value);
  if (!hasXmlDisallowedChar(wellFormed)) {
    return wellFormed;
  }
  let out = "";
  for (let i = 0; i < wellFormed.length; i += 1) {
    if (!isXmlDisallowedCodeUnit(wellFormed.charCodeAt(i))) {
      out += wellFormed[i];
    }
  }
  return out;
};

const truncateCodePoints = (value: string, maxCodePoints: number): string => {
  const cps = Array.from(value);
  return cps.length > maxCodePoints
    ? `${cps.slice(0, Math.max(1, maxCodePoints - 1)).join("")}…`
    : value;
};

export const escapeSvgText = (value: string): string =>
  stripXmlDisallowedChars(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const formatPlainNumber = (value: number): string => {
  if (!Number.isFinite(value)) {
    return "0";
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const abs = Math.abs(normalized);
  if (abs > studioChartMaxMagnitude) {
    return normalized.toExponential(2);
  }
  if (abs > 0 && abs < 0.005) {
    return Number(normalized.toPrecision(3)).toString();
  }
  // Avoid `Math.round(n * 100)` losing precision for large magnitudes (>= 1e13).
  const fixed =
    abs >= 1e13 ? abs.toFixed(2) : Math.abs(Math.round(normalized * 100) / 100).toFixed(2);
  const roundedSign = normalized < 0 && fixed !== "0.00" ? "-" : "";
  const parts = fixed.split(".");
  const intPart = parts[0] ?? "0";
  const decPart = (parts[1] ?? "").replace(/0+$/, "");
  const groupedInt = intPart.length > 3 ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : intPart;
  return decPart.length > 0
    ? `${roundedSign}${groupedInt}.${decPart}`
    : `${roundedSign}${groupedInt}`;
};

export const formatStudioChartValue = (
  value: number,
  format: StudioChartValueFormat = "number",
  unit?: string,
): string => {
  if (!Number.isFinite(value)) {
    return "0";
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  if (format === "currency") {
    const symbol = unit !== undefined && unit.length > 0 ? unit : "$";
    const sign = normalized < 0 ? "-" : "";
    return `${sign}${symbol}${formatPlainNumber(Math.abs(normalized))}`;
  }
  if (format === "percent") {
    return `${formatPlainNumber(normalized)}%`;
  }
  if (format === "compact") {
    const abs = Math.abs(normalized);
    const sign = normalized < 0 ? "-" : "";
    const rounded2 = Math.round(abs * 100) / 100;
    let scaled: string;
    if (rounded2 >= 1_000_000_000) {
      scaled = `${formatPlainNumber(abs / 1_000_000_000)}B`;
    } else if (rounded2 >= 1_000_000) {
      const mVal = Math.round((abs / 1_000_000) * 100) / 100;
      scaled =
        mVal >= 1000
          ? `${formatPlainNumber(abs / 1_000_000_000)}B`
          : `${formatPlainNumber(abs / 1_000_000)}M`;
    } else if (rounded2 >= 1_000) {
      const kVal = Math.round((abs / 1_000) * 100) / 100;
      scaled =
        kVal >= 1000
          ? `${formatPlainNumber(abs / 1_000_000)}M`
          : `${formatPlainNumber(abs / 1_000)}K`;
    } else {
      scaled = formatPlainNumber(abs);
    }
    return unit !== undefined && unit.length > 0 ? `${sign}${scaled} ${unit}` : `${sign}${scaled}`;
  }
  const base = formatPlainNumber(normalized);
  return unit !== undefined && unit.length > 0 ? `${base} ${unit}` : base;
};

/** Strictly validates an untrusted chart specification with bounded limits. */
export const validateStudioChartSpec = (input: unknown): StudioChartValidationResult => {
  const issues: Array<StudioChartValidationIssue> = [];
  const push = (path: string, message: string) => {
    issues.push({ path, message });
  };

  if (!isPlainObject(input)) {
    return { ok: false, issues: [{ path: "", message: "Chart specification must be an object." }] };
  }

  const rawId = input.id;
  let validId = "";
  if (typeof rawId !== "string" || !safeChartIdPattern.test(rawId) || !isWellFormedText(rawId)) {
    push("id", `Chart id must be 1-${studioChartMaxIdLength} safe characters.`);
  } else {
    validId = rawId;
  }

  const rawKind = input.kind;
  let kind: StudioChartKind = "column";
  if (!isStudioChartKind(rawKind)) {
    push("kind", `Chart kind must be one of: ${studioChartKinds.join(", ")}.`);
  } else {
    kind = rawKind;
  }

  if (input.title !== undefined) {
    if (
      typeof input.title !== "string" ||
      input.title.length > studioChartMaxTitleLength ||
      !isWellFormedText(input.title) ||
      hasXmlDisallowedChar(input.title)
    ) {
      push(
        "title",
        `Chart title must be a valid string of at most ${studioChartMaxTitleLength} chars.`,
      );
    }
  }

  if (input.subtitle !== undefined) {
    if (
      typeof input.subtitle !== "string" ||
      input.subtitle.length > studioChartMaxTitleLength ||
      !isWellFormedText(input.subtitle) ||
      hasXmlDisallowedChar(input.subtitle)
    ) {
      push(
        "subtitle",
        `Chart subtitle must be a valid string of at most ${studioChartMaxTitleLength} chars.`,
      );
    }
  }

  const rawCategories = input.categories;
  const categories: Array<string> = [];
  if (!Array.isArray(rawCategories)) {
    push("categories", "Chart categories must be an array of strings.");
  } else {
    if (rawCategories.length > studioChartMaxCategories) {
      push("categories", `Chart categories cannot exceed ${studioChartMaxCategories}.`);
    }
    for (let i = 0; i < rawCategories.length; i += 1) {
      const cat: unknown = rawCategories[i];
      if (
        typeof cat !== "string" ||
        cat.length > studioChartMaxLabelLength ||
        !isWellFormedText(cat) ||
        hasXmlDisallowedChar(cat)
      ) {
        push(
          `categories[${i}]`,
          `Category label must be a valid string of at most ${studioChartMaxLabelLength} chars.`,
        );
      } else {
        categories.push(cat);
      }
    }
  }

  let xValues: Array<number> | undefined;
  if (input.xValues !== undefined) {
    if (!Array.isArray(input.xValues)) {
      push("xValues", "xValues must be an array of finite numbers.");
    } else {
      if (input.xValues.length === 0 || input.xValues.length > studioChartMaxCategories) {
        push("xValues", `xValues must contain 1-${studioChartMaxCategories} finite numbers.`);
      }
      xValues = [];
      for (let i = 0; i < input.xValues.length; i += 1) {
        const xv: unknown = input.xValues[i];
        if (!isBoundedChartNumber(xv)) {
          push(
            `xValues[${i}]`,
            `xValues entries must be finite numbers within ±${studioChartMaxMagnitude}.`,
          );
        } else {
          xValues.push(xv);
        }
      }
    }
  }

  const expectedPointCount =
    kind === "scatter" && xValues !== undefined ? xValues.length : categories.length;
  if (expectedPointCount === 0) {
    push(
      kind === "scatter" ? "xValues" : "categories",
      kind === "scatter"
        ? "Scatter charts require non-empty xValues or categories."
        : "Charts require at least one category.",
    );
  }

  const rawSeries = input.series;
  const validatedSeries: Array<StudioChartSeries> = [];
  if (!Array.isArray(rawSeries)) {
    push("series", "Chart series must be an array.");
  } else {
    if (rawSeries.length === 0 || rawSeries.length > studioChartMaxSeries) {
      push("series", `Chart must contain between 1 and ${studioChartMaxSeries} series.`);
    } else if ((kind === "pie" || kind === "doughnut") && rawSeries.length !== 1) {
      push("series", "Pie and doughnut charts support exactly 1 series.");
    }
    const seenSeriesIds = new Set<string>();
    for (let i = 0; i < rawSeries.length; i += 1) {
      const entry: unknown = rawSeries[i];
      const basePath = `series[${i}]`;
      if (!isPlainObject(entry)) {
        push(basePath, "Series entry must be an object.");
        continue;
      }
      const sId = entry.id;
      if (typeof sId !== "string" || !safeChartIdPattern.test(sId) || !isWellFormedText(sId)) {
        push(`${basePath}.id`, `Series id must be 1-${studioChartMaxIdLength} safe characters.`);
      } else if (seenSeriesIds.has(sId)) {
        push(`${basePath}.id`, `Duplicate series id "${sId}".`);
      } else {
        seenSeriesIds.add(sId);
      }

      const sName = entry.name;
      if (
        typeof sName !== "string" ||
        sName.trim().length === 0 ||
        sName.length > studioChartMaxLabelLength ||
        !isWellFormedText(sName) ||
        hasXmlDisallowedChar(sName)
      ) {
        push(
          `${basePath}.name`,
          `Series name must be a non-empty string of at most ${studioChartMaxLabelLength} chars.`,
        );
      }

      if (entry.color !== undefined && !isValidStudioChartHexColor(entry.color)) {
        push(`${basePath}.color`, "Series color must be a #RRGGBB hex string.");
      }

      const values: Array<number | null> = [];
      if (!Array.isArray(entry.values)) {
        push(`${basePath}.values`, "Series values must be an array of finite numbers or null.");
      } else {
        if (entry.values.length === 0 || entry.values.length > studioChartMaxCategories) {
          push(
            `${basePath}.values`,
            `Series values must contain 1-${studioChartMaxCategories} entries.`,
          );
        }
        if (expectedPointCount > 0 && entry.values.length !== expectedPointCount) {
          push(
            `${basePath}.values`,
            `Series values length (${entry.values.length}) must match point count (${expectedPointCount}).`,
          );
        }
        for (let j = 0; j < entry.values.length; j += 1) {
          const val: unknown = entry.values[j];
          if (val === null) {
            values.push(null);
          } else if (!isBoundedChartNumber(val)) {
            push(
              `${basePath}.values[${j}]`,
              `Series values must be finite numbers within ±${studioChartMaxMagnitude} or null.`,
            );
          } else if ((kind === "pie" || kind === "doughnut") && val < 0) {
            push(`${basePath}.values[${j}]`, "Pie and doughnut chart values cannot be negative.");
          } else {
            values.push(val);
          }
        }
      }

      if (typeof sId === "string" && typeof sName === "string") {
        validatedSeries.push({
          id: sId,
          name: sName,
          values,
          ...(isValidStudioChartHexColor(entry.color) ? { color: entry.color } : {}),
        });
      }
    }
  }

  let validatedAxis: StudioChartValueAxis | undefined;
  if (input.valueAxis !== undefined) {
    if (!isPlainObject(input.valueAxis)) {
      push("valueAxis", "valueAxis must be an object.");
    } else {
      const ax = input.valueAxis;
      if (ax.min !== undefined && !isBoundedChartNumber(ax.min)) {
        push(
          "valueAxis.min",
          `valueAxis.min must be a finite number within ±${studioChartMaxMagnitude}.`,
        );
      }
      if (ax.max !== undefined && !isBoundedChartNumber(ax.max)) {
        push(
          "valueAxis.max",
          `valueAxis.max must be a finite number within ±${studioChartMaxMagnitude}.`,
        );
      }
      if (isBoundedChartNumber(ax.min) && isBoundedChartNumber(ax.max) && ax.max <= ax.min) {
        push("valueAxis.max", "valueAxis.max must be greater than valueAxis.min.");
      }
      if (
        ax.step !== undefined &&
        (!isBoundedChartNumber(ax.step) || ax.step <= 0 || ax.step < 1e-9)
      ) {
        push("valueAxis.step", "valueAxis.step must be a positive finite number (>= 1e-9).");
      }
      if (
        ax.unit !== undefined &&
        (typeof ax.unit !== "string" ||
          ax.unit.length > studioChartMaxUnitLength ||
          !isWellFormedText(ax.unit) ||
          hasXmlDisallowedChar(ax.unit))
      ) {
        push("valueAxis.unit", `valueAxis.unit must be at most ${studioChartMaxUnitLength} chars.`);
      }
      if (ax.format !== undefined && !isStudioChartValueFormat(ax.format)) {
        push(
          "valueAxis.format",
          `valueAxis.format must be one of: ${studioChartValueFormats.join(", ")}.`,
        );
      }
      validatedAxis = {
        ...(isBoundedChartNumber(ax.min) ? { min: ax.min } : {}),
        ...(isBoundedChartNumber(ax.max) ? { max: ax.max } : {}),
        ...(isBoundedChartNumber(ax.step) && ax.step >= 1e-9 ? { step: ax.step } : {}),
        ...(typeof ax.unit === "string" ? { unit: ax.unit } : {}),
        ...(isStudioChartValueFormat(ax.format) ? { format: ax.format } : {}),
      };
    }
  }

  if (input.legendPosition !== undefined && !isStudioChartLegendPosition(input.legendPosition)) {
    push(
      "legendPosition",
      `legendPosition must be one of: ${studioChartLegendPositions.join(", ")}.`,
    );
  }
  if (input.showDataLabels !== undefined && typeof input.showDataLabels !== "boolean") {
    push("showDataLabels", "showDataLabels must be a boolean.");
  }
  if (input.showGridlines !== undefined && typeof input.showGridlines !== "boolean") {
    push("showGridlines", "showGridlines must be a boolean.");
  }
  if (input.stacked !== undefined && typeof input.stacked !== "boolean") {
    push("stacked", "stacked must be a boolean.");
  }

  let validatedPalette: Array<string> | undefined;
  if (input.palette !== undefined) {
    if (
      !Array.isArray(input.palette) ||
      input.palette.length === 0 ||
      input.palette.length > studioChartMaxSeries
    ) {
      push("palette", `palette must contain 1-${studioChartMaxSeries} #RRGGBB hex colors.`);
    } else {
      validatedPalette = [];
      for (let i = 0; i < input.palette.length; i += 1) {
        const col: unknown = input.palette[i];
        if (!isValidStudioChartHexColor(col)) {
          push(`palette[${i}]`, "palette entries must be #RRGGBB hex strings.");
        } else {
          validatedPalette.push(col);
        }
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      id: validId,
      kind,
      ...(typeof input.title === "string" ? { title: input.title } : {}),
      ...(typeof input.subtitle === "string" ? { subtitle: input.subtitle } : {}),
      categories,
      series: validatedSeries,
      ...(xValues !== undefined ? { xValues } : {}),
      ...(validatedAxis !== undefined ? { valueAxis: validatedAxis } : {}),
      ...(isStudioChartLegendPosition(input.legendPosition)
        ? { legendPosition: input.legendPosition }
        : {}),
      ...(typeof input.showDataLabels === "boolean"
        ? { showDataLabels: input.showDataLabels }
        : {}),
      ...(typeof input.showGridlines === "boolean" ? { showGridlines: input.showGridlines } : {}),
      ...(typeof input.stacked === "boolean" ? { stacked: input.stacked } : {}),
      ...(validatedPalette !== undefined ? { palette: validatedPalette } : {}),
    },
  };
};

export const niceStep = (range: number, targetTickCount: number): number => {
  if (!Number.isFinite(range) || range <= 0) {
    return 1;
  }
  const rough = range / Math.max(1, targetTickCount);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const fraction = rough / magnitude;
  let niceFraction: number;
  if (fraction <= 1) {
    niceFraction = 1;
  } else if (fraction <= 2) {
    niceFraction = 2;
  } else if (fraction <= 2.5) {
    niceFraction = 2.5;
  } else if (fraction <= 5) {
    niceFraction = 5;
  } else {
    niceFraction = 10;
  }
  return niceFraction * magnitude;
};

const cleanAxisTick = (val: number, step: number): number => {
  if (!Number.isFinite(val) || Math.abs(val) < step * 1e-9) {
    return 0;
  }
  if (step > 0 && Number.isFinite(step)) {
    const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 2);
    if (decimals <= 20 && Math.abs(val) < 1e20) {
      const rounded = Number(val.toFixed(decimals));
      if (Number.isFinite(rounded)) {
        return rounded;
      }
    }
  }
  return Number(val.toPrecision(15));
};

export const computeAxisScale = (
  dataMin: number,
  dataMax: number,
  includeZero: boolean,
  axis?: StudioChartValueAxis,
): {
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly ticks: ReadonlyArray<number>;
} => {
  let rawMin = Number.isFinite(dataMin) ? dataMin : 0;
  let rawMax = Number.isFinite(dataMax) ? dataMax : 1;
  if (includeZero) {
    rawMin = Math.min(rawMin, 0);
    rawMax = Math.max(rawMax, 0);
  }
  if (rawMin === rawMax) {
    if (rawMax === 0) {
      rawMax = 1;
    } else if (rawMax > 0) {
      rawMin = 0;
      rawMax = rawMax * 1.2;
    } else {
      rawMin = rawMin * 1.2;
      rawMax = 0;
    }
  }
  let minBound = axis?.min ?? rawMin;
  let maxBound = axis?.max ?? rawMax;
  if (maxBound <= minBound) {
    const scalePad = Math.max(Math.abs(minBound) * 0.25, Math.abs(maxBound) * 0.25, 1e-12);
    if (axis?.min !== undefined && axis?.max === undefined) {
      maxBound = minBound + scalePad;
    } else if (axis?.max !== undefined && axis?.min === undefined) {
      minBound = maxBound - scalePad;
    } else {
      maxBound = minBound + (minBound === 0 ? 1 : scalePad);
    }
  }
  const rawSpan = maxBound - minBound;
  const fallbackSpan = Math.max(Math.abs(minBound) * 0.25, Math.abs(maxBound) * 0.25, 1);
  const span = Number.isFinite(rawSpan) && rawSpan > 0 ? rawSpan : fallbackSpan;
  const nice = niceStep(span, 5);
  const candidateStep = axis?.step !== undefined && axis.step > 0 ? axis.step : nice;
  const step =
    Number.isFinite(candidateStep) &&
    candidateStep > 0 &&
    Number.isFinite(minBound / candidateStep) &&
    Number.isFinite(maxBound / candidateStep) &&
    span / candidateStep <= 1e6
      ? candidateStep
      : nice;
  const computedMin = axis?.min !== undefined ? axis.min : Math.floor(minBound / step) * step;
  const computedMax = axis?.max !== undefined ? axis.max : Math.ceil(maxBound / step) * step;
  const finalMin = Number.isFinite(computedMin) ? computedMin : minBound;
  const finalMax = Number.isFinite(computedMax) ? computedMax : maxBound;
  const safeMax =
    finalMax > finalMin && Number.isFinite(finalMax - finalMin) ? finalMax : finalMin + step;

  const ticks: Array<number> = [];
  const maxTicks = 24;
  const totalSpan =
    Number.isFinite(safeMax - finalMin) && safeMax > finalMin ? safeMax - finalMin : step;
  const effectiveStep = totalSpan / step > maxTicks ? niceStep(totalSpan, 6) : step;
  for (let i = 0; i <= maxTicks; i += 1) {
    const val = finalMin + i * effectiveStep;
    if (val > safeMax + effectiveStep * 1e-6) {
      break;
    }
    const clean = cleanAxisTick(val, effectiveStep);
    ticks.push(clean);
  }
  if (ticks.length === 0) {
    ticks.push(finalMin, safeMax);
  }
  return { min: finalMin, max: safeMax, step: effectiveStep, ticks };
};

export interface StudioChartLegendEntry {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly cssColor: string;
}

export const layoutStudioChartLegend = (args: {
  readonly entries: ReadonlyArray<StudioChartLegendEntry>;
  readonly position: StudioChartLegendPosition;
  readonly width: number;
  readonly height: number;
  readonly headerBottom: number;
  readonly isCircular: boolean;
  readonly leftPad: number;
}): {
  readonly plotArea: StudioChartRect;
  readonly legend: ReadonlyArray<StudioChartLegendItem>;
} => {
  const { entries, position, width, height, headerBottom, isCircular, leftPad } = args;
  const rightLegendWidth = position === "right" ? Math.min(160, Math.round(width * 0.28)) : 0;
  const legendRowHeight = 18;
  const horizontalAvailW = Math.max(80, width - 40);
  const maxHorizontalRows = Math.max(
    1,
    Math.min(
      4,
      Math.floor(Math.max(0, height - headerBottom - (isCircular ? 96 : 124)) / legendRowHeight),
    ),
  );
  const wrappedRows: Array<Array<StudioChartLegendEntry & { readonly x: number }>> = [];
  if (position === "top" || position === "bottom") {
    let cursorX = 0;
    let currentRow: Array<StudioChartLegendEntry & { readonly x: number }> = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const displayLabel = truncateCodePoints(entry.label, 22);
      const itemW = Math.min(
        horizontalAvailW,
        Math.max(58, Math.round(displayLabel.length * 6.2) + 24),
      );
      if (currentRow.length > 0 && cursorX + itemW > horizontalAvailW) {
        wrappedRows.push(currentRow);
        if (wrappedRows.length >= maxHorizontalRows) {
          const remaining = entries.length - i;
          const lastRow = wrappedRows[wrappedRows.length - 1]!;
          if (remaining > 0 && lastRow.length > 0) {
            const prev = lastRow[lastRow.length - 1]!;
            lastRow[lastRow.length - 1] = {
              id: `${prev.id}:more`,
              label: `+${remaining + 1} more`,
              color: prev.color,
              cssColor: prev.cssColor,
              x: prev.x,
            };
          }
          currentRow = [];
          break;
        }
        currentRow = [];
        cursorX = 0;
      }
      currentRow.push({ ...entry, label: displayLabel, x: round2(20 + cursorX) });
      cursorX += itemW;
    }
    if (currentRow.length > 0) {
      wrappedRows.push(currentRow);
    }
  }

  const topLegendHeight =
    position === "top" ? Math.max(24, wrappedRows.length * legendRowHeight + 8) : 0;
  const bottomLegendHeight =
    position === "bottom" ? Math.max(26, wrappedRows.length * legendRowHeight + 10) : 0;
  const rightPad = 20 + rightLegendWidth;
  const topPad = headerBottom + topLegendHeight + 8;
  const bottomPad = (isCircular ? 16 : 44) + bottomLegendHeight;

  const plotArea: StudioChartRect = {
    x: leftPad,
    y: topPad,
    width: Math.max(40, width - leftPad - rightPad),
    height: Math.max(40, height - topPad - bottomPad),
  };

  const legend: Array<StudioChartLegendItem> = [];
  if (position === "right") {
    const lx = round2(plotArea.x + plotArea.width + 16);
    const maxRightItems = Math.max(1, Math.floor((plotArea.height + 12) / legendRowHeight));
    const maxChars = Math.max(8, Math.floor((rightLegendWidth - 30) / 6.2));
    for (let i = 0; i < entries.length; i += 1) {
      if (i === maxRightItems - 1 && i < entries.length - 1) {
        const remaining = entries.length - i;
        const item = entries[i]!;
        legend.push({
          ...item,
          id: `${item.id}:more`,
          label: `+${remaining} more`,
          x: lx,
          y: round2(plotArea.y + 12 + i * legendRowHeight),
        });
        break;
      }
      const item = entries[i]!;
      const label = truncateCodePoints(item.label, maxChars);
      legend.push({ ...item, label, x: lx, y: round2(plotArea.y + 12 + i * legendRowHeight) });
    }
  } else if (position === "top" || position === "bottom") {
    const baseY = position === "top" ? headerBottom + 12 : height - bottomLegendHeight + 14;
    for (let r = 0; r < wrappedRows.length; r += 1) {
      const row = wrappedRows[r]!;
      const ry = round2(baseY + r * legendRowHeight);
      for (const item of row) {
        legend.push({ ...item, y: ry });
      }
    }
  }
  return { plotArea, legend };
};
