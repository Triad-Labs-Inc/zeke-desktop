import {
  type DocPresenceColor,
  docPresenceColorOf,
  docPresenceName,
} from "@zeke/shared/docPresence";
import {
  docMaxCursorSlideObjects,
  docMaxCursorTextOffset,
  type DocRemoteCursor,
  type DocSlidesCursor,
} from "@zeke/shared/docSyncProtocol";
import {
  estimateStudioSlideTextWidth,
  layoutStudioSlideText,
  type StudioSlideTextElement,
  studioSlideTextLineStarts,
  studioSlideTextMetrics,
  type StudioSlideTextParagraph,
} from "@zeke/shared/studioSlides";

/**
 * Who else is where in a deck (board B13), plain TypeScript without
 * React: the others' slides, selections and carets as the room relays
 * them (the open doc's cursor store, kept in memory only), this window's
 * own place, sent at most ten times a second, and where a caret falls in
 * a text box.
 */

/** Someone else's place in the deck: one connection, with its person's colour. */
export interface DeckCollaborator {
  readonly connectionId: string;
  readonly userId: string;
  readonly name: string;
  readonly color: DocPresenceColor;
  readonly slides: DocSlidesCursor;
}

const collaboratorsByCursors = new WeakMap<
  ReadonlyMap<string, DocRemoteCursor>,
  ReadonlyArray<DeckCollaborator>
>();

/**
 * The others on a slide of a deck, oldest first, from the open doc's
 * cursors by connection; the same array for the same map, so a store's
 * reader renders only when the cursors change.
 */
export function deckCollaboratorsOf(
  cursors: ReadonlyMap<string, DocRemoteCursor>,
): ReadonlyArray<DeckCollaborator> {
  const known = collaboratorsByCursors.get(cursors);
  if (known !== undefined) {
    return known;
  }
  const collaborators: Array<DeckCollaborator> = [];
  for (const cursor of cursors.values()) {
    if (cursor.slides !== undefined) {
      collaborators.push({
        connectionId: cursor.connectionId,
        userId: cursor.userId,
        name: docPresenceName(cursor.name),
        color: docPresenceColorOf(cursor.userId),
        slides: cursor.slides,
      });
    }
  }
  collaboratorsByCursors.set(cursors, collaborators);
  return collaborators;
}

/** One person on a slide, for its thumbnail's dot. */
export interface SlidePresencePerson {
  readonly userId: string;
  readonly name: string;
  readonly color: DocPresenceColor;
}

/** Who is on each slide, by slide id: each person once, in the order they came. */
export function peopleBySlide(
  collaborators: ReadonlyArray<DeckCollaborator>,
): ReadonlyMap<string, ReadonlyArray<SlidePresencePerson>> {
  const bySlide = new Map<string, Array<SlidePresencePerson>>();
  for (const each of collaborators) {
    const people = bySlide.get(each.slides.slideId) ?? [];
    if (!people.some((person) => person.userId === each.userId)) {
      people.push({ userId: each.userId, name: each.name, color: each.color });
    }
    bySlide.set(each.slides.slideId, people);
  }
  return bySlide;
}

/** The slide the person `userId` is on (their earliest connection's), if any. */
export function slideOfPerson(
  collaborators: ReadonlyArray<DeckCollaborator>,
  userId: string,
): string | undefined {
  return collaborators.find((each) => each.userId === userId)?.slides.slideId;
}

/** "Priya Raman is on this slide", "Priya Raman and Jonah Okafor are on this slide", … */
export const slidePresenceLabel = (people: ReadonlyArray<SlidePresencePerson>): string => {
  const names = people.map((person) => person.name);
  const last = names.at(-1) ?? "";
  return names.length <= 1
    ? `${last} is on this slide`
    : `${names.slice(0, -1).join(", ")} and ${last} are on this slide`;
};

const textOffset = (value: number) =>
  Math.min(docMaxCursorTextOffset, Math.max(0, Math.round(value)));

/**
 * The window's place on slide `slideId`, cut to what a frame carries: the
 * selected objects (the first ones of a larger selection), and the caret
 * or selection in the text box it types in.
 */
