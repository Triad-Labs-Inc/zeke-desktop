import { describe, expect, it } from "vitest";
import type { StudioChartSpec } from "../src/studioCharts.ts";
import {
  studioDocumentSchemaVersion,
  type StudioDocumentEnvelope,
} from "../src/studioDocumentContracts.ts";
import {
  canonicalSlideJson,
  checkStudioDeckOverflow,
  checkStudioSlideOverflow,
  collectEnvelopeAndDeckCharts,
  collectReferencedSlideAssetIds,
  createDefaultStudioSlidesDeck,
  defaultStudioSlideTheme,
  extractSlidesDeckFromEnvelope,
  formatStudioCompanionPdfMarker,
  hashStudioSlide,
  parseStudioCompanionPdfMarker,
  renderStudioSlidesPrintHtml,
  renderStudioSlideSvg,
  replaceSlideInDeck,
  resolveStudioTableColumnWidths,
  type StudioCompanionPdfProvenance,
  studioMaxElementsPerSlide,
  studioMaxSlides,
  studioMaxTableCols,
  studioMaxTableRows,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  validateStudioSlidesDeck,
  verifyCompanionPdfProvenance,
  wrapStudioSlideText,
} from "../src/studioSlides.ts";

const sampleRevenueChart: StudioChartSpec = {
  id: "chart-q4-rev",
  kind: "column",
  title: "Quarterly Revenue",
  categories: ["Q1", "Q2", "Q3", "Q4"],
  series: [
    { id: "actual", name: "Actual", values: [120, 185, 210, 260] },
    { id: "plan", name: "Plan", values: [110, 170, 195, 245] },
  ],
  valueAxis: { format: "currency", unit: "$" },
  legendPosition: "bottom",
  showDataLabels: true,
};

const makeFiveSlideFixture = (): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-1",
      title: "Executive Overview",
      background: { color: "#ffffff" },
      notes: "Welcome everyone. Walk through the quarterly highlights cleanly.",
      elements: [
        {
          id: "s1-title",
          kind: "text",
          x: 64,
          y: 56,
          width: 1152,
          height: 96,
          text: "Q4 Operating Review",
          fontSize: 44,
          fontWeight: "bold",
          align: "left",
          color: "#37352f",
          fontFamily: "sans",
        },
        {
          id: "s1-bullets",
          kind: "text",
          x: 64,
          y: 184,
          width: 1152,
          height: 420,
          text: "Key quarterly takeaways:",
          bullets: [
            "Net revenue grew 40% year-over-year across enterprise workspaces.",
            "Local desktop caching cut median message open latency under 12 milliseconds.",
            "Two-way Zeke Sync adoption doubled with zero cross-workspace leaks.",
          ],
          fontSize: 22,
          lineHeight: 1.4,
          padding: 16,
          backgroundColor: "#f7f6f3",
          borderColor: "#e9e9e7",
          borderRadius: 12,
        },
      ],
    },
    {
      id: "slide-2",
      title: "Product Visual",
      notes: "Highlight the architecture diagram and workspace badge.",
      elements: [
        {
          id: "s2-badge",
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
          id: "s2-divider",
          kind: "shape",
          shape: "line",
          x: 64,
          y: 112,
          width: 1152,
          height: 0,
          stroke: "#e9e9e7",
          strokeWidth: 2,
        },
        {
          id: "s2-image",
          kind: "image",
          x: 64,
          y: 140,
          width: 720,
          height: 480,
          assetId: "asset-logo",
          fit: "contain",
          borderRadius: 10,
          alt: "Workspace architecture diagram",
        },
      ],
    },
    {
      id: "slide-3",
      title: "Regional Metrics",
      notes: "Slide 3 covers regional breakdown.",
      elements: [
        {
          id: "s3-heading",
          kind: "text",
          x: 64,
          y: 48,
          width: 1152,
          height: 72,
          text: "Regional Breakdown",
          fontSize: 34,
          fontWeight: "semibold",
        },
        {
          id: "s3-table",
          kind: "table",
          x: 64,
          y: 148,
          width: 1152,
          height: 420,
          headerRow: true,
          columnWidths: [2, 1, 1, 1],
          fontSize: 16,
          rows: [
            ["Region", "Q3", "Q4", "Growth"],
            ["North America", "$110M", "$142M", "+29%"],
            ["Europe", "$64M", "$78M", "+22%"],
            ["Asia-Pacific", "$36M", "$40M", "+11%"],
          ],
        },
      ],
    },
    {
      id: "slide-4",
      title: "Revenue Trend",
      notes: "Point out Q4 beating plan by $15M.",
      elements: [
        {
          id: "s4-chart",
          kind: "chart",
          x: 80,
          y: 72,
          width: 1120,
          height: 560,
          chartId: "chart-q4-rev",
        },
      ],
    },
    {
      id: "slide-5",
      title: "Next Steps",
      notes: "Wrap up with Q1 milestones.",
      elements: [
        {
          id: "s5-card",
          kind: "shape",
          shape: "roundRect",
          x: 64,
          y: 96,
          width: 1152,
          height: 500,
          fill: "#f7f6f3",
          stroke: "#e9e9e7",
          strokeWidth: 2,
          borderRadius: 16,
        },
        {
          id: "s5-text",
          kind: "text",
          x: 112,
          y: 144,
          width: 1056,
          height: 400,
          text: "Q1 Roadmap Priorities",
          bullets: ["Ship native PDF and PPTX export", "Expand offline sync tests"],
          fontSize: 28,
          fontWeight: "medium",
          fontFamily: "serif",
        },
      ],
    },
  ],
});

