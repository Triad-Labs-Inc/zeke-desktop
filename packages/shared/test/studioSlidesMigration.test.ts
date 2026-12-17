import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { studioDocumentToolSchemas } from "../src/studioDocumentContracts.ts";
import {
  checkStudioSlideOverflow,
  defaultStudioSlideTheme,
  layoutStudioSlideText,
  migrateStudioSlidesDeck,
  renderStudioSlidesPrintHtml,
  renderStudioSlideSvg,
  type StudioSlide,
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  studioMaxSlideTextRuns,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTextElement,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import { makeFiveSlideFixtureV1, makeTextVariantsFixtureV1 } from "./studioSlidesV1Fixtures.ts";

/** The issues of a refused deck, or a failure when it was accepted. */
const issuesOf = (result: ReturnType<typeof validateStudioSlidesDeck>) => {
  if (result.ok) {
    throw new Error("Expected the deck to be refused.");
  }
  return result.issues;
};

const validateBox = (paragraphs: unknown) =>
  validateStudioSlidesDeck({
    ...deckOf([]),
    slides: [{ id: "s1", elements: [{ ...textBox({}), paragraphs }] }],
  });

const version1Box = (id: string, text: string, bullets?: ReadonlyArray<string>) => ({
  id,
  kind: "text",
  x: 0,
  y: 0,
  width: 400,
  height: 200,
  text,
  ...(bullets !== undefined ? { bullets } : {}),
});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const migrate = (raw: unknown): StudioSlidesDeck => {
  const result = validateStudioSlidesDeck(raw);
  if (!result.ok) {
    throw new Error(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
  }
  return result.value;
};

const renderAll = (deck: StudioSlidesDeck): ReadonlyArray<string> =>
  deck.slides.map((slide, slideIndex) =>
    renderStudioSlideSvg({ slide, theme: deck.theme, charts: [], resolvedAssets: {}, slideIndex }),
  );

const textBox = (overrides: Partial<StudioSlideTextElement>): StudioSlideTextElement => ({
  id: "box",
  kind: "text",
  x: 100,
  y: 100,
  width: 600,
  height: 300,
  paragraphs: [],
  ...overrides,
});

const deckOf = (slides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides,
});

// Recorded with the version 1 renderer before the format changed. A migrated
// version 1 deck must draw byte for byte what it drew before.
const version1SvgHashes = {
  five: [
    "33da503e4553673c2fe9eddbae595af0a1866de84fe7987d5b4a0d1654602549",
    "bb59aaf2aab48737d88ff90e0cedc39def549ce7843b48ffc580ec16acc3a112",
    "4942300de3959cc757b0138ade0562d6d73464fc9ab3456ec1bec4dd2675ef51",
    "5cf3ed18b720238d5e97ab1cc330ff32f5f57aa6873de5dc4b2fcf6dabc5201d",
    "05c432faadad2799249d7aeda42209e9141c0370c238b3858d233d36d801ef47",
  ],
  variants: ["38ea57caa6c695a63765a82a18ea9c3ae6b42de2bd9f26a7dda93a848c7b47f2"],
};

describe("deck format 2 migration", () => {
  it("migrates every version 1 fixture and draws it exactly as version 1 did", () => {
    const five = migrate(makeFiveSlideFixtureV1());
    const variants = migrate(makeTextVariantsFixtureV1());
    expect(five.schemaVersion).toBe(2);
    expect(renderAll(five).map(sha256)).toEqual(version1SvgHashes.five);
    expect(renderAll(variants).map(sha256)).toEqual(version1SvgHashes.variants);
  });

  it("turns text and bullets into paragraphs, bullets last", () => {
    const deck = migrate(makeFiveSlideFixtureV1());
    const bulletsBox = deck.slides[0]!.elements.find((el) => el.id === "s1-bullets");
    expect(bulletsBox).toMatchObject({
      kind: "text",
      paragraphs: [
        { runs: [{ text: "Key quarterly takeaways:" }] },
        {
          bullet: true,
          runs: [{ text: "Net revenue grew 40% year-over-year across enterprise workspaces." }],
        },
        {
          bullet: true,
          runs: [
            {
              text: "Local desktop caching cut median message open latency under 12 milliseconds.",
            },
          ],
        },
        {
          bullet: true,
          runs: [{ text: "Two-way Zeke Sync adoption doubled with zero cross-workspace leaks." }],
        },
      ],
    });
    expect(bulletsBox).not.toHaveProperty("text");
    expect(bulletsBox).not.toHaveProperty("bullets");

    const variants = migrate(makeTextVariantsFixtureV1());
    const bulletsOnly = variants.slides[0]!.elements.find((el) => el.id === "v-bullets-only");
    // Whitespace-only lead text drew nothing in version 1, so it has no paragraph.
    expect(bulletsOnly).toMatchObject({
      paragraphs: [
        {
          bullet: true,
          runs: [{ text: "First bullet that is long enough to wrap onto a second line" }],
        },
        { bullet: true, runs: [] },
        { bullet: true, runs: [{ text: "Third" }] },
      ],
    });
  });

  it("is a pure function that leaves unknown input for validation to report", () => {
    const raw = makeFiveSlideFixtureV1();
    const snapshot = JSON.stringify(raw);
    migrateStudioSlidesDeck(raw);
    expect(JSON.stringify(raw)).toBe(snapshot);
    expect(migrateStudioSlidesDeck("not a deck")).toBe("not a deck");
    const future = { ...raw, schemaVersion: 3 };
    expect(migrateStudioSlidesDeck(future)).toBe(future);
    expect(issuesOf(validateStudioSlidesDeck(future))[0]!.message).toBe(
      "Slides deck schemaVersion must be 2 (version 1 decks are migrated).",
    );
  });

  it("describes version 2 to agents in the create and patch tools", () => {
    for (const operation of ["create", "patch"]) {
      const tool = studioDocumentToolSchemas.find((schema) => schema.operation === operation);
      expect(tool?.description).toContain("deck schemaVersion 2");
      expect(tool?.description).toContain("Version 1 text (text plus bullets) is accepted");
    }
  });

  it("accepts version 1 text inside a version 2 deck, as an agent may still send it", () => {
    const deck = migrate({
      ...deckOf([]),
      slides: [
        {
          id: "s1",
          elements: [{ id: "t1", kind: "text", x: 0, y: 0, width: 400, height: 200, text: "Hi" }],
        },
      ],
    });
    expect(deck.slides[0]!.elements[0]).toMatchObject({ paragraphs: [{ runs: [{ text: "Hi" }] }] });

    const both = validateStudioSlidesDeck({
      ...deckOf([]),
      slides: [
        {
          id: "s1",
          elements: [
            {
              id: "t1",
              kind: "text",
              x: 0,
              y: 0,
              width: 400,
              height: 200,
              text: "Hi",
              paragraphs: [],
            },
          ],
        },
      ],
    });
    expect(issuesOf(both)[0]).toMatchObject({
      path: "slides[0].elements[0].paragraphs",
      message: "Use paragraphs, or text and bullets, not both.",
    });

    // Malformed version 1 text is left as sent, so the error names what was sent.
    const malformed = validateStudioSlidesDeck({
      ...deckOf([]),
      slides: [
        {
          id: "s1",
          elements: [
            { id: "t1", kind: "text", x: 0, y: 0, width: 400, height: 200, text: 42 },
            { id: "t2", kind: "text", x: 0, y: 0, width: 400, height: 200, text: "", bullets: [1] },
          ],
        },
      ],
    });
    expect(issuesOf(malformed).map((issue) => [issue.path, issue.message])).toEqual([
      ["slides[0].elements[0].text", "Text element text must be a string."],
      ["slides[0].elements[1].bullets", "Text element bullets must be an array of strings."],
    ]);

    // Version 1 text in a deck with the wrong version names only the version.
    const unversioned = validateStudioSlidesDeck({
      ...deckOf([]),
      schemaVersion: 3,
      slides: [
        {
          id: "s1",
          elements: [{ id: "t1", kind: "text", x: 0, y: 0, width: 400, height: 200, text: "Hi" }],
        },
      ],
    });
    expect(issuesOf(unversioned).map((issue) => issue.path)).toEqual(["schemaVersion"]);
  });

  it("refuses oversized version 1 text without splitting it", () => {
    const oversized = {
      ...deckOf([]),
      schemaVersion: 1,
      slides: [
        {
          id: "s1",
          elements: [version1Box("t1", "\n".repeat(studioMaxSlideTextLength + 1))],
        },
        {
          id: "s2",
          elements: [
            version1Box(
              "t2",
              "a",
              Array.from({ length: 101 }, () => "b"),
            ),
          ],
        },
      ],
    };
    // Left as sent: still version 1 text, never split into paragraphs.
    expect(migrateStudioSlidesDeck(oversized)).toMatchObject({
      slides: [
        { elements: [oversized.slides[0]!.elements[0]] },
        { elements: [oversized.slides[1]!.elements[0]] },
      ],
    });
    const message = `Text and bullets exceed ${studioMaxSlideTextLength} characters or 100 bullets.`;
    expect(issuesOf(validateStudioSlidesDeck(oversized))).toEqual([
      { path: "slides[0].elements[0].text", code: "limit_exceeded", message },
      { path: "slides[1].elements[0].text", code: "limit_exceeded", message },
    ]);

    const tooManySlides = {
      ...oversized,
      slides: Array.from({ length: 101 }, (_slide, s) => ({
        id: `s${s}`,
        elements: [version1Box(`t${s}`, "x")],
      })),
    };
    expect(migrateStudioSlidesDeck(tooManySlides)).toMatchObject({
      slides: { 0: { elements: [{ text: "x" }] } },
    });
  });

  it("splits a version 1 bullet with line breaks into one bullet per line", () => {
    const deck = migrate({
      ...deckOf([]),
      schemaVersion: 1,
      slides: [
        {
          id: "s1",
          elements: [
            {
              id: "t1",
              kind: "text",
              x: 0,
              y: 0,
              width: 400,
              height: 200,
              text: "Lead",
              bullets: ["A\nB", "C\n  ", "D\r\n\r\nE", "", " "],
            },
          ],
        },
      ],
    });
    expect(deck.slides[0]!.elements[0]).toMatchObject({
      paragraphs: [
        { runs: [{ text: "Lead" }] },
        { bullet: true, runs: [{ text: "A" }] },
        { bullet: true, runs: [{ text: "B" }] },
        { bullet: true, runs: [{ text: "C" }] },
        { bullet: true, runs: [{ text: "D" }] },
        { bullet: true, runs: [{ text: "E" }] },
        { bullet: true, runs: [] },
        { bullet: true, runs: [] },
      ],
    });
  });

  it("migrates a version 1 box with as many lines as version 1 allowed", () => {
    const lines = "x\n".repeat(studioMaxSlideTextLength / 2);
    const deck = migrate({
      ...deckOf([]),
      schemaVersion: 1,
      slides: [
        {
          id: "s1",
          elements: [
            // 20,000 lines and 100 empty bullets: the most version 1 allowed.
            {
              id: "t1",
              kind: "text",
              x: 0,
              y: 0,
              width: 400,
              height: 200,
              text: `x${"\n".repeat(studioMaxSlideTextLength - 1)}`,
              bullets: Array.from({ length: 100 }, () => ""),
            },
            { id: "t2", kind: "text", x: 0, y: 0, width: 400, height: 200, text: lines },
          ],
        },
      ],
    });
    expect(deck.slides[0]!.elements[0]).toMatchObject({
      paragraphs: { length: studioMaxSlideTextParagraphs },
    });
    // 10,000 lines of "x" and the empty line after the last break.
    expect(deck.slides[0]!.elements[1]).toMatchObject({
      paragraphs: { length: studioMaxSlideTextLength / 2 + 1 },
    });
  });
});

describe("deck format 2 rich text validation", () => {
  it("drops empty runs, merges runs with the same format and drops false marks", () => {
    const result = validateBox([
      {
        bullet: false,
        runs: [
          { text: "Hel", bold: true },
          { text: "", italic: true },
          { text: "lo", bold: true, italic: false },
          { text: " world", color: "#C2603F" },
        ],
      },
      { bullet: true, runs: [] },
    ]);
    expect(result.ok && result.value.slides[0]!.elements[0]).toMatchObject({
      paragraphs: [
        {
          runs: [
            { text: "Hello", bold: true },
            { text: " world", color: "#C2603F" },
          ],
        },
        { bullet: true, runs: [] },
      ],
    });
  });

  it("refuses line breaks inside runs, bad marks and bad colours", () => {
    const result = validateBox([
      { runs: [{ text: "two\nlines" }] },
      { runs: [{ text: "x", bold: "yes", color: "red" }] },
      { runs: "not runs" },
      { bullet: 1, runs: [] },
    ]);
    expect(issuesOf(result).map((issue) => issue.message)).toEqual([
      "Run text cannot contain line breaks; start a new paragraph instead.",
      "Run bold must be a boolean.",
      "Run color must be a #RRGGBB hex string.",
      "Paragraph must be an object with a runs array.",
      "Paragraph bullet must be a boolean.",
    ]);
  });

  it("limits paragraphs and characters per text box", () => {
    const tooManyParagraphs = validateBox(
      Array.from({ length: studioMaxSlideTextParagraphs + 1 }, () => ({ runs: [] })),
    );
    expect(issuesOf(tooManyParagraphs)[0]!.code).toBe("limit_exceeded");
    const tooManyRuns = validateBox([
      { runs: Array.from({ length: studioMaxSlideTextRuns + 1 }, () => ({ text: "" })) },
    ]);
    expect(issuesOf(tooManyRuns)[0]).toMatchObject({
      code: "limit_exceeded",
      message: `Text element exceeds maximum of ${studioMaxSlideTextRuns} runs.`,
    });
    const tooLong = validateBox([
      { runs: [{ text: "a".repeat(studioMaxSlideTextLength) }] },
      { runs: [{ text: "b" }] },
    ]);
    expect(issuesOf(tooLong)[0]).toMatchObject({
      code: "limit_exceeded",
      message: `Text element exceeds ${studioMaxSlideTextLength} characters.`,
    });
    expect(validateBox([{ runs: [{ text: "a".repeat(studioMaxSlideTextLength) }] }]).ok).toBe(true);
  });

  it("validates a heavily formatted 100-slide deck quickly", () => {
    const formatted = makeHeavilyFormattedDeck();
    const started = performance.now();
    const result = validateStudioSlidesDeck(formatted);
    const elapsedMs = performance.now() - started;
    expect(result.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe("deck format 2 rich text layout and rendering", () => {
  const richBox = textBox({
    id: "rich",
    paragraphs: [
      {
        runs: [
          { text: "Lead", italic: true, underline: true, color: "#c2603f" },
          { text: " text" },
        ],
      },
      { bullet: true, runs: [{ text: "Bullet", bold: true }, { text: " A" }] },
      { runs: [{ text: "Bridge" }, { text: " line", bold: true }] },
      { bullet: true, runs: [{ text: "Bullet " }, { text: "B", italic: true }] },
    ],
  });

  it("lays out alternating bullets and keeps each run's format on its line", () => {
    const layout = layoutStudioSlideText(richBox);
    expect(layout.lines.map((line) => line.inBullet)).toEqual([false, true, false, true]);
    expect(layout.lines.map((line) => line.bulletAt !== null)).toEqual([false, true, false, true]);
    expect(layout.lines[0]!.segments).toEqual([
      { text: "Lead", bold: false, italic: true, underline: true, color: "#c2603f" },
      { text: " text", bold: false, italic: false, underline: false, color: undefined },
    ]);
    expect(layout.lines[3]!.segments.map((segment) => [segment.text, segment.italic])).toEqual([
      ["Bullet ", false],
      ["B", true],
    ]);
    // A gap separates a bullet from the paragraphs on either side of it.
    const gap = Math.round(20 * 0.3);
    const step = 20 * 1.35;
    const ys = layout.lines.map((line) => line.y);
    expect(ys[1]! - ys[0]!).toBeCloseTo(step + gap);
    expect(ys[2]! - ys[1]!).toBeCloseTo(step + gap);
    expect(ys[3]! - ys[2]!).toBeCloseTo(step + gap);
  });

  it("keeps a run's format when a word wraps onto the next line", () => {
    const narrow = textBox({
      width: 120,
      paragraphs: [{ runs: [{ text: "plain " }, { text: "boldwordthatwraps", bold: true }] }],
    });
    const lines = layoutStudioSlideText(narrow).lines;
    expect(lines.length).toBeGreaterThan(1);
    const boldText = lines
      .flatMap((line) => line.segments)
      .filter((segment) => segment.bold)
      .map((segment) => segment.text)
      .join("");
    expect(boldText).toBe("boldwordthatwraps");
  });

  it("draws runs as tspans in the SVG and print renderer", () => {
    const svg = renderAll(deckOf([{ id: "s1", elements: [richBox] }]))[0]!;
    expect(svg).toContain(
      `<tspan font-style="italic" text-decoration="underline" fill="#c2603f">Lead</tspan> text`,
    );
    expect(svg).toContain(`<tspan font-weight="700">Bullet</tspan> A`);
    expect(svg).toContain(`Bridge<tspan font-weight="700"> line</tspan>`);
    expect(svg).toContain(`Bullet <tspan font-style="italic">B</tspan>`);
    expect(svg.match(/&#x25CF;/g)).toHaveLength(2);
    expect(svg).not.toContain("<foreignObject");
  });

  it("prints rich text at its own place in the layer order, under a shape above it", () => {
    const cover = {
      id: "cover",
      kind: "shape" as const,
      shape: "rect" as const,
      x: 80,
      y: 80,
      width: 400,
      height: 200,
      fill: "#111111",
    };
    const html = renderStudioSlidesPrintHtml({
      title: "Layers",
      deck: deckOf([{ id: "s1", elements: [richBox, cover] }]),
      charts: [],
      resolvedAssets: {},
    });
    const textAt = html.indexOf(`data-element-id="rich"`);
    const shapeAt = html.indexOf(`data-element-id="cover"`);
    expect(textAt).toBeGreaterThan(0);
    expect(shapeAt).toBeGreaterThan(textAt);
    // Every tspan belongs to the text box group, which closes before the shape starts.
    expect(html.lastIndexOf("<tspan")).toBeLessThan(shapeAt);

    const raised = renderStudioSlidesPrintHtml({
      title: "Layers",
      deck: deckOf([{ id: "s1", elements: [{ ...richBox, zIndex: 5 }, cover] }]),
      charts: [],
      resolvedAssets: {},
    });
    expect(raised.indexOf(`data-element-id="rich"`)).toBeGreaterThan(
      raised.indexOf(`data-element-id="cover"`),
    );
  });

  it("measures overflow from the rich layout", () => {
    const tight = textBox({
      height: 40,
      paragraphs: richBox.paragraphs,
    });
    const issues = checkStudioSlideOverflow({ id: "s1", elements: [tight] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: "text_overflow", elementId: "box" });
    expect(issues[0]!.estimatedHeight).toBeCloseTo(layoutStudioSlideText(tight).contentHeight, 1);
  });
});

/** 100 slides, each with 10 text boxes of 8 paragraphs of 4 formatted runs. */
const makeHeavilyFormattedDeck = (): StudioSlidesDeck =>
  deckOf(
    Array.from({ length: 100 }, (_slide, s) => ({
      id: `slide-${s}`,
      title: `Slide ${s}`,
      notes: "Speaker notes for this slide.",
      elements: Array.from({ length: 10 }, (_element, e) =>
        textBox({
          id: `s${s}-t${e}`,
          y: e * 70,
          height: 60,
          paragraphs: Array.from({ length: 8 }, (_paragraph, p) => ({
            ...(p % 2 === 1 ? { bullet: true as const } : {}),
            runs: [
              { text: "Bold ", bold: true as const },
              { text: "italic ", italic: true as const },
              { text: "underlined ", underline: true as const },
              { text: `coloured ${p}`, color: "#c2603f" },
            ],
          })),
        }),
      ),
    })),
  );
