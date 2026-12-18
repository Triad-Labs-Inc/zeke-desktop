import {
  defaultStudioSlideTheme,
  type StudioDocumentAssetRef,
  type StudioSlidesDeck,
  type StudioSlidesDeckV1,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  type StudioSlideTextElement,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "@zeke/shared";
import type {
  StudioSlidesImportImage,
  StudioSlidesSaveAnswer,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { StudioSlidesAssetChanges } from "../src/renderer/lib/studioSlidesSessionAssets.ts";

/**
 * Deck fixtures shared by the Slides tests. The version 1 fixtures are migrated
 * the way every reader migrates them, so they keep proving that old decks open.
 */

export const migrateV1Deck = (deck: StudioSlidesDeckV1): StudioSlidesDeck => {
  const migrated = validateStudioSlidesDeck(deck);
  if (!migrated.ok) {
    throw new Error(`Version 1 fixture did not migrate: ${migrated.issues[0]?.message ?? ""}`);
  }
  return migrated.value;
};

export const makeExportDeckV1 = (
  pngAssetId: string,
  fakeSvgAssetId: string,
): StudioSlidesDeckV1 => ({
  schemaVersion: 1,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Summary",
      notes: "Walk the board through Q4 revenue and regional highlights.",
      elements: [
        {
          id: "s1-title",
          kind: "text",
          x: 64,
          y: 48,
          width: 1152,
          height: 80,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "s1-bullets",
          kind: "text",
          x: 64,
          y: 150,
          width: 600,
          height: 360,
          text: "Highlights:",
          bullets: [
            "Revenue reached $260M in Q4.",
            "All desktop workspaces stayed strictly isolated.",
          ],
          fontSize: 20,
          backgroundColor: "#f7f6f3",
          borderColor: "#e9e9e7",
          borderRadius: 10,
        },
        {
          id: "s1-badge",
          kind: "shape",
          shape: "pill",
          x: 700,
          y: 150,
          width: 240,
          height: 48,
          fill: "#5b6b8c",
          label: {
            text: "VERIFIED EXPORT",
            color: "#ffffff",
            fontSize: 14,
            fontWeight: "semibold",
          },
        },
        {
          id: "s1-img",
          kind: "image",
          x: 700,
          y: 220,
          width: 320,
          height: 200,
          assetId: pngAssetId,
          fit: "contain",
          alt: "Architecture diagram",
        },
        {
          id: "s1-fake-svg",
          kind: "image",
          x: 700,
          y: 440,
          width: 320,
          height: 120,
          assetId: fakeSvgAssetId,
          alt: "Disguised SVG",
        },
      ],
    },
    {
      id: "slide-2",
      title: "Regional Table & Column Chart",
      notes: "Highlight North America growth ($142M) and Q4 beat vs Plan.",
      elements: [
        {
          id: "s2-table",
          kind: "table",
          x: 48,
          y: 80,
          width: 540,
          height: 300,
          headerRow: true,
          columnWidths: [2, 1, 1],
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
        {
          id: "s2-chart-col",
          kind: "chart",
          x: 620,
          y: 80,
          width: 610,
          height: 520,
          chartId: "chart-column",
        },
      ],
    },
    {
      id: "slide-3",
      title: "All Remaining Chart Kinds",
      notes: "Verify bar, line, area, pie, doughnut, and scatter charts export natively.",
      elements: [
        {
          id: "s3-bar",
          kind: "chart",
          x: 32,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-bar",
        },
        {
          id: "s3-line",
          kind: "chart",
          x: 445,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-line",
        },
        {
          id: "s3-area",
          kind: "chart",
          x: 858,
          y: 32,
          width: 390,
          height: 310,
          chartId: "chart-area",
        },
        {
          id: "s3-pie",
          kind: "chart",
          x: 32,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-pie",
        },
        {
          id: "s3-doughnut",
          kind: "chart",
          x: 445,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-doughnut",
        },
        {
          id: "s3-scatter",
          kind: "chart",
          x: 858,
          y: 376,
          width: 390,
          height: 310,
          chartId: "chart-scatter",
        },
      ],
    },
  ],
});

export const makeOpsDeckV1 = (assetId: string, chartId: string): StudioSlidesDeckV1 => ({
  schemaVersion: 1,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Summary",
      notes: "Introduce the quarterly review.",
      elements: [
        {
          id: "el-s1-title",
          kind: "text",
          x: 64,
          y: 64,
          width: 1152,
          height: 88,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "el-s1-bullets",
          kind: "text",
          x: 64,
          y: 184,
          width: 1152,
          height: 400,
          text: "Highlights:",
          bullets: [
            "Revenue reached $260M in Q4.",
            "All desktop workspaces stayed isolated on SQLite.",
          ],
          fontSize: 22,
        },
      ],
    },
    {
      id: "slide-2",
      title: "Brand & Architecture",
      notes: "Show the local PNG asset and shape badge.",
      elements: [
        {
          id: "el-s2-pill",
          kind: "shape",
          shape: "pill",
          x: 64,
          y: 48,
          width: 240,
          height: 44,
          fill: "#5b6b8c",
          label: { text: "LOCAL ASSET", color: "#ffffff", fontSize: 14, fontWeight: "semibold" },
        },
        {
          id: "el-s2-img",
          kind: "image",
          x: 64,
          y: 120,
          width: 640,
          height: 480,
          assetId,
          fit: "contain",
          alt: "Workspace logo",
        },
      ],
    },
    {
      id: "slide-3",
      title: "Regional Table",
      notes: "Slide 3 original notes.",
      elements: [
        {
          id: "el-s3-table",
          kind: "table",
          x: 64,
          y: 120,
          width: 1152,
          height: 360,
          headerRow: true,
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
      ],
    },
    {
      id: "slide-4",
      title: "Revenue Chart",
      notes: "Vector chart backed by StudioChartSpec.",
      elements: [
        {
          id: "el-s4-chart",
          kind: "chart",
          x: 80,
          y: 80,
          width: 1120,
          height: 540,
          chartId,
        },
      ],
    },
    {
      id: "slide-5",
      title: "Overflow Check Slide",
      notes: "Includes a deliberately tight text box to surface overflow diagnostics.",
      elements: [
        {
          id: "el-s5-tight-text",
          kind: "text",
          x: 64,
          y: 80,
          width: 260,
          height: 56,
          fontSize: 22,
          text: "This long note intentionally wraps across multiple lines inside a compact box so preview overflow diagnostics are emitted.",
        },
      ],
    },
  ],
});

