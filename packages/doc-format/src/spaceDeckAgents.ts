import type { SpaceDeckBefore, SpaceDeckRunSummary } from "@zeke/shared/spaceDeckRuns";
import {
  studioMaxElementsPerSlide,
  studioMaxSlides,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import * as Y from "yjs";
import { type AgentTitleChange, isRenamedBy, takeBackTitle } from "./agentTitle.ts";
import { writeDeckToYDoc } from "./deckYjs.ts";
import {
  chartContentProperties,
  deckElementEntries,
  deckElementKeys,
  deckElementPropertyNames,
  deckRootNames,
  deckSlideKeys,
  tableGridProperties,
} from "./deckYjsLayout.ts";
import { readDeckFromYDoc } from "./deckYjsRead.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import {
  fullProblem,
  groupedBy,
  isOverCapacity,
  movedBy,
  nextTitle,
  type SpaceCallMade,
  type SpaceDocSeen,
  type SpaceDocState,
  type SpaceOpProblem,
  type SpaceOpsAnswer,
  type SpaceTakenBack,
} from "./spaceAgentCalls.ts";
import { applyDeckOps, deckElementMark, deckSlideMark } from "./spaceDeckOps.ts";
import { deckElementWords } from "./spaceDeckText.ts";
import {
  changeBetween,
  deedOf,
  type Editors,
  editorsSinceCalls,
  type Fields,
  isByPeople,
  type OrderChange,
  peopleOf,
  putBackIn,
  type RunStep,
  type SpaceAgentCopies,
  type StepMade,
  takeBackThing,
  type ThingTakenBack,
  type Wrote,
  wroteEntry,
  wroteMap,
  wrotePlace,
} from "./spaceRunSteps.ts";
import { sameValue, updateOfTransaction, yMapAt } from "./yjsEntries.ts";
import { idsMovedBetween, idsPutElsewhere } from "./yjsIdOrder.ts";

/**
 * Agents' changes to a deck in a Space, and taking back what a run did. What
 * comes of the operations is written as a small Yjs update that merges with
 * whatever others do at once. The record is of slides and of the objects on
 * them, field by field, so a teammate's work beside the agent's is never in
 * the way of an Undo, and never lost to one.
 */

interface SlideStep {
  readonly id: string;
  readonly step: RunStep;
}

interface ElementStep extends SlideStep {
  readonly slideId: string;
}

/** What one call changed, as JSON holds it. */
export interface SpaceDeckChanges {
  readonly version: 1;
  readonly title: AgentTitleChange | null;
  /** The Yjs client id the call wrote as. */
  readonly copy: number;
  readonly deck: {
    readonly slides: ReadonlyArray<SlideStep>;
    /** Those of a slide it added or deleted too. */
    readonly elements: ReadonlyArray<ElementStep>;
    /** Of the slides, when a slide moved or went. */
    readonly order: OrderChange | null;
    /** Of the objects on each slide one was deleted from, or that was deleted, as they were. */
    readonly elementOrders: Readonly<Record<string, ReadonlyArray<string>>>;
  };
  /** The id each slide or object an operation named got in the deck. */
  readonly ids: Readonly<Record<string, string>>;
  /** What the agent knows as it was then: what it made, and what it had read and changed. */
  readonly written: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
}

/** Whether a call left the deck and its title as they were. */
export const isEmptySpaceDeckChange = ({ deck, title }: SpaceDeckChanges): boolean =>
  title === null && deck.slides.length === 0 && deck.elements.length === 0 && deck.order === null;

/** A deck for an agent to read, with what a later change needs to know of it. */
export interface SpaceDeckRead {
  readonly deck: StudioSlidesDeck;
  readonly stateVector: Uint8Array;
}

export const readSpaceDeck = (update: Uint8Array): SpaceDeckRead => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return { deck: readDeckFromYDoc(ydoc), stateVector: Y.encodeStateVector(ydoc) };
  } finally {
    ydoc.destroy();
  }
};

