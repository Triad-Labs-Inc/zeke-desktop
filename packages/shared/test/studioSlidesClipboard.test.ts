import { describe, expect, it } from "vitest";
import {
  parseSlideClipboard,
  planSlidePaste,
  serializeSlideClipboard,
  slideClipboardText,
  slidePasteStep,
} from "../src/studioSlidesClipboard.ts";
import type { StudioSlide, StudioSlideElement } from "../src/studioSlidesTypes.ts";

const title: StudioSlideElement = {
  id: "title",
  kind: "text",
  x: 64,
  y: 90,
  width: 896,
  height: 72,
  paragraphs: [{ runs: [{ text: "Revenue grew 18%", bold: true }] }],
};
const photo: StudioSlideElement = {
  id: "photo",
  kind: "image",
  x: 700,
  y: 200,
  width: 300,
  height: 200,
  assetId: "asset-a",
};
const chart: StudioSlideElement = {
  id: "chart",
  kind: "chart",
  x: 64,
  y: 200,
  width: 500,
  height: 300,
  chart: {
    id: "chart-a",
    kind: "column",
    categories: ["Q1", "Q2"],
    series: [{ id: "s", name: "Revenue", values: [1, 2] }],
  },
  chartId: "chart-a",
};
const sharedChartRef: StudioSlideElement = {
  id: "ref",
  kind: "chart",
  x: 600,
  y: 400,
  width: 300,
  height: 200,
  chartId: "doc-chart",
};

const emptySlide: StudioSlide = { id: "s1", elements: [] };

const counter = () => {
  let next = 0;
  return () => {
    next += 1;
    return `new-${next}`;
  };
};

describe("the slide clipboard", () => {
  it("round-trips copied objects and rejects anything else", () => {
    const text = serializeSlideClipboard([title, chart]);
    expect(parseSlideClipboard(text)).toEqual([title, chart]);
    expect(parseSlideClipboard("Revenue grew 18%")).toBeNull();
    expect(parseSlideClipboard(JSON.stringify({ zekeSlides: 2, elements: [title] }))).toBeNull();
    // An object a slide could not hold is refused as a whole.
    expect(
      parseSlideClipboard(JSON.stringify({ zekeSlides: 1, elements: [{ ...title, x: "far" }] })),
    ).toBeNull();
    expect(slideClipboardText([title, photo])).toBe("Revenue grew 18%");
  });

  it("pastes into another deck with new ids, leaving out what that deck lacks", () => {
    const copied = parseSlideClipboard(
      serializeSlideClipboard([title, photo, chart, sharedChartRef]),
    );
    expect(copied).not.toBeNull();
    // Deck B has none of deck A's images or document charts.
    const plan = planSlidePaste(copied!, {
      slide: emptySlide,
      assetIds: new Set(),
      chartIds: new Set(),
      newId: counter(),
    });
    expect(plan.skipped).toBe(2);
    expect(plan.elements.map((el) => el.id)).toEqual(["new-1", "new-3"]);
    expect(plan.elements[0]).toMatchObject({ kind: "text", x: 64, y: 90 });
    // An inline chart travels with its data, under a new id.
    expect(plan.elements[1]).toMatchObject({
      kind: "chart",
      chartId: "new-3-chart",
      chart: { id: "new-3-chart" },
    });
  });

  it("keeps an object pointing at a chart copied with it, under the chart's new id", () => {
    const pointer: StudioSlideElement = { ...sharedChartRef, chartId: "chart-a" };
    const plan = planSlidePaste([chart, pointer], {
      slide: emptySlide,
      assetIds: new Set(),
      chartIds: new Set(),
      newId: counter(),
    });
    expect(plan.skipped).toBe(0);
    expect(plan.elements[1]).toMatchObject({ id: "new-2", chartId: "new-1-chart" });
    expect(plan.elements[1]).not.toHaveProperty("chart");
  });

  it("keeps images and shared charts the deck has, and steps repeated pastes", () => {
    const context = {
      slide: { id: "s1", elements: [title] },
      assetIds: new Set(["asset-a"]),
      chartIds: new Set(["doc-chart"]),
      newId: counter(),
    };
    const first = planSlidePaste([title, photo, sharedChartRef], context);
    expect(first.skipped).toBe(0);
    // The title is already there, so the paste moves off it.
    expect(first.elements[0]).toMatchObject({ x: 64 + slidePasteStep, y: 90 + slidePasteStep });
    const second = planSlidePaste([title], {
      ...context,
      slide: { id: "s1", elements: [title, ...first.elements] },
    });
    expect(second.elements[0]).toMatchObject({
      x: 64 + 2 * slidePasteStep,
      y: 90 + 2 * slidePasteStep,
    });
  });
});
