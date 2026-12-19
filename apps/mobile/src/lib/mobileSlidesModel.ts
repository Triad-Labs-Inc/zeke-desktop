import {
  type DeckCommentAnchorPlace,
  newSpaceSlideId,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  collectReferencedSlideAssetIds,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlideTextParagraph,
  studioSlideHeight,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  type StudioSlideTextPosition,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import type * as Y from "yjs";

/**
 * What the phone's deck screen shows and changes, plain and pure: the
 * deck read from the copy, the counters, the slide's speaker notes and
 * text boxes, the edits that change them (Studio's own commands, written
 * back as one Yjs transaction), where comment pins sit, and how a 16:9
 * slide fits a box. Vitest checks it without React Native.
 */

/** A slide's width over its height: 16:9. */
export const slideAspect = studioSlideWidth / studioSlideHeight;

/** "2 of 8" under the title. */
export const slideCounter = (index: number, count: number) =>
  count === 0 ? "No slides" : `${Math.min(index, count - 1) + 1} of ${count}`;

/** "2 / 8" while presenting. */
export const presentCounter = (index: number, count: number) =>
  count === 0 ? "" : `${Math.min(index, count - 1) + 1} / ${count}`;

/** `index` kept within the deck's slides. */
export const clampSlideIndex = (index: number, count: number) =>
  count === 0 ? 0 : Math.max(0, Math.min(index, count - 1));

/**
 * The slide the screen should show after the deck changed: the one it
 * showed (found again by id), else the place it was at.
 */
export const slideIndexAfterChange = (
  deck: Pick<StudioSlidesDeck, "slides">,
  slideId: string | null,
  index: number,
) => {
  const found = slideId === null ? -1 : deck.slides.findIndex((slide) => slide.id === slideId);
  return found === -1 ? clampSlideIndex(index, deck.slides.length) : found;
};

/** The largest 16:9 box that fits `width` × `height`. */
export const fitSlide = (width: number, height: number) => {
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  return width / height > slideAspect
    ? { width: height * slideAspect, height }
    : { width, height: width / slideAspect };
};

/** A text box's paragraphs as plain text, one line each. */
export const paragraphsText = (paragraphs: ReadonlyArray<StudioSlideTextParagraph>) =>
  paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text).join("")).join("\n");

/** One text box of a slide, as the quick edit lists it. */
export interface SlideTextBox {
  readonly elementId: string;
  readonly text: string;
}

/** The slide's text boxes, top to bottom then left to right, as people read them. */
export const slideTextBoxes = (slide: StudioSlide): ReadonlyArray<SlideTextBox> =>
  slide.elements
    .flatMap((element) =>
      element.kind === "text" ? [{ element, text: paragraphsText(element.paragraphs) }] : [],
    )
    .sort((a, b) => a.element.y - b.element.y || a.element.x - b.element.x)
    .map(({ element, text }) => ({ elementId: element.id, text }));