const slideFields = ({ id: _id, elements: _elements, ...fields }: StudioSlide): Fields => fields;

const elementFields = (element: StudioSlideElement): Fields => ({
  ...Object.fromEntries(deckElementEntries(element)),
  ...(element.kind === "text" ? { paragraphs: element.paragraphs } : {}),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const pick = (from: unknown, names: ReadonlyArray<string>) =>
  isRecord(from)
    ? Object.fromEntries(names.flatMap((name) => (name in from ? [[name, from[name]]] : [])))
    : {};

/** The fields as {@link elementFields} gave them, an object again. */
const elementOf = (id: string, fields: Fields): StudioSlideElement => {
  const { [deckElementKeys.tableGrid]: grid, [deckElementKeys.chartContent]: content } = fields;
  const own = Object.fromEntries(
    Object.entries(fields).filter(
      ([name]) => name !== deckElementKeys.tableGrid && name !== deckElementKeys.chartContent,
    ),
  );
  // The fields are those a deck read or wrote, so they are an object's.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
  return {
    id,
    ...own,
    ...pick(grid, tableGridProperties),
    ...pick(content, chartContentProperties),
  } as unknown as StudioSlideElement;
};

const idsOf = (list: ReadonlyArray<{ readonly id: string }>) => list.map(({ id }) => id);

/** Where a deck's Yjs document has what the record is of. */
const storedIn = (ydoc: Y.Doc) => {
  const slides = ydoc.getMap<unknown>(deckRootNames.slides);
  const slide = (id: string) => yMapAt(slides, id);
  const elements = (slideId: string) => {
    const map = slide(slideId);
    return map === undefined ? undefined : yMapAt(map, deckSlideKeys.elements);
  };
  const element = (slideId: string, id: string) => {
    const map = elements(slideId);
    return map === undefined ? undefined : yMapAt(map, id);
  };
  return { slides, slide, elements, element };
};

const slideKeys: ReadonlySet<string> = new Set(Object.values(deckSlideKeys));
const isKnownElementKey = (key: string) =>
  key === deckElementKeys.paragraphs || deckElementPropertyNames.has(key);

/** The slides and objects that hold something this version does not read. */
const unreadIn = (
  { slide: slideMap, elements, element }: ReturnType<typeof storedIn>,
  deck: StudioSlidesDeck,
): ReadonlySet<string> => {
  const unread = new Set<string>();
  for (const slide of deck.slides) {
    const read = new Set(idsOf(slide.elements));
    if (
      [...(slideMap(slide.id)?.keys() ?? [])].some((key) => !slideKeys.has(key)) ||
      [...(elements(slide.id)?.keys() ?? [])].some((id) => !read.has(id))
    ) {
      unread.add(slide.id);
    }
    for (const { id } of slide.elements) {
      const map = element(slide.id, id);
      if (map !== undefined && ![...map.keys()].every(isKnownElementKey)) unread.add(id);
    }
  }
  return unread;
};

const added = (fields: Fields): RunStep => ({ kind: "added", before: {}, after: fields });

/** The changes between two states of a deck. `wrote` says who had written a field of what is gone. */
const stepsBetween = (
  before: StudioSlidesDeck,
  after: StudioSlidesDeck,
  wrote: ReadonlyMap<string, Readonly<Record<string, Wrote>>>,
): SpaceDeckChanges["deck"] => {
  const slides: Array<SlideStep> = [];
  const elements: Array<ElementStep> = [];
  const elementOrders: Record<string, ReadonlyArray<string>> = {};
  const left = new Map(after.slides.map((slide) => [slide.id, slide]));
  const known = new Map(before.slides.map((slide) => [slide.id, slide]));
  const deleted = (id: string, fields: Fields): RunStep => ({
    kind: "deleted",
    before: fields,
    after: {},
    wrote: wrote.get(id) ?? {},
  });
  for (const slide of after.slides) {
    const was = known.get(slide.id);
    if (was === undefined) {
      slides.push({ id: slide.id, step: added(slideFields(slide)) });
    } else {
      const step = changeBetween(slideFields(was), slideFields(slide));
      if (step !== null) slides.push({ id: slide.id, step });
    }
    const old = new Map(was?.elements.map((element) => [element.id, element]));
    for (const element of slide.elements) {
      const { id } = element;
      const previous = old.get(id);
      old.delete(id);
      const step =
        previous === undefined
          ? added(elementFields(element))
          : changeBetween(elementFields(previous), elementFields(element));
      if (step !== null) elements.push({ id, slideId: slide.id, step });
    }
    for (const element of old.values()) {
      const step = deleted(element.id, elementFields(element));
      elements.push({ id: element.id, slideId: slide.id, step });
    }
    if (was !== undefined && old.size > 0) elementOrders[slide.id] = idsOf(was.elements);
  }
  for (const slide of before.slides) {
    if (left.has(slide.id)) continue;
    slides.push({ id: slide.id, step: deleted(slide.id, slideFields(slide)) });
    for (const element of slide.elements) {
      const step = deleted(element.id, elementFields(element));
      elements.push({ id: element.id, slideId: slide.id, step });
    }
    elementOrders[slide.id] = idsOf(slide.elements);
  }
  const order = { before: idsOf(before.slides), after: idsOf(after.slides) };
  const isOrdered = order.before.every((id, index) => order.after[index] === id);
  return { slides, elements, order: isOrdered ? null : order, elementOrders };
};

/** Who had written each field of what `next` no longer holds of `before`. */
const writersOfDeleted = (
  { slide, element }: ReturnType<typeof storedIn>,
  before: StudioSlidesDeck,
  next: StudioSlidesDeck,
): ReadonlyMap<string, Readonly<Record<string, Wrote>>> => {
  const kept = new Set(next.slides.flatMap(({ id, elements }) => [id, ...idsOf(elements)]));
  const wrote = new Map<string, Readonly<Record<string, Wrote>>>();
  const note = (id: string, map: Y.Map<unknown> | undefined, names: ReadonlyArray<string>) => {
    if (kept.has(id)) return;
    wrote.set(id, Object.fromEntries(names.map((name) => [name, wroteEntry(map, name)])));
  };
  for (const each of before.slides) {
    note(each.id, slide(each.id), Object.keys(slideFields(each)));
    for (const one of each.elements) {
      note(one.id, element(each.id, one.id), Object.keys(elementFields(one)));
    }
  }
  return wrote;
};

const partsOf = (deck: StudioSlidesDeck): ReadonlyMap<string, string> =>
  new Map(
    deck.slides.flatMap((slide) => [
      [slide.id, deckSlideMark(slide)] as const,
      ...slide.elements.map((element) => [element.id, deckElementMark(element)] as const),
    ]),
  );

/**
 * Applies an agent's operations and title: all of it, or nothing and why.
 * Throws on a document that does not read as a deck.
 */
export const applySpaceDeckOps = (
  { title, update }: SpaceDocState,
  request: { readonly slideOps: ReadonlyArray<unknown>; readonly title?: string | undefined },
  seen: SpaceDocSeen,
): SpaceOpsAnswer<SpaceDeckChanges> => {
  const problems: Array<SpaceOpProblem> = [];
  const { next, problem } = nextTitle(title, request.title, seen.title, "deck");
  if (problem !== null) problems.push(problem);
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = readDeckFromYDoc(ydoc);
    const stored = storedIn(ydoc);
    const unread = unreadIn(stored, before);
    const applied = applyDeckOps(
      before,
      request.slideOps,
      seen.parts,
      (id) => unread.has(id),
      seen.isVersioned,
    );
    if (!applied.ok) problems.push(...applied.problems);
    if (!applied.ok || problems.length > 0) return { ok: false, problems };

    const wrote = writersOfDeleted(stored, before, applied.deck);
    const change = updateOfTransaction(ydoc, () => writeDeckToYDoc(ydoc, applied.deck, before));
    if (isOverCapacity(ydoc, update)) return { ok: false, problems: [fullProblem("deck")] };
    const after = readDeckFromYDoc(ydoc);
    const deck = stepsBetween(before, after, wrote);
    const [were, are] = [partsOf(before), partsOf(after)];
    const changed = new Set([...idsOf(deck.slides), ...idsOf(deck.elements)]);
    return {
      ok: true,
      changes: {
        version: 1,
        title: next === title ? null : { before: title, after: next },
        copy: ydoc.clientID,
        deck,
        ids: applied.ids,
        written: [...changed].flatMap((id) => {
          const mark = are.get(id);
          const was = were.get(id);
          const isKnown = was === undefined || seen.parts.get(id) === was;
          return mark !== undefined && isKnown ? [{ id, mark }] : [];
        }),
      },
      change,
      stateVector: Y.encodeStateVector(ydoc),
    };
  } finally {
    ydoc.destroy();
  }
};

/** What a run did to a slide, or to an object on one, and what it said before. */
export interface SpaceDeckMark {
  readonly slideId: string;
  readonly elementId: string | null;
  readonly kind: "added" | "changed" | "moved" | "removed";
  readonly before: SpaceDeckBefore | null;
}

const wordsBefore = (fields: Fields): SpaceDeckBefore | null => {
  const { kind, paragraphs, label, tableGrid, chartContent } = fields;
  const isWords = [paragraphs, label, tableGrid, chartContent].some((each) => each !== undefined);
  if (!isWords) return null;
  // What changed says which kind it is where the kind itself did not.
  const of =
    kind ??
    (paragraphs !== undefined
      ? "text"
      : label !== undefined
        ? "shape"
        : tableGrid !== undefined
          ? "table"
          : "chart");
  return { text: deckElementWords(elementOf("", { ...fields, kind: of })) };
};

const slideWordsBefore = ({ title, notes }: Fields): SpaceDeckBefore | null =>
  typeof title !== "string" && typeof notes !== "string"
    ? null
    : {
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof notes === "string" ? { notes } : {}),
      };