export function deckPlaceOf(input: {
  readonly slideId: string;
  readonly objectIds: ReadonlyArray<string>;
  readonly text: {
    readonly objectId: string;
    readonly anchor: number;
    readonly head: number;
  } | null;
}): DocSlidesCursor {
  const { slideId, objectIds, text } = input;
  return {
    slideId,
    objectIds: objectIds.slice(0, docMaxCursorSlideObjects),
    text:
      text === null
        ? null
        : { objectId: text.objectId, anchor: textOffset(text.anchor), head: textOffset(text.head) },
  };
}

/** How often, at most, the window's place goes to main: the room takes about ten a second. */
export const slidesCursorSendMs = 100;

const samePlace = (a: DocSlidesCursor | null, b: DocSlidesCursor | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.slideId === b.slideId &&
    a.objectIds.length === b.objectIds.length &&
    a.objectIds.every((id, index) => id === b.objectIds[index]) &&
    a.text?.objectId === b.text?.objectId &&
    a.text?.anchor === b.text?.anchor &&
    a.text?.head === b.text?.head);

/**
 * Sends the window's place through `send`, at most once every
 * {@link slidesCursorSendMs}: a burst (typing, a drag) sends its first and
 * its last place, and a place equal to the last one sent is not sent again.
 */
export function makeSlidesCursorSender(send: (slides: DocSlidesCursor | null) => void) {
  let last: { readonly slides: DocSlidesCursor | null } | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let waiting: { readonly slides: DocSlidesCursor | null } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const flush = () => {
    timer = undefined;
    if (waiting === undefined) {
      return;
    }
    const { slides } = waiting;
    waiting = undefined;
    if (last !== undefined && samePlace(last.slides, slides)) {
      return;
    }
    last = { slides };
    lastAt = Date.now();
    send(slides);
  };
  return {
    place: (slides: DocSlidesCursor | null) => {
      if (disposed) {
        return;
      }
      waiting = { slides };
      if (timer !== undefined) {
        return;
      }
      const wait = lastAt + slidesCursorSendMs - Date.now();
      if (wait <= 0) {
        flush();
      } else {
        timer = setTimeout(flush, wait);
      }
    },
    /** Sends what is waiting now, then nothing more. */
    dispose: () => {
      clearTimeout(timer);
      flush();
      disposed = true;
    },
  };
}

const paragraphText = (paragraph: StudioSlideTextParagraph) =>
  paragraph.runs.map((run) => run.text).join("");

/**
 * A caret's offset in a text box's text, its paragraphs joined by one line
 * break each, from a paragraph and an offset in it (as a deck cursor
 * carries it).
 */
export function slideTextOffsetOf(
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  position: { readonly paragraph: number; readonly offset: number },
): number {
  let offset = 0;
  for (let index = 0; index < position.paragraph && index < paragraphs.length; index += 1) {
    offset += paragraphText(paragraphs[index]!).length + 1;
  }
  return offset + Math.max(0, position.offset);
}

/** The paragraph and offset in it of `offset` (as {@link slideTextOffsetOf} counts), clamped to the text. */
export function slideTextPositionOf(
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  offset: number,
): { readonly paragraph: number; readonly offset: number } {
  let left = Math.max(0, offset);
  for (let index = 0; index < paragraphs.length; index += 1) {
    const length = paragraphText(paragraphs[index]!).length;
    if (left <= length || index === paragraphs.length - 1) {
      return { paragraph: index, offset: Math.min(left, length) };
    }
    left -= length + 1;
  }
  return { paragraph: 0, offset: 0 };
}

/** A rectangle in slide units. */
export interface SlideTextRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One drawn line of a text box: its paragraph, the offsets it draws, and where. */
interface PlacedLine {
  readonly paragraph: number;
  readonly from: number;
  readonly to: number;
  readonly text: string;
  /** Where the line's drawn text starts, and how wide it is. */
  readonly left: number;
  readonly width: number;
  readonly top: number;
  readonly height: number;
}

