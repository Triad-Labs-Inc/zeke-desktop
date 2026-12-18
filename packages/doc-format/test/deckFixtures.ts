import {
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  validateStudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";

/** `deck` as Studio stores it; throws when Studio refuses it. */
export const validDeck = (deck: unknown): StudioSlidesDeck => {
  const result = validateStudioSlidesDeck(deck);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.issues));
  }
  return result.value;
};

const harbour = studioSlideBuiltInThemes.find((theme) => theme.id === "harbour")!.theme;

/** A slide with one of every kind of object and every optional field a person can set. */
export const everyObjectSlide: StudioSlide = {
  id: "slide-every",
  title: "Quarterly review",
  layout: "titleAndBody",
  background: { color: "#f3f5f8", assetId: "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f001" },
  notes: "Open with the headline.\nThen walk the table.\tPause for questions.",
  elements: [
    {
      id: "el-text",
      kind: "text",
      x: 96,
      y: 80,
      width: 1088,
      height: 220,
      rotation: -4.5,
      opacity: 0.9,
      zIndex: 3,
      groupId: "group-1",
      paragraphs: [
        {
          runs: [
            { text: "Revenue " },
            { text: "grew", bold: true, color: "#c9a227" },
            { text: " 24% ", italic: true, underline: true },
            { text: "🚀 fast" },
          ],
        },
        { runs: [] },
        { runs: [{ text: "First point" }], bullet: true },
        { runs: [{ text: "Second ", bold: true }, { text: "point" }], bullet: true },
      ],
      fontSize: 32,
      fontWeight: "semibold",
      align: "center",
      verticalAlign: "middle",
      color: "#1d2b44",
      backgroundColor: "#e4e9f0",
      borderColor: "#a8b3c4",
      borderRadius: 12,
      padding: 16,
      lineHeight: 1.4,
      fontFamily: "serif",
    },
    {
      id: "el-shape",
      kind: "shape",
      x: 100,
      y: 320,
      width: 240,
      height: 120,
      rotation: 15,
      groupId: "group-1",
      shape: "roundRect",
      fill: "#c9a227",
      stroke: "#1d2b44",
      strokeWidth: 2,
      borderRadius: 18,
      label: { text: "Launch", color: "#ffffff", fontSize: 20, fontWeight: "bold", align: "right" },
    },
    {
      id: "el-line",
      kind: "shape",
      x: 380,
      y: 380,
      width: 200,
      height: 0,
      shape: "line",
      stroke: "#5b6b8c",
      strokeWidth: 3,
      arrowStart: true,
      arrowEnd: true,
    },
    {
      id: "el-image",
      kind: "image",
      x: 620,
      y: 320,
      width: 320,
      height: 200,
      assetId: "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f002",
      fit: "cover",
      crop: { left: 0.1, top: 0.05, right: 0.2, bottom: 0 },
      borderRadius: 8,
      stroke: "#a8b3c4",
      strokeWidth: 1,
      alt: "The launch team on stage",
    },
    {
      id: "el-table",
      kind: "table",
      x: 96,
      y: 460,
      width: 600,
      height: 200,
      rows: [
        ["Region", "Q1", "Q2"],
        ["North", "120", "140"],
        ["South", "90", "110"],
      ],
      headerRow: true,
      columnWidths: [2, 1, 1],
      fontSize: 16,
      headerFill: "#1d2b44",
      headerColor: "#ffffff",
      stripeFill: "#f3f5f8",
      borderColor: "#a8b3c4",
      cellColor: "#1d2b44",
      borders: "rows",
      columnAligns: ["left", "right", "center"],
      cellFills: [
        [null, null, null],
        ["#ffeeaa", null, null],
        [null, null, "#eef2f7"],
      ],
    },
    {
      id: "el-chart",
      kind: "chart",
      x: 720,
      y: 460,
      width: 480,
      height: 240,
      chartId: "chart-revenue",
      chart: {
        id: "chart-revenue",
        kind: "column",
        title: "Revenue by region",
        subtitle: "In thousands",
        categories: ["North", "South"],
        series: [
          { id: "s-q1", name: "Q1", values: [120, 90] },
          { id: "s-q2", name: "Q2", values: [140, null], color: "#c9a227" },
        ],
        legendPosition: "bottom",
        showDataLabels: true,
      },
    },
  ],
};

