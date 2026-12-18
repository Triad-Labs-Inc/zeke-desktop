import { docKindFormatVersions } from "@zeke/shared/docRules";
import type { StudioSlide, StudioSlideElement, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { keepWholeCharacters, oneLineStudioSlideText } from "@zeke/shared/studioSlidesPlainText";
import type { ExtractedDocBlock } from "./docReading.ts";
import { deckRootNames } from "./deckYjsLayout.ts";
import { inspectFormatMarkedYjsUpdate, type YjsUpdateFormat } from "./yjsUpdateFormat.ts";

/**
 * The most characters of a deck's readable copy kept for search, over all
 * its slides together: a deck can hold far more text than anyone searches
 * for, and every character is a `doc_blocks` row to rewrite.
 */
export const deckSearchTextMaxLength = 100_000;

/** One line, its tabs and line breaks as spaces, so a table's cells stay one row each. */
const oneLine = (text: string) => oneLineStudioSlideText(text).trim();

/** The text a person reads in `element`, one line per paragraph or table row. */
const elementText = (element: StudioSlideElement): ReadonlyArray<string> => {
  switch (element.kind) {
    case "text":
      return element.paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text).join(""));
    case "shape":
      return element.label === undefined ? [] : [element.label.text];
    case "image":
      return element.alt === undefined ? [] : [element.alt];
    case "table":
      return element.rows.map((row) => row.map(oneLine).join("\t"));
    case "chart": {
      const chart = element.chart;
      if (chart === undefined) return [];
      return [
        chart.title ?? "",
        chart.subtitle ?? "",
        chart.series.map((series) => oneLine(series.name)).join("\t"),
        chart.categories.map(oneLine).join("\t"),
      ];
    }
    default: {
      const unexpected: never = element;
      throw new Error(`Unhandled slide element: ${String(unexpected)}`);
    }
  }
};

/** A slide's text: its title, its objects' text bottom layer first, then its notes. */
const slideText = (slide: StudioSlide): string =>
  [slide.title ?? "", ...slide.elements.flatMap(elementText), slide.notes ?? ""]
    .filter((line) => line.trim().length > 0)
    .join("\n");

/**
 * The readable copy of `deck` for search: one `paragraph` block per slide,
 * keyed by its slide id, holding the slide's title, the text of its text
 * boxes, shape labels, tables, charts and pictures' descriptions, and its
 * speaker notes. Text past {@link deckSearchTextMaxLength} characters is
 * cut, so a slide that starts past it has an empty block.
 */
export const extractDeckBlocks = (deck: StudioSlidesDeck): ReadonlyArray<ExtractedDocBlock> => {
  let budget = deckSearchTextMaxLength;
  return deck.slides.map((slide, position) => {
    const text = keepWholeCharacters(slideText(slide), Math.max(0, budget));
    budget -= text.length;
    return { blockId: slide.id, kind: "paragraph", position, text };
  });
};

/**
 * Inspects a raw Yjs update of a deck ({@link inspectFormatMarkedYjsUpdate}):
 * a deck format newer than the first sets the `deck` map's
 * `formatVersion.<n>` (`deckFormatVersionKey`).
 */
export const inspectDeckUpdateFormat = (update: Uint8Array): YjsUpdateFormat | null =>
  inspectFormatMarkedYjsUpdate(update, deckRootNames.meta, docKindFormatVersions.slides);