export const makeViewerDeckV1 = (chartId: string): StudioSlidesDeckV1 => ({
  schemaVersion: 1,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Overview",
      notes: "Speaker note for slide one.",
      elements: [
        {
          id: "s1-title",
          kind: "text",
          x: 64,
          y: 64,
          width: 1152,
          height: 88,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
        },
        {
          id: "s1-bullets",
          kind: "text",
          x: 64,
          y: 184,
          width: 1152,
          height: 400,
          text: "Summary points:",
          bullets: [
            "Enterprise workspaces grew 40% year-over-year.",
            "Local cache kept opening latency below 12ms.",
          ],
          fontSize: 22,
        },
      ],
    },
    {
      id: "slide-2",
      title: "Product Visual",
      notes: "Speaker note for slide two.",
      elements: [
        {
          id: "s2-pill",
          kind: "shape",
          shape: "pill",
          x: 64,
          y: 48,
          width: 240,
          height: 44,
          fill: "#5b6b8c",
          label: { text: "DESKTOP FIRST", color: "#ffffff", fontSize: 14, fontWeight: "semibold" },
        },
        {
          id: "s2-image",
          kind: "image",
          x: 64,
          y: 120,
          width: 640,
          height: 480,
          assetId: "asset-diagram",
          fit: "contain",
          alt: "Architecture diagram",
        },
      ],
    },
    {
      id: "slide-3",
      title: "Regional Metrics",
      notes: "Speaker note for slide three.",
      elements: [
        {
          id: "s3-table",
          kind: "table",
          x: 64,
          y: 120,
          width: 1152,
          height: 360,
          headerRow: true,
          rows: [
            ["Region", "Q3", "Q4"],
            ["North America", "$110M", "$142M"],
            ["Europe", "$64M", "$78M"],
          ],
        },
      ],
    },
    {
      id: "slide-4",
      title: "Revenue Chart",
      notes: "Speaker note for slide four.",
      elements: [
        {
          id: "s4-chart",
          kind: "chart",
          x: 80,
          y: 80,
          width: 1120,
          height: 540,
          chartId,
        },
      ],
    },
    {
      id: "slide-5",
      title: "Overflow Slide",
      notes: "Speaker note for slide five.",
      elements: [
        {
          id: "s5-overflow-text",
          kind: "text",
          x: 64,
          y: 80,
          width: 240,
          height: 56,
          fontSize: 22,
          text: "Deliberately long text that wraps across several lines and overflows its tight bounding box.",
        },
      ],
    },
  ],
});