/** What a run's calls changed, all in all. */
export const shownSpaceDeckChanges = (
  calls: ReadonlyArray<SpaceDeckChanges>,
): { readonly summary: SpaceDeckRunSummary; readonly marks: ReadonlyArray<SpaceDeckMark> } => {
  const own = new Set(calls.map(({ copy }) => copy));
  const slides = groupedBy(
    calls.flatMap(({ deck }) => deck.slides),
    ({ id }) => id,
  );
  const elements = groupedBy(
    calls.flatMap(({ deck }) => deck.elements),
    ({ slideId }) => slideId,
  );
  const moved = movedBy(calls.map(({ deck }) => deck.order));
  const summary = { added: 0, changed: 0, moved: 0, removed: 0 };
  const marks: Array<SpaceDeckMark> = [];
  for (const slideId of new Set([...slides.keys(), ...elements.keys(), ...moved])) {
    const steps = (slides.get(slideId) ?? []).map(({ step }) => step);
    const onIt = [...groupedBy(elements.get(slideId) ?? [], ({ id }) => id)].flatMap(
      ([elementId, each]) => {
        const all = each.map(({ step }) => step);
        const deed = deedOf(all, own);
        const isTheirs = all[0]?.kind !== "added";
        return deed === null && !(isTheirs && all.at(-1)?.kind === "deleted")
          ? []
          : [{ elementId, deed, isTheirs }];
      },
    );
    const deed = deedOf(steps, own);
    if (steps.at(-1)?.kind === "deleted") {
      // One it had added itself counts only where someone else had put something on it.
      if (deed === null && !onIt.some(({ deed: on, isTheirs }) => on !== null || isTheirs)) {
        continue;
      }
      const words = onIt.flatMap(({ deed: on }) => wordsBefore(on?.before ?? {})?.text ?? []);
      const { before } = steps.at(-1)!;
      summary.removed += 1;
      marks.push({
        slideId,
        elementId: null,
        kind: "removed",
        before: {
          ...slideWordsBefore(before),
          text: words.filter((text) => text !== "").join("\n"),
        },
      });
      continue;
    }
    if (deed?.kind === "added") {
      summary.added += 1;
      marks.push({ slideId, elementId: null, kind: "added", before: null });
      continue;
    }
    if (deed !== null) {
      const before = slideWordsBefore(deed.before);
      marks.push({ slideId, elementId: null, kind: "changed", before });
    }
    for (const { elementId, deed: on } of onIt) {
      if (on === null) continue;
      const kind = on.kind === "deleted" ? "removed" : on.kind;
      marks.push({ slideId, elementId, kind, before: wordsBefore(on.before) });
    }
    if (deed !== null || onIt.some(({ deed: on }) => on !== null)) {
      summary.changed += 1;
    } else if (moved.has(slideId)) {
      summary.moved += 1;
      marks.push({ slideId, elementId: null, kind: "moved", before: null });
    }
  }
  const renamed = isRenamedBy(calls.map(({ title }) => title));
  return { summary: { kind: "slides", ...summary, renamed }, marks };
};