const placedLinesOf = (el: StudioSlideTextElement): ReadonlyArray<PlacedLine> => {
  const layout = layoutStudioSlideText(el);
  const starts = studioSlideTextLineStarts(el);
  const { fontSize, lineStep, firstBaseline } = studioSlideTextMetrics(el);
  const family = el.fontFamily ?? "sans";
  const placed: Array<PlacedLine> = [];
  let lineIndex = 0;
  for (let p = 0; p < el.paragraphs.length; p += 1) {
    const text = paragraphText(el.paragraphs[p]!);
    const breaks = [0, ...(starts[p] ?? [])];
    for (let i = 0; i < breaks.length; i += 1) {
      const line = layout.lines[lineIndex];
      lineIndex += 1;
      if (line === undefined) {
        return placed;
      }
      const from = breaks[i]!;
      const to = breaks[i + 1] ?? text.length;
      const drawn = line.segments.map((segment) => segment.text).join("");
      const width = estimateStudioSlideTextWidth(drawn, fontSize, family);
      const left =
        line.anchor === "middle"
          ? line.x - width / 2
          : line.anchor === "end"
            ? line.x - width
            : line.x;
      placed.push({
        paragraph: p,
        from,
        to,
        text,
        left,
        width,
        top: line.y - firstBaseline - (lineStep - fontSize) / 2,
        height: lineStep,
      });
    }
  }
  return placed;
};

/** Where on its line offset `offset` of its paragraph falls, in slide units. */
const xOnLine = (el: StudioSlideTextElement, line: PlacedLine, offset: number) => {
  // Wrapping drops the spaces a line starts with; the drawn text never shows them.
  const before = line.text.slice(line.from, Math.max(line.from, offset)).trimStart();
  const x =
    line.left +
    estimateStudioSlideTextWidth(
      before,
      studioSlideTextMetrics(el).fontSize,
      el.fontFamily ?? "sans",
    );
  return Math.min(line.left + line.width, x);
};

/** The line that draws `offset` of paragraph `paragraph`: the last one starting at or before it. */
const lineAt = (
  lines: ReadonlyArray<PlacedLine>,
  position: { readonly paragraph: number; readonly offset: number },
) =>
  lines.findLast((line) => line.paragraph === position.paragraph && line.from <= position.offset) ??
  lines.find((line) => line.paragraph === position.paragraph);

/**
 * Someone's caret and selection in text box `el`, in slide units: a thin
 * caret at `head`, and a rectangle per line between `anchor` and `head`
 * (none for a caret). Placed by the same layout the slide draws, from
 * estimated widths: near, never exact.
 */
export function slideTextCaretOf(
  el: StudioSlideTextElement,
  text: { readonly anchor: number; readonly head: number },
): { readonly caret: SlideTextRect | null; readonly range: ReadonlyArray<SlideTextRect> } {
  const lines = placedLinesOf(el);
  const head = slideTextPositionOf(el.paragraphs, text.head);
  const headLine = lineAt(lines, head);
  const caret =
    headLine === undefined
      ? null
      : {
          x: xOnLine(el, headLine, head.offset),
          y: headLine.top,
          width: 0,
          height: headLine.height,
        };
  if (text.anchor === text.head) {
    return { caret, range: [] };
  }
  const startOffset = Math.min(text.anchor, text.head);
  const endOffset = Math.max(text.anchor, text.head);
  const start = slideTextPositionOf(el.paragraphs, startOffset);
  const end = slideTextPositionOf(el.paragraphs, endOffset);
  const range: Array<SlideTextRect> = [];
  for (const line of lines) {
    const afterStart =
      line.paragraph > start.paragraph ||
      (line.paragraph === start.paragraph && line.to >= start.offset);
    const beforeEnd =
      line.paragraph < end.paragraph ||
      (line.paragraph === end.paragraph && line.from <= end.offset);
    if (!afterStart || !beforeEnd) {
      continue;
    }
    const left =
      line.paragraph === start.paragraph && line.from <= start.offset
        ? xOnLine(el, line, start.offset)
        : line.left;
    const right =
      line.paragraph === end.paragraph && line.to >= end.offset
        ? xOnLine(el, line, end.offset)
        : line.left + line.width;
    if (right > left) {
      range.push({ x: left, y: line.top, width: right - left, height: line.height });
    }
  }
  return { caret, range };
}
