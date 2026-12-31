import {
  studioChartKinds,
  studioChartLegendPositions,
  studioChartMaxCategories,
  studioChartMaxSeries,
  studioChartValueFormats,
} from "./studioCharts.ts";
import {
  studioMaxTableCols,
  studioMaxTableRows,
  studioSlideElementKinds,
  studioSlideFontFamilies,
  studioSlideFontWeights,
  studioSlideImageFits,
  studioSlideShapeKinds,
  studioSlideTableBorders,
  studioSlideTextAligns,
  studioSlideVerticalAligns,
} from "./studioSlidesTypes.ts";

/** What an object on a slide takes, in the words agents read. */
export const studioSlideElementFields = {
  all: {
    id: "Required unique ID across the whole deck (1-128 chars, [A-Za-z0-9_.:-]).",
    kind: studioSlideElementKinds,
    x: "Number >= 0 (slide pixels on 1280x720 canvas).",
    y: "Number >= 0.",
    width: "Positive number.",
    height: "Positive number.",
    rotation: "Optional degrees (-360..360).",
    opacity: "Optional number (0..1).",
    zIndex:
      "Optional integer (-1000..1000); defaults to 0, drawn lowest-first (negative behind default elements, positive in front), ties broken by list order.",
    groupId: "Optional safe ID to group sibling elements on the same slide.",
  },
  byKind: {
    text: {
      required: ["id", "kind", "x", "y", "width", "height", "paragraphs"],
      paragraphs:
        'Array of { bullet?: true, runs: [{ text, bold?: true, italic?: true, underline?: true, color?: "#RRGGBB" }] }. Run text MUST NOT contain newline characters; use separate paragraphs instead.',
      optional: {
        fontSize: "Number in [8, 160] px (e.g. 42 title, 28 heading, 18-20 body, 14 caption).",
        fontWeight: studioSlideFontWeights,
        align: studioSlideTextAligns,
        verticalAlign: studioSlideVerticalAligns,
        fontFamily: studioSlideFontFamilies,
        color: "#RRGGBB",
        backgroundColor: "#RRGGBB",
        borderColor: "#RRGGBB",
        borderRadius: "Number in [0, 200]",
        padding: "Number in [0, 120]",
        lineHeight: "Number in [0.8, 3] (e.g. 1.25 - 1.45)",
      },
    },
    shape: {
      required: ["id", "kind", "shape", "x", "y", "width", "height"],
      shape: studioSlideShapeKinds,
      optional: {
        fill: "#RRGGBB (omit for no fill)",
        stroke: "#RRGGBB (omit for no stroke)",
        strokeWidth: "Number in [0, 40]",
        borderRadius: "Number in [0, 200]",
        label:
          '{ text: string, color?: "#RRGGBB", fontSize?: number in [8, 160], fontWeight?, align? }',
        arrowStart: "true (lines only)",
        arrowEnd: "true (lines only)",
      },
    },
    table: {
      required: ["id", "kind", "x", "y", "width", "height", "rows"],
      rows: `Rectangular 2D array of strings (max ${studioMaxTableRows} rows x ${studioMaxTableCols} cols).`,
      optional: {
        headerRow: "boolean (default true)",
        columnWidths: "Array of positive relative weights matching column count",
        fontSize: "Number in [8, 64] px (default 14)",
        borders: studioSlideTableBorders,
        columnAligns: `Array of ${studioSlideTextAligns.join(" | ")} matching column count`,
        headerFill: "#RRGGBB",
        headerColor: "#RRGGBB",
        stripeFill: "#RRGGBB",
        borderColor: "#RRGGBB",
        cellColor: "#RRGGBB",
        cellFills: "2D array of '#RRGGBB' | null matching rows shape",
      },
    },
    chart: {
      required: ["id", "kind", "x", "y", "width", "height"],
      reference:
        "Provide either inline chart: StudioChartSpec or chartId referencing envelope charts.",
      chartSpec: {
        required: ["id", "kind", "categories", "series"],
        kind: studioChartKinds,
        categories: `Array of strings (max ${studioChartMaxCategories})`,
        series: `Array of { id, name, values: (number | null)[], color?: "#RRGGBB" } (1..${studioChartMaxSeries} series; each values.length must equal categories.length)`,
        optional: {
          title: "string",
          subtitle: "string",
          xValues: "number[] (scatter charts)",
          valueAxis: {
            min: "number",
            max: "number",
            step: "positive number",
            unit: "string (currency symbol prefix when format is 'currency', e.g. '$'; suffix for 'number'/'compact')",
            format: studioChartValueFormats,
          },
          legendPosition: studioChartLegendPositions,
          showDataLabels: "boolean",
          showGridlines: "boolean",
          stacked: "boolean",
          palette: "Array of #RRGGBB colors",
        },
      },
    },
    image: {
      required: ["id", "kind", "assetId", "x", "y", "width", "height"],
      optional: {
        fit: studioSlideImageFits,
        crop: "{ left, top, right, bottom } fractions in [0, 0.95] with left+right <= 0.95 and top+bottom <= 0.95",
        borderRadius: "Number in [0, 200]",
        stroke: "#RRGGBB",
        strokeWidth: "Number in [0, 40]",
        alt: "string",
      },
    },
  },
} as const;
