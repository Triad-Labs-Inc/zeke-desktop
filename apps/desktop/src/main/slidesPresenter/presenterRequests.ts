import { type StudioChartSpec, validateStudioChartSpec } from "@zeke/shared/studioCharts";
import {
  safeStudioRasterDataUrlPattern,
  type StudioSlideResolvedAsset,
  validateStudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import type { SlidesPresenterStart } from "../../slidesPresenterIpc.ts";

/**
 * Checks what the app window asks to present before it reaches another
 * window: a valid deck, valid charts and only pictures as data URLs.
 * Anything else is refused whole.
 */

/** More than any deck holds: a deck's charts outside its slides, as a Studio file keeps them. */
const maxCharts = 256;
const maxTitleLength = 300;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeCharts = (input: unknown): ReadonlyArray<StudioChartSpec> | null => {
  if (!Array.isArray(input) || input.length > maxCharts) {
    return null;
  }
  const charts: Array<StudioChartSpec> = [];
  for (const raw of input) {
    const checked = validateStudioChartSpec(raw);
    if (!checked.ok) {
      return null;
    }
    charts.push(checked.value);
  }
  return charts;
};

const decodeAssets = (
  input: unknown,
): Readonly<Record<string, StudioSlideResolvedAsset>> | null => {
  if (!isRecord(input)) {
    return null;
  }
  const assets: Record<string, StudioSlideResolvedAsset> = {};
  for (const [assetId, raw] of Object.entries(input)) {
    if (
      !isRecord(raw) ||
      typeof raw["dataUrl"] !== "string" ||
      typeof raw["mimeType"] !== "string" ||
      !safeStudioRasterDataUrlPattern.test(raw["dataUrl"])
    ) {
      return null;
    }
    assets[assetId] = { dataUrl: raw["dataUrl"], mimeType: raw["mimeType"] };
  }
  return assets;
};

export const decodeSlidesPresenterStart = (input: unknown): SlidesPresenterStart | null => {
  if (!isRecord(input)) {
    return null;
  }
  const { title, startIndex } = input;
  if (
    typeof title !== "string" ||
    title.length > maxTitleLength ||
    typeof startIndex !== "number" ||
    !Number.isInteger(startIndex)
  ) {
    return null;
  }
  const charts = decodeCharts(input["charts"]);
  const resolvedAssets = decodeAssets(input["resolvedAssets"]);
  if (charts === null || resolvedAssets === null) {
    return null;
  }
  const deck = validateStudioSlidesDeck(input["deck"], {
    chartIds: new Set(charts.map((chart) => chart.id)),
  });
  if (!deck.ok) {
    return null;
  }
  return { title, deck: deck.value, charts, resolvedAssets, startIndex };
};
