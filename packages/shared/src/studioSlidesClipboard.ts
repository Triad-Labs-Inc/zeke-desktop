import { validateStudioSlidesDeck } from "./studioSlides.ts";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlideElement,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Copying slide objects. The clipboard holds the objects themselves, so they
 * paste into the same deck, another slide or another deck. Pasted objects get
 * new ids; ones that need something only the source deck has, such as an
 * image's file, are left out and counted.
 */

/** The clipboard type that carries copied slide objects. */
export const studioSlidesClipboardType = "application/x-zeke-slides+json";

const clipboardVersion = 1;

interface ClipboardPayload {
  readonly zekeSlides: typeof clipboardVersion;
  readonly elements: ReadonlyArray<StudioSlideElement>;
}

export const serializeSlideClipboard = (elements: ReadonlyArray<StudioSlideElement>): string =>
  JSON.stringify({ zekeSlides: clipboardVersion, elements } satisfies ClipboardPayload);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The objects on the clipboard, or null when it holds something else or
 * anything a slide could not hold. Objects are checked as a slide's would be.
 */
export const parseSlideClipboard = (text: string): ReadonlyArray<StudioSlideElement> | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.zekeSlides !== clipboardVersion) {
    return null;
  }
  const checked = validateStudioSlidesDeck({
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: defaultStudioSlideTheme,
    slides: [{ id: "clipboard", elements: parsed.elements }],
  });
  return checked.ok ? (checked.value.slides[0]?.elements ?? null) : null;
};

/** Plain text for pasting into other apps: the words in the copied objects. */
export const slideClipboardText = (elements: ReadonlyArray<StudioSlideElement>): string =>
  elements
    .flatMap((el) => {
      if (el.kind === "text") {
        return el.paragraphs.map((p) => p.runs.map((run) => run.text).join(""));
      }
      if (el.kind === "shape" && el.label !== undefined) {
        return [el.label.text];
      }
      if (el.kind === "table") {
        return el.rows.map((row) => row.join("\t"));
      }
      return [];
    })
    .join("\n");

export interface SlidePasteContext {
  /** The slide the objects go onto. */
  readonly slide: StudioSlide;
  /** Image files this deck has, by asset id. */
  readonly assetIds: ReadonlySet<string>;
  /** Charts this deck has, by id: its own and every inline chart in it. */
  readonly chartIds: ReadonlySet<string>;
  /** Makes a new, unused object id. */
  readonly newId: () => string;
}

export interface SlidePastePlan {
  readonly elements: ReadonlyArray<StudioSlideElement>;
  /** Objects left out because this deck lacks what they need. */
  readonly skipped: number;
}

/** How far each repeated paste or duplicate moves from the last, in slide units. */
export const slidePasteStep = 16;

const needsWhatDeckLacks = (el: StudioSlideElement, context: SlidePasteContext): boolean => {
  if (el.kind === "image") {
    return !context.assetIds.has(el.assetId);
  }
  if (el.kind === "chart" && el.chart === undefined) {
    return el.chartId === undefined || !context.chartIds.has(el.chartId);
  }
  return false;
};

/**
 * Prepares copied objects for a slide: new ids, new inline chart ids, and an
 * offset so a paste never lands exactly on top of what is already there.
 */
export const planSlidePaste = (
  copied: ReadonlyArray<StudioSlideElement>,
  context: SlidePasteContext,
): SlidePastePlan => {
  const usable = copied.filter((el) => !needsWhatDeckLacks(el, context));
  const taken = new Set(context.slide.elements.map((el) => `${el.x},${el.y}`));
  let offset = 0;
  // Ten steps is far enough; after that, pasting on top is fine.
  for (let step = 0; step <= 10; step += 1) {
    offset = step * slidePasteStep;
    const shift = offset;
    if (!usable.some((el) => taken.has(`${el.x + shift},${el.y + shift}`))) {
      break;
    }
  }
  const elements = usable.map((el): StudioSlideElement => {
    const id = context.newId();
    const moved = { ...el, id, x: el.x + offset, y: el.y + offset };
    if (moved.kind !== "chart" || moved.chart === undefined) {
      return moved;
    }
    const chartId = `${id}-chart`;
    return {
      ...moved,
      chart: { ...moved.chart, id: chartId },
      ...(moved.chartId !== undefined ? { chartId } : {}),
    };
  });
  return { elements, skipped: copied.length - usable.length };
};
