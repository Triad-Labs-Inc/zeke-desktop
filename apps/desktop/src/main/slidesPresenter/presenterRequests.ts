import { type StudioChartSpec, validateStudioChartSpec } from "@zeke/shared/studioCharts";
import {
  safeStudioRasterDataUrlPattern,
  validateStudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { Option, Schema } from "effect";
import type { SlidesPresenterJump, SlidesPresenterStart } from "../../slidesPresenterIpc.ts";

/**
 * Checks what a window asks of presenter view. A deck to present must be
 * valid, with valid charts and only pictures as data URLs, before it
 * reaches another window; anything else is refused whole.
 */

/** More than any deck holds: a deck's charts outside its slides, as a Studio file keeps them. */
const maxCharts = 256;
const maxTitleLength = 300;

const StartRequest = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(maxTitleLength)),
  startIndex: Schema.Int,
  // Checked below by the deck's and charts' own validators, which also migrate them.
  deck: Schema.Unknown,
  charts: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(maxCharts)),
  resolvedAssets: Schema.Record(
    Schema.String,
    Schema.Struct({
      dataUrl: Schema.String.check(Schema.isPattern(safeStudioRasterDataUrlPattern)),
      mimeType: Schema.String,
    }),
  ),
});

const decodeStartRequest = Schema.decodeUnknownOption(StartRequest);

const decodeCharts = (input: ReadonlyArray<unknown>): ReadonlyArray<StudioChartSpec> | null => {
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

export const decodeSlidesPresenterStart = (input: unknown): SlidesPresenterStart | null => {
  const request = decodeStartRequest(input);
  if (Option.isNone(request)) {
    return null;
  }
  const { title, startIndex, resolvedAssets } = request.value;
  const charts = decodeCharts(request.value.charts);
  if (charts === null) {
    return null;
  }
  const deck = validateStudioSlidesDeck(request.value.deck, {
    chartIds: new Set(charts.map((chart) => chart.id)),
  });
  return deck.ok ? { title, deck: deck.value, charts, resolvedAssets, startIndex } : null;
};

const decodeStep = Schema.decodeUnknownOption(Schema.Struct({ delta: Schema.Literals([1, -1]) }));
const decodeJump = Schema.decodeUnknownOption(
  Schema.Struct({ to: Schema.Literals(["first", "last"]) }),
);

/** A presentation window's step: 1 or -1, else `null`. */
export const decodePresenterStep = (input: unknown): 1 | -1 | null =>
  Option.getOrNull(Option.map(decodeStep(input), (request) => request.delta));

/** A presentation window's jump to the first or last slide, else `null`. */
export const decodePresenterJump = (input: unknown): SlidesPresenterJump | null =>
  Option.getOrNull(Option.map(decodeJump(input), (request) => request.to));

const decodeEnd = Schema.decodeUnknownOption(Schema.Struct({ presentationId: Schema.Int }));

/** The presentation the app window asks to end, else `null`. */
export const decodePresentationId = (input: unknown): number | null =>
  Option.getOrNull(Option.map(decodeEnd(input), (request) => request.presentationId));