describe("studioSlides IR, validation, hashing, and overflow detection", () => {
  it("validates the 5-slide fixture with all 5 element kinds and preserves untouched slide hashes on single-slide edit", () => {
    const deck = makeFiveSlideFixture();
    const validated = validateStudioSlidesDeck(deck, {
      assetIds: new Set(["asset-logo"]),
      chartIds: new Set(["chart-q4-rev"]),
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.value.slides).toHaveLength(5);
    expect(checkStudioDeckOverflow(validated.value)).toEqual([]);

    const beforeHashes = validated.value.slides.map(hashStudioSlide);
    const beforeIds = validated.value.slides.map((s) => s.id);
    expect(canonicalSlideJson(validated.value.slides[0]!)).toContain('"id":"slide-1"');

    const editedDeck = replaceSlideInDeck(validated.value, "slide-3", (slide) => ({
      ...slide,
      title: "Regional Metrics (Revised)",
      notes: "Updated Q4 Asia-Pacific figure.",
    }));

    const afterHashes = editedDeck.slides.map(hashStudioSlide);
    const afterIds = editedDeck.slides.map((s) => s.id);

    expect(afterIds).toEqual(beforeIds);
    // Slides 1, 2, 4, and 5 must have byte-identical hashes and exact references.
    expect(afterHashes[0]).toBe(beforeHashes[0]);
    expect(afterHashes[1]).toBe(beforeHashes[1]);
    expect(afterHashes[3]).toBe(beforeHashes[3]);
    expect(afterHashes[4]).toBe(beforeHashes[4]);
    expect(editedDeck.slides[0]).toBe(validated.value.slides[0]);
    expect(editedDeck.slides[1]).toBe(validated.value.slides[1]);
    expect(editedDeck.slides[3]).toBe(validated.value.slides[3]);
    expect(editedDeck.slides[4]).toBe(validated.value.slides[4]);
    // Only slide 3 changed.
    expect(afterHashes[2]).not.toBe(beforeHashes[2]);
  });

  it("wraps text deterministically and detects text, table, shape label, and canvas bounds overflow", () => {
    const wrapped = wrapStudioSlideText(
      "Agentic Studio renders vector slides crisply without external fonts.",
      220,
      20,
      "sans",
    );
    expect(wrapped.length).toBeGreaterThan(2);
    expect(wrapped.join(" ")).toBe(
      "Agentic Studio renders vector slides crisply without external fonts.",
    );

    const deck = makeFiveSlideFixture();
    // Clean fixture has 0 overflow issues.
    expect(checkStudioDeckOverflow(deck)).toHaveLength(0);

    const overflowSlide = {
      id: "slide-overflow",
      title: "Overflow Test",
      elements: [
        {
          id: "el-long-text",
          kind: "text" as const,
          x: 40,
          y: 40,
          width: 240,
          height: 60,
          fontSize: 22,
          text: "This paragraph is intentionally far too long to fit inside a tiny sixty pixel tall text box on a slide canvas.",
        },
        {
          id: "el-tall-table",
          kind: "table" as const,
          x: 40,
          y: 140,
          width: 400,
          height: 80,
          fontSize: 16,
          rows: [
            ["Metric", "Value"],
            ["Row 1", "100"],
            ["Row 2", "200"],
            ["Row 3", "300"],
            ["Row 4", "400"],
          ],
        },
        {
          id: "el-shape-overflow",
          kind: "shape" as const,
          shape: "pill" as const,
          x: 500,
          y: 140,
          width: 120,
          height: 36,
          label: {
            text: "A very long badge label that wraps across several lines and exceeds height",
            fontSize: 16,
          },
        },
        {
          id: "el-out-of-bounds",
          kind: "shape" as const,
          shape: "rect" as const,
          x: 1120,
          y: 660,
          width: 260,
          height: 120,
          fill: "#5b6b8c",
        },
      ],
    };

    const issues = checkStudioSlideOverflow(overflowSlide);
    expect(
      issues.find((i) => i.elementId === "el-long-text" && i.kind === "text_overflow"),
    ).toMatchObject({
      slideId: "slide-overflow",
      elementId: "el-long-text",
      kind: "text_overflow",
    });
    expect(
      issues.find((i) => i.elementId === "el-tall-table" && i.kind === "table_overflow"),
    ).toMatchObject({
      slideId: "slide-overflow",
      elementId: "el-tall-table",
      kind: "table_overflow",
    });
    expect(
      issues.find((i) => i.elementId === "el-shape-overflow" && i.kind === "shape_label_overflow"),
    ).toMatchObject({
      slideId: "slide-overflow",
      elementId: "el-shape-overflow",
      kind: "shape_label_overflow",
    });
    const boundsIssue = issues.find(
      (i) => i.elementId === "el-out-of-bounds" && i.kind === "bounds_overflow",
    );
    expect(boundsIssue).toBeDefined();
    expect(boundsIssue!.overflowPx).toBe(100);
  });

  it("rejects duplicate IDs, invalid colors, XML control chars, missing asset/chart refs, bad geometry, and limit breaches", () => {
    const base = makeFiveSlideFixture();

    // Duplicate slide ID
    const dupSlide = validateStudioSlidesDeck({
      ...base,
      slides: [base.slides[0]!, { ...base.slides[1]!, id: "slide-1" }],
    });
    expect(dupSlide.ok).toBe(false);

    // Duplicate element ID across slides
    const dupEl = validateStudioSlidesDeck({
      ...base,
      slides: [
        base.slides[0]!,
        {
          ...base.slides[1]!,
          elements: [{ ...base.slides[1]!.elements[0]!, id: "s1-title" }],
        },
      ],
    });
    expect(dupEl.ok).toBe(false);

    // Invalid hex color
    const badColor = validateStudioSlidesDeck({
      ...base,
      theme: { ...base.theme, accent: "rgb(1,2,3)" },
    });
    expect(badColor.ok).toBe(false);

    // XML control character in text and notes
    const badXml = validateStudioSlidesDeck({
      ...base,
      slides: [{ ...base.slides[0]!, notes: "Bad\u0007bell" }],
    });
    expect(badXml.ok).toBe(false);

    // Undeclared assetId -> unauthorized_asset
    const missingAsset = validateStudioSlidesDeck(base, {
      assetIds: new Set(),
      chartIds: new Set(["chart-q4-rev"]),
    });
    expect(missingAsset.ok).toBe(false);
    expect(
      !missingAsset.ok && missingAsset.issues.some((i) => i.code === "unauthorized_asset"),
    ).toBe(true);

    // Host path / URL in image assetId -> unauthorized_asset
    const urlAsset = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "s-url",
          elements: [
            {
              id: "img-url",
              kind: "image",
              x: 0,
              y: 0,
              width: 200,
              height: 200,
              assetId: "https://evil.example/x.png",
            },
          ],
        },
      ],
    });
    expect(urlAsset.ok).toBe(false);
    expect(!urlAsset.ok && urlAsset.issues.some((i) => i.code === "unauthorized_asset")).toBe(true);

    // Missing chartId reference
    const missingChart = validateStudioSlidesDeck(base, {
      assetIds: new Set(["asset-logo"]),
      chartIds: new Set(),
    });
    expect(missingChart.ok).toBe(false);

    // Invalid coordinates (NaN / negative width)
    const badCoords = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "s-coords",
          elements: [
            { id: "e-nan", kind: "text", x: Number.NaN, y: 0, width: -10, height: 100, text: "hi" },
          ],
        },
      ],
    });
    expect(badCoords.ok).toBe(false);

    // >100 slides -> limit_exceeded
    const tooManySlides = validateStudioSlidesDeck({
      ...base,
      slides: Array.from({ length: studioMaxSlides + 1 }, (_, i) => ({
        id: `slide-${i}`,
        elements: [],
      })),
    });
    expect(tooManySlides.ok).toBe(false);
    expect(!tooManySlides.ok && tooManySlides.issues.some((i) => i.code === "limit_exceeded")).toBe(
      true,
    );

    // >80 elements on one slide -> limit_exceeded
    const tooManyEls = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "slide-dense",
          elements: Array.from({ length: studioMaxElementsPerSlide + 1 }, (_, i) => ({
            id: `el-${i}`,
            kind: "shape" as const,
            shape: "rect" as const,
            x: 10,
            y: 10,
            width: 20,
            height: 20,
          })),
        },
      ],
    });
    expect(tooManyEls.ok).toBe(false);
    expect(!tooManyEls.ok && tooManyEls.issues.some((i) => i.code === "limit_exceeded")).toBe(true);

    // >40 table rows / >16 table cols -> limit_exceeded
    const tooManyRows = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "slide-big-table",
          elements: [
            {
              id: "t-big",
              kind: "table",
              x: 20,
              y: 20,
              width: 600,
              height: 400,
              rows: Array.from({ length: studioMaxTableRows + 1 }, () => ["a"]),
            },
          ],
        },
      ],
    });
    expect(tooManyRows.ok).toBe(false);
    expect(!tooManyRows.ok && tooManyRows.issues.some((i) => i.code === "limit_exceeded")).toBe(
      true,
    );

    const tooManyCols = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "slide-wide-table",
          elements: [
            {
              id: "t-wide",
              kind: "table",
              x: 20,
              y: 20,
              width: 600,
              height: 400,
              rows: [Array.from({ length: studioMaxTableCols + 1 }, (_, i) => `c${i}`)],
            },
          ],
        },
      ],
    });
    expect(tooManyCols.ok).toBe(false);
    expect(!tooManyCols.ok && tooManyCols.issues.some((i) => i.code === "limit_exceeded")).toBe(
      true,
    );
  });

  it("synthesizes a valid default deck and extracts validated decks from StudioDocumentEnvelope", () => {
    const defaultDeck = createDefaultStudioSlidesDeck("Board Update");
    const checked = validateStudioSlidesDeck(defaultDeck);
    expect(checked.ok).toBe(true);

    const envelope: StudioDocumentEnvelope = {
      schemaVersion: studioDocumentSchemaVersion,
      kind: "slides",
      docId: "deck-env-1",
      title: "Q4 Review",
      elements: [],
      assets: [{ assetId: "asset-logo", libraryFileId: "lib-file-1", mimeType: "image/png" }],
      charts: [sampleRevenueChart],
      metadata: {},
      body: { deck: makeFiveSlideFixture() },
    };

    const extracted = extractSlidesDeckFromEnvelope(envelope);
    expect(extracted).not.toBeNull();
    expect(extracted!.slides).toHaveLength(5);
  });

  it("rejects prototype-polluting identifiers and oversized columnWidths with invalid rows", () => {
    const base = makeFiveSlideFixture();
    for (const badId of ["__proto__", "constructor", "prototype"]) {
      const badSlide = validateStudioSlidesDeck({
        ...base,
        slides: [{ id: badId, elements: [] }],
      });
      expect(badSlide.ok).toBe(false);

      const badAsset = validateStudioSlidesDeck(
        {
          ...base,
          slides: [
            {
              id: "slide-img",
              elements: [
                {
                  id: "el-img",
                  kind: "image",
                  x: 10,
                  y: 10,
                  width: 200,
                  height: 200,
                  assetId: badId,
                },
              ],
            },
          ],
        },
        { assetIds: new Set([badId]) },
      );
      expect(badAsset.ok).toBe(false);
    }

    const hugeColWidths = validateStudioSlidesDeck({
      ...base,
      slides: [
        {
          id: "slide-bad-table",
          elements: [
            {
              id: "el-table",
              kind: "table",
              x: 20,
              y: 20,
              width: 600,
              height: 300,
              rows: [],
              columnWidths: Array.from({ length: studioMaxTableCols + 5 }, () => 1),
            },
          ],
        },
      ],
    });
    expect(hugeColWidths.ok).toBe(false);
    expect(!hugeColWidths.ok && hugeColWidths.issues.some((i) => i.code === "limit_exceeded")).toBe(
      true,
    );
  });

  it("guards resolveStudioTableColumnWidths against non-finite/negative weights and collects envelope + inline charts", () => {
    const badWidths = resolveStudioTableColumnWidths({
      id: "t-1",
      kind: "table",
      x: 0,
      y: 0,
      width: 600,
      height: 200,
      rows: [["A", "B"]],
      columnWidths: [-10, 50],
    });
    expect(badWidths).toEqual([300, 300]);

    const overflowSumWidths = resolveStudioTableColumnWidths({
      id: "t-2",
      kind: "table",
      x: 0,
      y: 0,
      width: 600,
      height: 200,
      rows: [["A", "B"]],
      columnWidths: [1e308, 1e308],
    });
    expect(overflowSumWidths).toEqual([300, 300]);

    const inlineChart: StudioChartSpec = {
      ...sampleRevenueChart,
      id: "chart-inline-1",
      title: "Inline Slide Chart",
    };
    const elementChart: StudioChartSpec = {
      ...sampleRevenueChart,
      id: "chart-element-1",
      title: "Envelope Element Chart",
    };
    const deck = makeFiveSlideFixture();
    const deckWithInline: StudioSlidesDeck = {
      ...deck,
      slides: [
        ...deck.slides,
        {
          id: "slide-inline-chart",
          elements: [
            {
              id: "el-inline-chart",
              kind: "chart",
              x: 40,
              y: 40,
              width: 600,
              height: 320,
              chart: inlineChart,
            },
          ],
        },
      ],
    };
    const envelope: StudioDocumentEnvelope = {
      schemaVersion: studioDocumentSchemaVersion,
      kind: "slides",
      docId: "deck-charts-collect",
      title: "Charts Test",
      elements: [{ id: "env-el-chart", kind: "chart", chart: elementChart }],
      assets: [{ assetId: "asset-logo", libraryFileId: "lib-file-1", mimeType: "image/png" }],
      charts: [sampleRevenueChart],
      metadata: {},
      body: { deck: deckWithInline },
    };
    const allCharts = collectEnvelopeAndDeckCharts(envelope, deckWithInline);
    expect(allCharts.map((c) => c.id)).toEqual([
      sampleRevenueChart.id,
      elementChart.id,
      inlineChart.id,
    ]);
    const refs = collectReferencedSlideAssetIds(deckWithInline);
    expect(refs.has("asset-logo")).toBe(true);
  });

  it("detects bounds_overflow for rotated elements whose rotated corners extend outside the slide canvas", () => {
    const unrotatedIssues = checkStudioSlideOverflow({
      id: "slide-rot-0",
      elements: [
        {
          id: "rect-0",
          kind: "shape",
          shape: "rect",
          x: 0,
          y: 0,
          width: 200,
          height: 100,
        },
      ],
    });
    expect(unrotatedIssues).toHaveLength(0);

    const rotatedIssues = checkStudioSlideOverflow({
      id: "slide-rot-45",
      elements: [
        {
          id: "rect-45",
          kind: "shape",
          shape: "rect",
          x: 0,
          y: 0,
          width: 200,
          height: 100,
          rotation: 45,
        },
      ],
    });
    const boundsIssue = rotatedIssues.find(
      (i) => i.elementId === "rect-45" && i.kind === "bounds_overflow",
    );
    expect(boundsIssue).toBeDefined();
    expect(boundsIssue!.severity).toBe("error");
    expect(boundsIssue!.overflowPx).toBeGreaterThan(55);

    // Rotated circle touching (0, 0) has exact half-extent = radius -> zero false overflow.
    const rotatedCircleIssues = checkStudioSlideOverflow({
      id: "slide-circle-45",
      elements: [
        {
          id: "circle-45",
          kind: "shape",
          shape: "ellipse",
          x: 0,
          y: 0,
          width: 120,
          height: 120,
          rotation: 45,
        },
      ],
    });
    expect(rotatedCircleIssues).toHaveLength(0);

    // Rotated eccentric ellipse extending past top edge DOES trigger bounds_overflow.
    const rotatedEllipseIssues = checkStudioSlideOverflow({
      id: "slide-ellipse-90",
      elements: [
        {
          id: "ellipse-90",
          kind: "shape",
          shape: "ellipse",
          x: 100,
          y: 0,
          width: 240,
          height: 80,
          rotation: 90,
        },
      ],
    });
    expect(
      rotatedEllipseIssues.some(
        (i) => i.elementId === "ellipse-90" && i.kind === "bounds_overflow",
      ),
    ).toBe(true);
  });

  it("renders single-layout slide SVGs and CSP-locked print HTML with strict XML escaping and raster-only assets", () => {
    const deck = makeFiveSlideFixture();
    const safePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const provenance: StudioCompanionPdfProvenance = {
      schemaVersion: 1,
      sourceFileId: "file-deck-1",
      sourceVersionId: "ver-2",
      sourceVersionNumber: 2,
      sourceSha256: "a".repeat(64),
    };

    const html = renderStudioSlidesPrintHtml({
      title: 'Q4 <Review> & "Board"',
      deck,
      charts: [sampleRevenueChart],
      resolvedAssets: {
        "asset-logo": { dataUrl: safePng, mimeType: "image/png" },
      },
      provenance,
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain(
      "default-src 'none'; img-src data: zeke-slides-print:; style-src 'unsafe-inline';",
    );
    expect(html).toContain("@page { size: 13.333333in 7.5in; margin: 0; }");
    expect(html).toContain("Q4 &lt;Review&gt; &amp; &quot;Board&quot;");
    expect(html).toContain(formatStudioCompanionPdfMarker(provenance));
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<foreignObject");
    expect(html).toContain(safePng);
    expect(html).toContain(`data-chart-id="${sampleRevenueChart.id}"`);
    expect(html).toContain("North America");

    // Unsafe data:image/svg+xml asset URLs are rejected and render fallback placeholder.
    const unsafeSvg = renderStudioSlideSvg({
      slide: deck.slides[1]!,
      theme: deck.theme,
      charts: [sampleRevenueChart],
      resolvedAssets: {
        "asset-logo": {
          dataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
          mimeType: "image/svg+xml",
        },
      },
      slideIndex: 1,
    });
    expect(unsafeSvg).not.toContain("data:image/svg+xml");
    expect(unsafeSvg).toContain("Image unavailable");
  });

  it("round-trips and strictly verifies companion PDF version provenance", () => {
    const expected: StudioCompanionPdfProvenance = {
      schemaVersion: 1,
      sourceFileId: "file-123",
      sourceVersionId: "ver-004",
      sourceVersionNumber: 4,
      sourceSha256: "0123456789abcdef".repeat(4),
      pdfSha256: "fedcba9876543210".repeat(4),
    };

    const marker = formatStudioCompanionPdfMarker(expected);
    const parsed = parseStudioCompanionPdfMarker(marker);
    expect(parsed).toEqual({
      schemaVersion: 1,
      sourceFileId: expected.sourceFileId,
      sourceVersionId: expected.sourceVersionId,
      sourceVersionNumber: expected.sourceVersionNumber,
      sourceSha256: expected.sourceSha256,
    });

    expect(verifyCompanionPdfProvenance(expected, expected)).toEqual({ ok: true });
    expect(verifyCompanionPdfProvenance(null, expected)).toEqual({
      ok: false,
      reason: "missing_provenance",
    });
    expect(
      verifyCompanionPdfProvenance({ ...expected, sourceFileId: "other-file" }, expected),
    ).toEqual({ ok: false, reason: "file_id_mismatch" });
    expect(
      verifyCompanionPdfProvenance({ ...expected, sourceVersionId: "ver-003" }, expected),
    ).toEqual({ ok: false, reason: "version_id_mismatch" });
    expect(verifyCompanionPdfProvenance({ ...expected, sourceVersionNumber: 3 }, expected)).toEqual(
      { ok: false, reason: "version_number_mismatch" },
    );
    expect(
      verifyCompanionPdfProvenance({ ...expected, sourceSha256: "f".repeat(64) }, expected),
    ).toEqual({ ok: false, reason: "source_sha256_mismatch" });
    expect(
      verifyCompanionPdfProvenance({ ...expected, pdfSha256: "0".repeat(64) }, expected),
    ).toEqual({ ok: false, reason: "pdf_sha256_mismatch" });
  });
});
