import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  studioSlideHeight,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import {
  cropStudioSlideImage,
  newStudioSlideImage,
  newStudioSlideLine,
  newStudioSlideShape,
  newStudioSlideTextBox,
} from "@zeke/shared/studioSlidesObjects";
import { newStudioSlideTable } from "@zeke/shared/studioSlidesTables";
import { studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";
import { deflateSync } from "node:zlib";

/**
 * A deck holding every kind of object the Slides editor makes, built with the
 * editor's own commands and helpers, as a person would by hand: formatted text
 * with bullets, each shape, a line with arrow ends, a group, a cropped picture
 * with rounded corners, a table with a header row and aligned columns, every
 * chart type, speaker notes, and colours from two themes.
 */

const [paper, plain] = studioSlideBuiltInThemes;
if (paper === undefined || plain === undefined) {
  throw new Error("The built-in themes changed.");
}
export const firstThemeAccent = paper.theme.accent;
export const secondThemeAccent = plain.theme.accent;

/** Each slide's speaker notes, which the PowerPoint file keeps and the PDF leaves out. */
export const everyObjectNotes = {
  text: "Open with the 18%, then the Team plan.",
  shapes: "The arrow points at the plan that grew.",
  picture: "Mention where the photo was taken.",
  table: "Europe beat plan by a wide margin.",
  charts: "Four charts made in the editor.",
  agentCharts: "Three chart types only an agent makes: bar, doughnut and scatter.",
} as const;

const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Uint8Array): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
};

/** A 400 × 300 picture in four coloured quarters, so a crop shows which part is left. */
const quarterPicture = (): Buffer => {
  const width = 400;
  const height = 300;
  const quarters = [
    [0x2f, 0x6f, 0xeb],
    [0xc2, 0x60, 0x3f],
    [0x2f, 0x7d, 0x4f],
    [0xe8, 0xb3, 0x39],
  ] as const;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      const colour = quarters[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)]!;
      raw.set(colour, row + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
};

export const everyObjectPictureBytes = quarterPicture();
export const everyObjectAssets: Readonly<Record<string, StudioSlideResolvedAsset>> = {
  "asset-photo": {
    dataUrl: `data:image/png;base64,${everyObjectPictureBytes.toString("base64")}`,
    mimeType: "image/png",
  },
};

/** The charts in the order the export draws them: slide by slide, bottom of the stack first. */
export const everyObjectChartKinds = [
  "column",
  "line",
  "pie",
  "area",
  "bar",
  "doughnut",
  "scatter",
] as const;

const agentCharts: ReadonlyArray<StudioChartSpec> = [
  {
    id: "agent-bar",
    kind: "bar",
    title: "Bookings by region",
    categories: ["North America", "Europe", "Asia"],
    series: [{ id: "bookings", name: "Bookings", values: [142, 78, 40] }],
  },
  {
    id: "agent-doughnut",
    kind: "doughnut",
    title: "Storage",
    categories: ["Files", "Docs", "Cache"],
    series: [{ id: "storage", name: "GB", values: [60, 25, 15] }],
  },
  {
    id: "agent-scatter",
    kind: "scatter",
    title: "Latency against size",
    categories: ["A", "B", "C", "D"],
    xValues: [10, 25, 50, 100],
    series: [{ id: "runs", name: "Runs", values: [4, 9, 14, 21] }],
  },
];

const box = (elementId: string, x: number, y: number, width: number, height: number) => ({
  elementId,
  x,
  y,
  width,
  height,
  rotation: 0,
});

const textSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => [
  { type: "add_element", slideId, element: { ...newStudioSlideTextBox("title"), fontSize: 40 } },
  {
    type: "insert_text",
    slideId,
    elementId: "title",
    at: { paragraph: 0, offset: 0 },
    text: "Revenue grew 18% in Q4",
  },
  { type: "add_element", slideId, element: newStudioSlideTextBox("body") },
  {
    type: "insert_text",
    slideId,
    elementId: "body",
    at: { paragraph: 0, offset: 0 },
    text: "Three things stood out\nTeam plan led new revenue\nEnterprise renewals moved to January",
  },
  {
    type: "set_geometry",
    slideId,
    boxes: [box("title", 80, 60, 1000, 80), box("body", 80, 180, 1000, 300)],
  },
  // Bold, italic, underlined and coloured words in one paragraph.
  {
    type: "format_text",
    slideId,
    elementId: "body",
    range: { start: { paragraph: 0, offset: 0 }, end: { paragraph: 0, offset: 5 } },
    format: { bold: true },
  },
  {
    type: "format_text",
    slideId,
    elementId: "body",
    range: { start: { paragraph: 0, offset: 6 }, end: { paragraph: 0, offset: 12 } },
    format: { italic: true },
  },
  {
    type: "format_text",
    slideId,
    elementId: "body",
    range: { start: { paragraph: 0, offset: 13 }, end: { paragraph: 0, offset: 18 } },
    format: { underline: true, color: paper.theme.accent },
  },
  {
    type: "set_bullets",
    slideId,
    elementId: "body",
    fromParagraph: 1,
    toParagraph: 2,
    bullet: true,
  },
  { type: "set_notes", slideId, notes: everyObjectNotes.text },
];

const shapesSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => [
  { type: "add_element", slideId, element: newStudioSlideShape("rect", "rect", paper.theme) },
  {
    type: "add_element",
    slideId,
    element: newStudioSlideShape("round", "roundRect", paper.theme),
  },
  { type: "add_element", slideId, element: newStudioSlideShape("ellipse", "ellipse", paper.theme) },
  { type: "add_element", slideId, element: newStudioSlideShape("pill", "pill", paper.theme) },
  {
    type: "add_element",
    slideId,
    element: { ...newStudioSlideLine("arrow", paper.theme), arrowStart: true, arrowEnd: true },
  },
  {
    type: "update_element",
    slideId,
    elementId: "pill",
    kind: "shape",
    changes: { fill: paper.theme.accent, label: { text: "Team plan", color: "#ffffff" } },
  },
  {
    type: "set_geometry",
    slideId,
    boxes: [
      box("rect", 80, 120, 240, 160),
      box("round", 360, 120, 240, 160),
      box("ellipse", 640, 120, 240, 160),
      box("pill", 920, 160, 240, 80),
      box("arrow", 200, 420, 760, 0),
    ],
  },
  { type: "group_elements", slideId, elementIds: ["rect", "round"], groupId: "pair" },
  { type: "set_notes", slideId, notes: everyObjectNotes.shapes },
];

const pictureSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => {
  const picture = newStudioSlideImage("photo", "asset-photo", { width: 400, height: 300 });
  const cropped = cropStudioSlideImage(
    picture,
    { width: 400, height: 300 },
    { left: 0.25, top: 0, right: 0, bottom: 0.25 },
  );
  return [
    { type: "add_element", slideId, element: picture },
    {
      type: "update_element",
      slideId,
      elementId: "photo",
      kind: "image",
      changes: { ...cropped, borderRadius: 24, alt: "Four coloured quarters" },
    },
    { type: "set_notes", slideId, notes: everyObjectNotes.picture },
  ];
};

const tableSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => {
  const cells = [
    ["Region", "Q3", "Q4"],
    ["North America", "$110M", "$142M"],
    ["Europe", "$64M", "$78M"],
    ["Asia", "$31M", "$40M"],
  ];
  return [
    { type: "add_element", slideId, element: newStudioSlideTable("regions", 4, 3) },
    ...cells.flatMap((row, rowIndex) =>
      row.map((text, column): StudioSlidesCommand => ({
        type: "edit_table_cell",
        slideId,
        elementId: "regions",
        row: rowIndex,
        column,
        from: 0,
        to: 0,
        text,
      })),
    ),
    { type: "align_table_column", slideId, elementId: "regions", column: 1, align: "center" },
    { type: "align_table_column", slideId, elementId: "regions", column: 2, align: "right" },
    {
      type: "fill_table_cells",
      slideId,
      elementId: "regions",
      cells: [{ row: 2, column: 2 }],
      fill: paper.theme.accent,
    },
    { type: "set_notes", slideId, notes: everyObjectNotes.table },
  ];
};

const editorChartsSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => {
  const kinds = ["column", "line", "pie", "area"] as const;
  return [
    ...kinds.map((kind): StudioSlidesCommand => ({
      type: "add_element",
      slideId,
      element: newStudioSlideChart(`chart-${kind}`, kind),
    })),
    {
      type: "format_chart",
      slideId,
      elementId: "chart-column",
      changes: { title: "Revenue", showDataLabels: true },
    },
    {
      type: "set_geometry",
      slideId,
      boxes: kinds.map((kind, i) =>
        box(`chart-${kind}`, 40 + (i % 2) * 620, 30 + Math.floor(i / 2) * 340, 580, 320),
      ),
    },
    { type: "set_notes", slideId, notes: everyObjectNotes.charts },
  ];
};

/** Charts the editor cannot make but a deck an agent wrote holds; added as the agent added them. */
const agentChartsSlide = (slideId: string): ReadonlyArray<StudioSlidesCommand> => [
  ...agentCharts.map((chart, i): StudioSlidesCommand => ({
    type: "add_element",
    slideId,
    element: {
      id: `el-${chart.id}`,
      kind: "chart",
      x: 40 + i * 410,
      y: 160,
      width: 380,
      height: 400,
      chart,
    },
  })),
  { type: "set_notes", slideId, notes: everyObjectNotes.agentCharts },
];

const blankDeck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: paper.theme,
  slides: [{ id: "slide-text", elements: [] }],
};

const addSlide = (index: number, slideId: string): StudioSlidesCommand => ({
  type: "add_slide",
  index,
  slide: { id: slideId, elements: [] },
});

/** The whole deck, in the Plain theme, with one shape still in the Paper theme's accent. */
export const makeEveryObjectDeck = (): StudioSlidesDeck => {
  const built = applyStudioSlidesCommands(
    blankDeck,
    [
      ...textSlide("slide-text"),
      addSlide(1, "slide-shapes"),
      ...shapesSlide("slide-shapes"),
      addSlide(2, "slide-picture"),
      ...pictureSlide("slide-picture"),
      addSlide(3, "slide-table"),
      ...tableSlide("slide-table"),
      addSlide(4, "slide-charts"),
      ...editorChartsSlide("slide-charts"),
      addSlide(5, "slide-agent-charts"),
      ...agentChartsSlide("slide-agent-charts"),
      // The theme changes every colour that follows it; a colour picked after keeps its own.
      { type: "set_theme", theme: plain.theme },
      {
        type: "add_element",
        slideId: "slide-shapes",
        element: {
          ...newStudioSlideShape("old-accent", "ellipse", plain.theme),
          x: 1040,
          y: 560,
          width: 120,
          height: 120,
          fill: paper.theme.accent,
        },
      },
      { type: "set_background", slideId: "slide-picture", color: "#1f2a37" },
    ],
    studioSlidesDeckOnly,
  );
  if (!built.ok) {
    throw new Error(`The every-object deck did not build: ${built.message}`);
  }
  return built.deck;
};