/** A version 2 text box with every run format and alternating bullets. */
export const richBody: StudioSlideTextElement = {
  id: "rich-body",
  kind: "text",
  x: 64,
  y: 64,
  width: 700,
  height: 400,
  fontSize: 24,
  paragraphs: [
    {
      runs: [{ text: "Lead", italic: true, underline: true, color: "#C2603F" }, { text: " text" }],
    },
    { bullet: true, runs: [{ text: "Bullet", bold: true }, { text: " A" }] },
    { runs: [{ text: "Bridge", bold: true }, { text: " line" }] },
    { bullet: true, runs: [{ text: "Bullet " }, { text: "B", italic: true }] },
  ],
};

/** Two slides: the rich text box under a shape that overlaps it, and a plain title. */
export const makeRichDeck = (): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Formatted",
      notes: "Rich text notes.",
      elements: [
        richBody,
        {
          id: "cover",
          kind: "shape",
          shape: "rect",
          x: 400,
          y: 300,
          width: 300,
          height: 120,
          fill: "#111111",
        },
      ],
    },
    {
      id: "slide-2",
      title: "Second",
      elements: [
        {
          id: "s2-title",
          kind: "text",
          x: 64,
          y: 64,
          width: 900,
          height: 100,
          paragraphs: [{ runs: [{ text: "Second slide" }] }],
        },
      ],
    },
  ],
});

/**
 * The chart parts of an exported `.pptx`, in the order they were added.
 * PptxGenJS numbers charts with a counter shared by every export in the
 * process, so the first chart of an export is not always `chart1.xml`.
 */
export const chartEntriesInOrder = (entryNames: Iterable<string>): ReadonlyArray<string> =>
  [...entryNames]
    .map((name) => ({ name, number: /^ppt\/charts\/chart(\d+)\.xml$/.exec(name)?.[1] }))
    .filter((entry) => entry.number !== undefined)
    .toSorted((a, b) => Number(a.number) - Number(b.number))
    .map((entry) => entry.name);

/** A session's picture import for tests that take no pictures. */
export const refuseSlidesImages: StudioSlidesImportImage = () =>
  Promise.resolve({ ok: false, error: "invalid_request", message: "No pictures in this test." });

/** Main's answer to a save whose version declares `assets`. */
export const savedAnswer = (
  versionNumber: number,
  assets: ReadonlyArray<StudioDocumentAssetRef>,
  versionId = `v${versionNumber}`,
): StudioSlidesSaveAnswer => ({ ok: true, versionId, versionNumber, assets });

/** The pictures a version declares once a save's changes apply to `declared`. */
export const declaredAfter = (
  declared: ReadonlyArray<StudioDocumentAssetRef>,
  changes: StudioSlidesAssetChanges,
): ReadonlyArray<StudioDocumentAssetRef> => {
  // Like main: a re-declared picture is replaced where it sits, a new one goes
  // at the end. A save never declares one id twice.
  const kept = declared
    .filter((asset) => !changes.remove.includes(asset.assetId))
    .map((asset) => changes.declare.find((next) => next.assetId === asset.assetId) ?? asset);
  const keptIds = new Set(kept.map((asset) => asset.assetId));
  return [...kept, ...changes.declare.filter((next) => !keptIds.has(next.assetId))];
};
