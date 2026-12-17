import { validateStudioSlide } from "./studioSlides.ts";
import type { StudioSlide, StudioSlideElement } from "./studioSlidesTypes.ts";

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
  if (!Array.isArray(parsed.elements)) {
    return null;
  }
  const checked = validateStudioSlide({ id: "clipboard", elements: parsed.elements });
  return checked.ok ? checked.slide.elements : null;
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
  // Inline charts get new ids; objects that point at one of them follow it.
  const fresh = copied.map((el) => ({ el, id: context.newId() }));
  const newChartIds = new Map(
    fresh.flatMap(({ el, id }) =>
      el.kind === "chart" && el.chart !== undefined ? [[el.chart.id, `${id}-chart`] as const] : [],
    ),
  );
  const withNewIds = fresh.map(({ el, id }): StudioSlideElement => {
    if (el.kind !== "chart") {
      return { ...el, id };
    }
    if (el.chart !== undefined) {
      const chartId = `${id}-chart`;
      return {
        ...el,
        id,
        chart: { ...el.chart, id: chartId },
        ...(el.chartId !== undefined ? { chartId } : {}),
      };
    }
    const followed = el.chartId !== undefined ? newChartIds.get(el.chartId) : undefined;
    return { ...el, id, ...(followed !== undefined ? { chartId: followed } : {}) };
  });
  const target = {
    ...context,
    chartIds: new Set([...context.chartIds, ...newChartIds.values()]),
  };
  const usable = withNewIds.filter((el) => !needsWhatDeckLacks(el, target));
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
  return {
    elements: regroup(usable, context.newId).map((el) => ({
      ...el,
      x: el.x + offset,
      y: el.y + offset,
    })),
    skipped: copied.length - usable.length,
  };
};

/**
 * Gives each pasted group a new id, so it never joins a group already on the
 * slide. A group left with one object, after others were left out, is no group.
 */
const regroup = (
  elements: ReadonlyArray<StudioSlideElement>,
  newId: () => string,
): ReadonlyArray<StudioSlideElement> => {
  const counts = new Map<string, number>();
  for (const el of elements) {
    if (el.groupId !== undefined) {
      counts.set(el.groupId, (counts.get(el.groupId) ?? 0) + 1);
    }
  }
  const renamed = new Map(
    [...counts].flatMap(([id, count]) => (count >= 2 ? [[id, newId()] as const] : [])),
  );
  return elements.map((el) => {
    if (el.groupId === undefined) {
      return el;
    }
    const { groupId, ...rest } = el;
    const next = renamed.get(groupId);
    return next === undefined ? rest : { ...rest, groupId: next };
  });
};