/** Where a flat offset of `text` (lines joined by "\n") falls, as a paragraph and an offset in it. */
const positionAt = (text: string, flat: number): StudioSlideTextPosition => {
  let paragraph = 0;
  let start = 0;
  for (let index = 0; index < flat; index += 1) {
    if (text[index] === "\n") {
      paragraph += 1;
      start = index + 1;
    }
  }
  return { paragraph, offset: flat - start };
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const normalizeNewlines = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

/**
 * The changed span `[head, before.length - tail)` between `before` and
 * `after`, with boundaries kept outside UTF-16 surrogate pairs so emoji
 * edits never split a pair into lone surrogates.
 */
const safeDiffSpan = (before: string, after: string) => {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  if (
    head > 0 &&
    isHighSurrogate(before.charCodeAt(head - 1)) &&
    ((head < before.length && isLowSurrogate(before.charCodeAt(head))) ||
      (head < after.length && isLowSurrogate(after.charCodeAt(head))))
  ) {
    head -= 1;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  if (
    tail > 0 &&
    ((before.length - tail > 0 &&
      isHighSurrogate(before.charCodeAt(before.length - tail - 1)) &&
      isLowSurrogate(before.charCodeAt(before.length - tail))) ||
      (after.length - tail > 0 &&
        isHighSurrogate(after.charCodeAt(after.length - tail - 1)) &&
        isLowSurrogate(after.charCodeAt(after.length - tail))))
  ) {
    tail -= 1;
  }
  return {
    start: head,
    end: before.length - tail,
    insert: after.slice(head, after.length - tail),
  };
};

/**
 * Reconciles `local` (edited from `base`) against `remote` (what the slide
 * holds now):
 * - unchanged local edit keeps `remote` untouched (`kind: "unchanged"`),
 * - unchanged remote or non-overlapping edits merge cleanly (`kind: "merged"`),
 * - overlapping edits report a conflict (`kind: "conflict"`) so the user can
 *   choose instead of silently overwriting a teammate's edit.
 */
export const mergeConcurrentText = (
  baseText: string,
  remoteText: string,
  localText: string,
):
  | { readonly kind: "unchanged" }
  | { readonly kind: "merged"; readonly text: string }
  | { readonly kind: "conflict" } => {
  const base = normalizeNewlines(baseText);
  const remote = normalizeNewlines(remoteText);
  const local = normalizeNewlines(localText);
  if (local === base) return { kind: "unchanged" };
  if (remote === base || remote === local) return { kind: "merged", text: local };
  const localEdit = safeDiffSpan(base, local);
  const remoteEdit = safeDiffSpan(base, remote);
  // Disjoint edits: one ends strictly before the other starts (or at different points for inserts).
  if (localEdit.end < remoteEdit.start) {
    const merged =
      remote.slice(0, localEdit.start) + localEdit.insert + remote.slice(localEdit.end);
    return { kind: "merged", text: merged };
  }
  if (remoteEdit.end < localEdit.start) {
    const shift = remoteEdit.insert.length - (remoteEdit.end - remoteEdit.start);
    const merged =
      remote.slice(0, localEdit.start + shift) +
      localEdit.insert +
      remote.slice(localEdit.end + shift);
    return { kind: "merged", text: merged };
  }
  return { kind: "conflict" };
};

/**
 * The commands that make the text box read `next`: only the part that
 * changed is deleted and typed, on whole-character boundaries, so the rest
 * keeps its formatting and emoji are never split. Nothing when it reads
 * `next` already.
 */
export const textBoxEditCommands = (
  slideId: string,
  element: Extract<StudioSlideElement, { readonly kind: "text" }>,
  next: string,
): ReadonlyArray<StudioSlidesCommand> => {
  const before = paragraphsText(element.paragraphs);
  const after = normalizeNewlines(next);
  if (before === after) return [];
  const { start, end, insert } = safeDiffSpan(before, after);
  const commands: Array<StudioSlidesCommand> = [];
  const elementId = element.id;
  if (end > start) {
    commands.push({
      type: "delete_text",
      slideId,
      elementId,
      range: { start: positionAt(before, start), end: positionAt(before, end) },
    });
  }
  if (insert.length > 0) {
    commands.push({
      type: "insert_text",
      slideId,
      elementId,
      at: positionAt(before, start),
      text: insert,
    });
  }
  return commands;
};

/**
 * Applies Studio's `commands` to the deck the copy holds and writes only
 * what differs, in the transaction the caller runs it in: no remote
 * update lands between the read and the write. Answers why it could not,
 * and then writes nothing; `null` when done or when nothing changed.
 */
export const applyDeckCommands = (
  ydoc: Y.Doc,
  commands: ReadonlyArray<StudioSlidesCommand>,
): string | null => {
  if (commands.length === 0) return null;
  const previous = readDeckFromYDoc(ydoc);
  const result = applyStudioSlidesCommands(previous, commands, studioSlidesDeckOnly);
  if (!result.ok) return result.message;
  if (result.deck !== previous) writeDeckToYDoc(ydoc, result.deck, previous);
  return null;
};

/** A new slide after `index` ("Title and body", as a new slide in Studio starts), with a fresh id. */
export const addSlideCommand = (
  index: number,
  slideId: string = newSpaceSlideId(),
): StudioSlidesCommand => ({
  type: "add_layout_slide",
  index: index + 1,
  slideId,
  layout: "titleAndBody",
});

/** The first slide of an empty deck: a Title slide, as a new deck's. */
export const firstSlideCommand = (slideId: string = newSpaceSlideId()): StudioSlidesCommand => ({
  type: "add_layout_slide",
  index: 0,
  slideId,
  layout: "title",
});

/** A comment pin on the slide: where it sits (fractions of the slide) and the comments on it. */
export interface SlideCommentPin {
  readonly key: string;
  /** Its center, as a fraction of the slide's width and height. */
  readonly x: number;
  readonly y: number;
  readonly commentIds: ReadonlyArray<string>;
}

const clamp01 = (value: number) => Math.max(0.03, Math.min(0.97, value));

/**
 * The open comments on `slide` as pins: one at the top right corner of
 * each commented object, and one at the slide's top right corner for
 * those on the slide as a whole.
 */
export const slideCommentPins = (
  slide: StudioSlide,
  anchors: ReadonlyMap<string, DeckCommentAnchorPlace>,
  openIds: ReadonlySet<string>,
): ReadonlyArray<SlideCommentPin> => {
  const byKey = new Map<string, { x: number; y: number; ids: Array<string> }>();
  for (const [commentId, anchor] of anchors) {
    if (anchor.slideId !== slide.id || !openIds.has(commentId)) continue;
    const element =
      anchor.elementId === null
        ? undefined
        : slide.elements.find((each) => each.id === anchor.elementId);
    const key = element?.id ?? "slide";
    const x = element === undefined ? 0.96 : (element.x + element.width) / studioSlideWidth;
    const y = element === undefined ? 0.06 : element.y / studioSlideHeight;
    const pin = byKey.get(key);
    if (pin === undefined) {
      byKey.set(key, { x: clamp01(x), y: clamp01(y), ids: [commentId] });
    } else {
      pin.ids.push(commentId);
    }
  }
  return [...byKey].map(([key, pin]) => ({ key, x: pin.x, y: pin.y, commentIds: pin.ids }));
};

/** The images the deck draws, by id: each is one of the doc's images. */
export const deckImageIds = (deck: StudioSlidesDeck): ReadonlyArray<string> => [
  ...collectReferencedSlideAssetIds(deck),
];

/** A `data:` address's media type, as the renderer's resolved asset names it. */
export const mimeTypeOfDataUrl = (dataUrl: string) =>
  /^data:([^;,]+)[;,]/.exec(dataUrl)?.[1] ?? "image/png";