/** A deck with a built-in theme, every kind of object, and slides with and without optional fields. */
export const everyObjectDeck: StudioSlidesDeck = validDeck({
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: harbour,
  slides: [
    everyObjectSlide,
    { id: "slide-blank", elements: [] },
    {
      id: "slide-section",
      layout: "section",
      background: {},
      elements: [
        {
          id: "el-section-title",
          kind: "text",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          paragraphs: [{ runs: [{ text: "Next: plans" }] }],
        },
        { id: "el-empty-box", kind: "text", x: 10, y: 10, width: 100, height: 40, paragraphs: [] },
      ],
    },
  ],
});

/** The text of a dense slide's body: six bullets, some words formatted. */
const bodyParagraphs = (slide: number) =>
  Array.from({ length: 6 }, (_, point) => ({
    bullet: true as const,
    runs: [
      { text: `Point ${point + 1} of slide ${slide + 1}: ` },
      { text: "pipeline coverage", bold: true as const },
      { text: " rose against plan while churn held steady across the " },
      { text: "enterprise segment", italic: true as const, color: "#c2603f" },
      { text: "." },
    ],
  }));

const denseSlide = (slide: number): StudioSlide => {
  const id = `slide-${slide + 1}`;
  const elements: Array<StudioSlideElement> = [
    {
      id: `${id}-title`,
      kind: "text",
      x: 64,
      y: 40,
      width: 1152,
      height: 96,
      paragraphs: [{ runs: [{ text: `Slide ${slide + 1}: quarterly business review` }] }],
      fontSize: 40,
      fontWeight: "bold",
      color: "#1f2a37",
      fontFamily: "sans",
    },
    {
      id: `${id}-body`,
      kind: "text",
      x: 64,
      y: 160,
      width: 560,
      height: 480,
      paragraphs: bodyParagraphs(slide),
      fontSize: 20,
      lineHeight: 1.3,
      color: "#37352f",
    },
    {
      id: `${id}-table`,
      kind: "table",
      x: 656,
      y: 160,
      width: 560,
      height: 240,
      rows: [
        ["Region", "Q1", "Q2", "Q3"],
        ...["North", "South", "East", "West"].map((region, row) => [
          region,
          ...[1, 2, 3].map((quarter) => `$${(slide * 7 + row * 13 + quarter * 5) % 900}k`),
        ]),
      ],
      headerRow: true,
      headerFill: "#1d2b44",
      headerColor: "#ffffff",
      stripeFill: "#f3f5f8",
      columnAligns: ["left", "right", "right", "right"],
    },
    {
      id: `${id}-shape`,
      kind: "shape",
      x: 656,
      y: 420,
      width: 260,
      height: 80,
      shape: "roundRect",
      fill: "#c2603f",
      label: { text: "On track", color: "#ffffff", fontWeight: "semibold" },
    },
    {
      id: `${id}-image`,
      kind: "image",
      x: 936,
      y: 420,
      width: 280,
      height: 220,
      assetId: `0d7a6c1e-2b3f-4c5d-8e9f-${String(slide).padStart(12, "0")}`,
      fit: "cover",
      alt: `Photo for slide ${slide + 1}`,
    },
  ];
  if (slide % 4 === 0) {
    elements.push({
      id: `${id}-chart`,
      kind: "chart",
      x: 656,
      y: 520,
      width: 260,
      height: 160,
      chartId: `${id}-chart-spec`,
      chart: {
        id: `${id}-chart-spec`,
        kind: "line",
        title: "Pipeline",
        categories: ["Jan", "Feb", "Mar", "Apr", "May", "Jun"],
        series: [
          { id: "s1", name: "Plan", values: [10, 12, 14, 16, 18, 20] },
          { id: "s2", name: "Actual", values: [9, 13, 15, 15, 19, 22] },
        ],
      },
    });
  }
  return {
    id,
    title: `Quarterly business review ${slide + 1}`,
    layout: "titleAndBody",
    background: { color: "#fbfaf7" },
    notes:
      `Speaker notes for slide ${slide + 1}. ` +
      "Remind everyone of the goal, call out the two regions that moved most, " +
      "and hand over to finance for the forecast before taking questions.",
    elements,
  };
};

/**
 * A dense deck as people make them: each slide a title, a six-bullet body
 * with formatted words, a five-row table, a labelled shape, a picture, and
 * a chart every fourth slide, with a background and speaker notes.
 */
export const denseDeck = (slides: number): StudioSlidesDeck =>
  validDeck({
    schemaVersion: 2,
    width: 1280,
    height: 720,
    theme: harbour,
    slides: Array.from({ length: slides }, (_, slide) => denseSlide(slide)),
  });