const elementKey = (slideId: string, id: string) => `${slideId}/${id}`;

/**
 * Takes back what a run's `calls` changed, oldest first, wherever nobody
 * wrote the same since, be it what the run had left there. Throws on a
 * document that does not read as a deck.
 */
export const takeBackSpaceDeckRun = (
  { title, update }: SpaceDocState,
  calls: ReadonlyArray<SpaceCallMade<SpaceDeckChanges>>,
  copies: SpaceAgentCopies,
): SpaceTakenBack<SpaceDeckMark> => {
  const changes = calls.map((call) => call.changes);
  const titles = changes.map((call) => call.title);
  const backTitle = takeBackTitle(title, titles);
  const editorsSince = editorsSinceCalls(
    calls.map(({ stateVector }) => stateVector),
    copies,
  );
  const people = (editors: Editors) => peopleOf(editors, copies);
  const madeOf = <Step extends SlideStep>(
    steps: (deck: SpaceDeckChanges["deck"]) => ReadonlyArray<Step>,
    keyOf: (step: Step) => string,
  ) => {
    const made = new Map<string, Array<StepMade>>();
    for (const [at, { deck }] of changes.entries()) {
      for (const each of steps(deck)) {
        const known = made.get(keyOf(each)) ?? [];
        made.set(keyOf(each), known);
        known.push({ at, step: each.step });
      }
    }
    return made;
  };
  const slidesMade = madeOf(
    (deck) => deck.slides,
    ({ id }) => id,
  );
  const elementsMade = madeOf<ElementStep>(
    (deck) => deck.elements,
    ({ slideId, id }) => elementKey(slideId, id),
  );
  /** The objects of each slide that the run did something to. */
  const touched = new Map<string, Set<string>>();
  for (const { deck } of changes) {
    for (const { slideId, id } of deck.elements) {
      touched.set(slideId, (touched.get(slideId) ?? new Set()).add(id));
    }
  }

  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = readDeckFromYDoc(ydoc);
    const stored = storedIn(ydoc);
    const slidesNow = new Map(before.slides.map((slide) => [slide.id, slide]));

    const elementsBack = new Map<string, ThingTakenBack>();
    for (const [slideId, ids] of touched) {
      const slide = slidesNow.get(slideId);
      const here = new Map(slide?.elements.map((element) => [element.id, element]));
      const slideGone = slidesMade.get(slideId)?.at(-1);
      for (const id of ids) {
        const key = elementKey(slideId, id);
        const made = elementsMade.get(key) ?? [];
        const element = here.get(id);
        // Deleted with its slide, and someone brought that back: what is not on it, they left out.
        const isLeftOut =
          slide !== undefined &&
          element === undefined &&
          slideGone?.step.kind === "deleted" &&
          made.at(-1)?.at === slideGone.at;
        if (isLeftOut) continue;
        const map = stored.element(slideId, id);
        const back = takeBackThing(element === undefined ? null : elementFields(element), made, {
          wroteNow: (name) => wroteEntry(map, name),
          editorsSince,
          copies,
        });
        elementsBack.set(key, back);
      }
    }

    const isRunsSlide = (id: string) =>
      slidesMade.get(id)?.some(({ step }) => step.kind === "added") === true;
    const isRunsElement = (slideId: string, id: string) =>
      elementsMade.get(elementKey(slideId, id))?.some(({ step }) => step.kind === "added") === true;
    /**
     * What the run deleted on a slide it had added though someone else had put it there or worked on
     * it: it comes back. Nothing is left of what only the run made.
     */
    const othersDeletedOn = (slideId: string): ReadonlyArray<string> => {
      const slide = slidesNow.get(slideId);
      return [...(touched.get(slideId) ?? [])].filter(
        (id) =>
          slide?.elements.every((element) => element.id !== id) === true &&
          (elementsBack.get(elementKey(slideId, id))?.fields ?? null) !== null,
      );
    };
    const slidesBack = new Map<string, ThingTakenBack>();
    const isAnyBack = () =>
      [...slidesBack].some(([id, { fields }]) => fields !== null && !slidesNow.has(id));
    /** Whose edits are on a slide the run added: an object not of the run's, one changed or one gone. */
    const editsOn = (slideId: string, at: number, isBack: boolean): ReadonlyArray<Editors> => {
      const isRuns = (id: string) => isRunsElement(slideId, id);
      const editors: Array<Editors> = [];
      if (isBack) {
        for (const id of touched.get(slideId) ?? []) {
          const back = elementsBack.get(elementKey(slideId, id));
          if (!isRuns(id) || back?.isAddedKept === true) editors.push(null);
        }
        return editors;
      }
      // A deck keeps a slide, also when someone deleted every other.
      if (!isAnyBack() && before.slides.every(({ id }) => isRunsSlide(id))) editors.push(null);
      const map = stored.elements(slideId);
      for (const id of map?.keys() ?? []) {
        const back = elementsBack.get(elementKey(slideId, id));
        if (!isRuns(id)) {
          const wrote = wroteMap(map === undefined ? undefined : yMapAt(map, id));
          editors.push(people(editorsSince(wrote, at)));
        } else if (back?.outcome === "kept") {
          editors.push(...back.editors);
        }
      }
      for (const id of touched.get(slideId) ?? []) {
        const last = elementsMade.get(elementKey(slideId, id))?.at(-1);
        if (map?.has(id) !== true && last?.step.kind !== "deleted") editors.push(null);
      }
      for (const id of othersDeletedOn(slideId)) {
        const wrote = elementsMade.get(elementKey(slideId, id))?.at(-1)?.step.wrote ?? {};
        editors.push(people(editorsSince(Object.values(wrote).flat(), at)));
      }
      return editors;
    };

    // Those that come back first: a slide the run added may go once another one is there again.
    const isThere = ([id]: readonly [string, unknown]) => slidesNow.has(id);
    const goneFirst = [
      ...[...slidesMade].filter((each) => !isThere(each)),
      ...[...slidesMade].filter(isThere),
    ];
    for (const [id, made] of goneFirst) {
      const slide = slidesNow.get(id);
      const map = stored.slide(id);
      const back = takeBackThing(slide === undefined ? null : slideFields(slide), made, {
        wroteNow: (name) => wroteEntry(map, name),
        editorsSince,
        copies,
        touchedSince: (at, isBack) => editsOn(id, at, isBack),
      });
      slidesBack.set(id, back);
    }
    const isAddedKept = (id: string) => slidesBack.get(id)?.isAddedKept === true;

    // The slides' order: those that went come back to where they were, as do those the run moved.
    let order: ReadonlyArray<string> = idsOf(before.slides).filter(
      (id) => slidesBack.get(id)?.fields !== null,
    );
    const arrayNow = ydoc.getArray<unknown>(deckRootNames.slideOrder);
    const settledPlaces = new Set<string>();
    const movedBack = new Set<string>();
    const moveHeld = new Map<string, Editors>();
    for (let at = changes.length - 1; at >= 0; at -= 1) {
      const { deck } = changes[at]!;
      if (deck.order === null) continue;
      const moved = idsMovedBetween(deck.order.before, deck.order.after);
      const sinceMoved = idsMovedBetween(deck.order.after, order);
      const ids = new Set<string>();
      for (const { id, step } of deck.slides) {
        const isRestored = step.kind === "deleted" && !slidesNow.has(id) && !order.includes(id);
        if (isRestored && (slidesBack.get(id)?.fields ?? null) !== null) ids.add(id);
      }
      for (const id of moved) {
        if (!order.includes(id) || settledPlaces.has(id) || isAddedKept(id)) continue;
        const editors = editorsSince(wrotePlace(arrayNow, id), at);
        // Once a later call's move is taken back, only the place itself tells of one in between.
        const isTheirs =
          editors === null || movedBack.has(id)
            ? sinceMoved.has(id) || isByPeople(editors, copies)
            : isByPeople(editors, copies);
        if (isTheirs) {
          settledPlaces.add(id);
          if (!movedBack.has(id)) moveHeld.set(id, people(editors));
        } else {
          ids.add(id);
          movedBack.add(id);
        }
      }
      order = putBackIn(order, ids, deck.order.before);
    }
    const placesBack = idsPutElsewhere(idsOf(before.slides), order, movedBack);

    let restored = 0;
    let removed = 0;
    let kept = 0;
    let gone = 0;
    const editors: Array<Editors> = [];
    const heldKeys = new Set<string>();
    const next = new Map<string, StudioSlide>();
    const { marks } = shownSpaceDeckChanges(changes);
    const told = new Set(marks.map(({ slideId }) => slideId));

    for (const slideId of new Set([...slidesMade.keys(), ...touched.keys(), ...told])) {
      const now = slidesNow.get(slideId);
      const back = slidesBack.get(slideId);
      if (now !== undefined && back?.fields === null) {
        removed += 1;
        continue;
      }
      if (now === undefined && (back === undefined || back.fields === null)) {
        // Someone deleted a slide the run had changed; one it only added is nothing to tell of.
        if (!isRunsSlide(slideId) && told.has(slideId)) gone += 1;
        continue;
      }
      const elements = new Map(now?.elements.map((element) => [element.id, element]));
      let isPutBack = back?.outcome === "restored";
      let isKept = back?.outcome === "kept";
      let isPartGone = false;
      if (back?.outcome === "kept") {
        editors.push(...back.editors);
        heldKeys.add(slideId);
      }
      for (const id of touched.get(slideId) ?? []) {
        const part = elementsBack.get(elementKey(slideId, id));
        if (part === undefined) continue;
        if (back?.isAddedKept === true) {
          // The run's own slide stays, or was deleted with someone's work on it and comes back.
          const last = elementsMade.get(elementKey(slideId, id))?.at(-1);
          const wentWithIt = last?.at === slidesMade.get(slideId)?.at(-1)?.at;
          if (now === undefined && wentWithIt && last?.step.kind === "deleted") {
            elements.set(id, elementOf(id, last.step.before));
          } else if (part.fields !== null && !elements.has(id)) {
            elements.set(id, elementOf(id, part.fields));
            isPutBack = true;
          }
          continue;
        }
        if (part.outcome === "kept") {
          isKept = true;
          editors.push(...part.editors);
          heldKeys.add(elementKey(slideId, id));
        } else if (part.outcome === "gone") {
          isPartGone = true;
        } else if (part.outcome !== null) {
          isPutBack = true;
          if (part.fields === null) elements.delete(id);
          else elements.set(id, elementOf(id, part.fields));
        }
      }
      if (now !== undefined) {
        if (placesBack.has(slideId)) isPutBack = true;
        // Someone who put it elsewhere is no reason to keep what else the run did to it.
        const held = moveHeld.get(slideId);
        const isOnlyMove = marks.some((mark) => mark.slideId === slideId && mark.kind === "moved");
        if (held !== undefined && isOnlyMove) {
          isKept = true;
          editors.push(held);
          heldKeys.add(slideId);
        }
      }
      if (isPutBack) restored += 1;
      if (isKept) kept += 1;
      else if (isPartGone && !isPutBack) gone += 1;
      if (!isPutBack) continue;

      let elementIds: ReadonlyArray<string> = [...elements.keys()].filter((id) =>
        now?.elements.some((element) => element.id === id),
      );
      for (let at = changes.length - 1; at >= 0; at -= 1) {
        const orderBefore = changes[at]!.deck.elementOrders[slideId];
        if (orderBefore === undefined) continue;
        const missing = new Set(
          orderBefore.filter((id) => elements.has(id) && !elementIds.includes(id)),
        );
        elementIds = putBackIn(elementIds, missing, orderBefore);
      }
      // The fields are those a slide was read with.
      const fields = (back?.fields ?? slideFields(now!)) as Omit<StudioSlide, "id" | "elements">;
      next.set(slideId, {
        ...fields,
        id: slideId,
        elements: elementIds.map((id) => elements.get(id)!),
      });
    }

    const slides = order.map((id) => next.get(id) ?? slidesNow.get(id)!);
    const isTooLarge =
      (slides.length > studioMaxSlides && slides.length > before.slides.length) ||
      slides.some(
        ({ id, elements }) =>
          elements.length > studioMaxElementsPerSlide &&
          elements.length > (slidesNow.get(id)?.elements.length ?? 0),
      );
    const isSame = sameValue(slides, before.slides);
    return {
      change:
        isTooLarge || isSame
          ? null
          : updateOfTransaction(ydoc, () => writeDeckToYDoc(ydoc, { ...before, slides }, before)),
      title: backTitle.title,
      renaming: !isRenamedBy(titles) ? null : backTitle.keeps ? "kept" : "restored",
      restored,
      removed,
      kept,
      editors,
      marks: marks.filter(({ slideId, elementId }) =>
        heldKeys.has(elementId === null ? slideId : elementKey(slideId, elementId)),
      ),
      gone,
      isTooLarge,
    };
  } finally {
    ydoc.destroy();
  }
};

/** The copies of the deck that wrote in each of the slides or objects `ids` after `since`. */
export const readSpaceDeckEditors = (
  update: Uint8Array,
  ids: ReadonlyArray<string>,
  since: ReadonlyMap<number, number>,
): ReadonlyArray<ReadonlySet<number>> => {
  if (ids.length === 0) return [];
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const { slides, element } = storedIn(ydoc);
    const editorsSince = editorsSinceCalls([since], { own: new Set(), undone: new Set() });
    return ids.map((id) => {
      const slide = yMapAt(slides, id);
      const wrote =
        slide === undefined
          ? [...slides.keys()].flatMap((slideId) => wroteMap(element(slideId, id)))
          : Object.values(deckSlideKeys)
              .filter((key) => key !== deckSlideKeys.elements && key !== deckSlideKeys.elementOrder)
              .flatMap((key) => wroteEntry(slide, key));
      return editorsSince(wrote, 0) ?? new Set<number>();
    });
  } finally {
    ydoc.destroy();
  }
};

export { type SpaceDeckPage, spaceDeckPage } from "./spaceDeckText.ts";
export { deckElementMark, deckSlideMark } from "./spaceDeckOps.ts";
