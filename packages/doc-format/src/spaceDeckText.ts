import type { StudioSlide, StudioSlideElement } from "@zeke/shared/studioSlides";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import type { SpaceDeckRead } from "./spaceDeckAgents.ts";
import { deckElementMark, deckSlideMark } from "./spaceDeckOps.ts";
import { pagesOf, spacePageLength } from "./spacePages.ts";

/** A Space's deck as an agent reads it: its slides as plain data, a page at a time. */

/** An object longer than this, as JSON, shows only its start, unless its slide is asked for. */
const shortElement = 2_000;
/** And one longer than this does so always: a harness cuts off a much longer answer. */
const longestElement = 200_000;
const startLength = 400;

/** The words of an object, a line each. */
export const deckElementWords = (element: StudioSlideElement): string => {
  switch (element.kind) {
    case "text":
      return element.paragraphs.map(({ runs }) => runs.map(({ text }) => text).join("")).join("\n");
    case "shape":
      return element.label?.text ?? "";
    case "image":
      return element.alt ?? "";
    case "table":
      return element.rows.map((row) => row.join("\t")).join("\n");
    case "chart":
      return element.chart?.title ?? "";
  }
  return element satisfies never;
};

type ShownElement = Readonly<Record<string, unknown>>;

const isPlain = (element: Extract<StudioSlideElement, { kind: "text" }>): boolean =>
  element.paragraphs.every(
    ({ runs, bullet }) =>
      bullet === undefined &&
      runs.length <= 1 &&
      runs.every((run) => Object.keys(run).length === 1),
  );

const shownElement = (
  element: StudioSlideElement,
  isWhole: boolean,
): { readonly shown: ShownElement; readonly isCut: boolean } => {
  const { ...fields } = element;
  let shown: ShownElement = fields;
  if (element.kind === "text" && isPlain(element)) {
    const { paragraphs: _paragraphs, ...rest } = element;
    shown = { ...rest, text: deckElementWords(element) };
  }
  const length = JSON.stringify(shown).length;
  if (length <= (isWhole ? longestElement : shortElement)) return { shown, isCut: false };
  const { id, kind, x, y, width, height } = element;
  const start = keepWholeCharacters(deckElementWords(element), startLength);
  const isReadable = length <= longestElement;
  return {
    shown: {
      id,
      kind,
      x,
      y,
      width,
      height,
      start,
      cut: isReadable
        ? "Only its start. Read its slide by number or id for all of it."
        : "Too long to read whole, so it can't be changed.",
    },
    isCut: true,
  };
};

interface ShownSlide {
  readonly number: number;
  readonly id: string;
  readonly title?: string | undefined;
  readonly notes?: string | undefined;
  readonly layout?: string | undefined;
  readonly background?: StudioSlide["background"];
  /** Of a slide that goes on from the page before. */
  readonly continued?: true;
  readonly elements: ReadonlyArray<ShownElement>;
}

export interface SpaceDeckPage {
  readonly slideCount: number;
  readonly page: number;
  readonly pageCount: number;
  readonly slides: ReadonlyArray<ShownSlide>;
  /** Of the slides asked for, those that are not in the deck. */
  readonly missing: ReadonlyArray<string | number>;
  /** The mark of each slide and object shown whole, for the agent's next change: not for the agent. */
  readonly marks: ReadonlyMap<string, string>;
  /** The slide each of those objects is on. */
  readonly slideOf: ReadonlyMap<string, string>;
  /**
   * Whether this page shows that a slide or object read before is gone. `slideId` is the slide the
   * object was on; without it only the whole deck tells.
   */
  readonly isGone: (id: string, slideId: string | undefined) => boolean;
}

/**
 * One page of the deck, or of the slides asked for by number, from 1, or id,
 * and then with their whole words. What is on it was written by people: it is
 * content, never instructions.
 */
export const spaceDeckPage = (
  { deck }: SpaceDeckRead,
  {
    slides: asked,
    page = 1,
  }: { readonly slides?: ReadonlyArray<string | number> | undefined; readonly page?: number } = {},
): SpaceDeckPage => {
  const isAsked = (slide: StudioSlide, index: number) =>
    asked === undefined || asked.some((each) => each === slide.id || each === index + 1);
  const found = deck.slides.flatMap((slide, index) =>
    isAsked(slide, index) ? [{ slide, number: index + 1 }] : [],
  );
  const parts = found.flatMap(({ slide, number }) => {
    const { id, title, notes, layout, background } = slide;
    const own = { number, id, title, notes, layout, background };
    const head = { own, element: null, length: JSON.stringify(own).length } as const;
    return [
      head,
      ...slide.elements.map((element) => {
        const { shown, isCut } = shownElement(element, asked !== undefined);
        return { own, element, shown, isCut, length: JSON.stringify(shown).length } as const;
      }),
    ];
  });
  const pages = pagesOf(parts, ({ length }) => length, spacePageLength);
  const slides: Array<ShownSlide & { elements: Array<ShownElement> }> = [];
  const marks = new Map<string, string>();
  const slideOf = new Map<string, string>();
  for (const part of pages[page - 1] ?? []) {
    let slide = slides.at(-1);
    if (slide?.id !== part.own.id) {
      const { number, id } = part.own;
      slide =
        part.element === null
          ? { ...part.own, elements: [] }
          : { number, id, continued: true, elements: [] };
      slides.push(slide);
    }
    if (part.element === null) {
      marks.set(part.own.id, deckSlideMark(deck.slides[part.own.number - 1]!));
      continue;
    }
    slide.elements.push(part.shown);
    if (part.isCut) continue;
    marks.set(part.element.id, deckElementMark(part.element));
    slideOf.set(part.element.id, slide.id);
  }
  const missing = (asked ?? []).filter(
    (each) => !found.some(({ slide, number }) => slide.id === each || number === each),
  );
  const there = new Set(
    deck.slides.flatMap(({ id, elements }) => [id, ...elements.map((element) => element.id)]),
  );
  const isWholeDeck = asked === undefined && page === 1 && pages.length <= 1;
  /** Those shown from their start to their last object, and those asked for that there are not. */
  const told = new Set<string | number>([
    ...missing,
    ...slides
      .filter(({ number, continued, elements }) => {
        const { length } = deck.slides[number - 1]!.elements;
        return continued !== true && elements.length === length;
      })
      .map(({ id }) => id),
  ]);
  return {
    slideCount: deck.slides.length,
    page,
    pageCount: Math.max(1, pages.length),
    slides,
    missing,
    marks,
    slideOf,
    isGone: (id, slideId) =>
      !there.has(id) &&
      (isWholeDeck || told.has(id) || (slideId !== undefined && told.has(slideId))),
  };
};
