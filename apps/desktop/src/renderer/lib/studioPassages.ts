import type { StudioPassage } from "./studioQuoteBox.ts";

/**
 * Passages of Studio's replies in the page: what a selection takes of one reply, and where a
 * quoted passage is now. Nothing here changes the page. How a selection is read follows T3 Code's
 * (MIT, github.com/pingdotgg/t3code).
 */

const replySelector = 'article[data-studio-part][aria-label="Studio response"]';
/** An agent's words, between its steps. */
const wordsSelector = "[data-studio-copied]";
const leftOutSelector =
  "button, input, textarea, select, [role=button], [hidden], [aria-hidden=true], [data-studio-live-line], script, style, svg, .sr-only";
const blockSelector =
  "blockquote, dd, div, dl, dt, figure, h1, h2, h3, h4, h5, h6, hr, li, ol, p, pre, table, tr, ul";

interface Chunk {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

interface ReplyText {
  readonly text: string;
  readonly chunks: ReadonlyArray<Chunk>;
}

/** A reply's words as they read, a line for each block. */
const readReply = (reply: Element): ReplyText => {
  const chunks: Array<Chunk> = [];
  let text = "";
  let gap = "";
  const visit = (node: Node, isInWords: boolean) => {
    if (node instanceof Text) {
      // Between blocks of Markdown there is only layout.
      if (!isInWords || (node.data.trim() === "" && gap !== "" && !isCode(node))) return;
      if (node.data === "") return;
      if (text !== "") text += gap;
      gap = "";
      chunks.push({ node, start: text.length, end: text.length + node.data.length });
      text += node.data;
      return;
    }
    if (!(node instanceof Element) || node.matches(leftOutSelector)) return;
    const isBlock = node.matches(blockSelector);
    const isCell = node.matches("td, th");
    if (isBlock || node.tagName === "BR") gap = "\n";
    else if (isCell && gap === "") gap = "\t";
    for (const child of node.childNodes) visit(child, isInWords || node.matches(wordsSelector));
    if (isBlock) gap = "\n";
    else if (isCell) gap = "\t";
  };
  visit(reply, false);
  return { text, chunks };
};

const isCode = (node: Text): boolean => node.parentElement?.closest("pre") !== null;

const replyOf = (node: Node): Element | null =>
  (node instanceof Element ? node : node.parentElement)?.closest(replySelector) ?? null;

const findReply = (viewport: Element, messageId: string): Element | undefined =>
  [...viewport.querySelectorAll(replySelector)].find(
    (reply) => reply.getAttribute("data-studio-part") === messageId,
  );

/** Of `chunk`, what `range` takes; `null` for nothing. */
const partIn = (
  range: Range,
  { node, start }: Chunk,
): { readonly from: number; readonly to: number } | null => {
  if (!range.intersectsNode(node)) return null;
  const from = node === range.startContainer ? range.startOffset : 0;
  const to = node === range.endContainer ? range.endOffset : node.data.length;
  return from < to ? { from: start + from, to: start + to } : null;
};

/** What the person selected, when it is words of one reply and nothing else. */
export const selectedPassage = (
  viewport: Element,
  selection: Selection | null,
): { readonly passage: StudioPassage; readonly range: Range } | null => {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  // A triple click ends at the start of what comes next, maybe the next reply, and takes none of it.
  const taken = [...viewport.querySelectorAll(replySelector)].flatMap((reply) => {
    if (!range.intersectsNode(reply)) return [];
    const read = readReply(reply);
    const parts = read.chunks.flatMap((chunk) => partIn(range, chunk) ?? []);
    const from = parts[0]?.from;
    const to = parts.at(-1)?.to;
    return from === undefined || to === undefined || read.text.slice(from, to).trim() === ""
      ? []
      : [{ reply, read, from, to }];
  });
  const [only] = taken;
  if (only === undefined || taken.length > 1) return null;
  const startsInside = replyOf(range.startContainer) === only.reply;
  const endsInside =
    replyOf(range.endContainer) === only.reply || range.endOffset === 0 || !startsInside;
  if (!startsInside || !endsInside) return null;
  const words = only.read.text.slice(only.from, only.to);
  const at = only.from + (words.length - words.trimStart().length);
  const text = words.trim();
  const found = rangeOf(only.read, at, at + text.length);
  return found === null
    ? null
    : {
        passage: { messageId: only.reply.getAttribute("data-studio-part") ?? "", text, at },
        range: found,
      };
};

const rangeOf = ({ chunks }: ReplyText, from: number, to: number): Range | null => {
  const first = chunks.find(({ end }) => end > from);
  const last = chunks.findLast(({ start }) => start < to);
  if (first === undefined || last === undefined) return null;
  const range = document.createRange();
  range.setStart(first.node, Math.max(0, from - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, to - last.start));
  return range;
};

/** Where `text` is, nearest to `at` when it is there more than once. */
const placeOf = (read: string, text: string, at: number): number => {
  let best = -1;
  for (let found = read.indexOf(text); found !== -1; found = read.indexOf(text, found + 1)) {
    if (best === -1 || Math.abs(found - at) < Math.abs(best - at)) best = found;
  }
  return best;
};

/** Where a passage is in the page now; without its source, the newest reply that holds it. */
export const findPassage = (
  viewport: Element,
  text: string,
  source: StudioPassage | null,
): { readonly passage: StudioPassage; readonly range: Range } | null => {
  const known = source === null ? undefined : findReply(viewport, source.messageId);
  const replies =
    source === null
      ? [...viewport.querySelectorAll(replySelector)].toReversed()
      : known === undefined
        ? []
        : [known];
  for (const reply of replies) {
    const read = readReply(reply);
    const at = placeOf(read.text, text, source?.at ?? 0);
    const range = at === -1 || text === "" ? null : rangeOf(read, at, at + text.length);
    if (range !== null) {
      return {
        passage: { messageId: reply.getAttribute("data-studio-part") ?? "", text, at },
        range,
      };
    }
  }
  return null;
};

/** Brings a quoted passage back into view, where it still is in the conversation. */
export const showStudioPassage = (text: string, source: StudioPassage | null): void => {
  const viewport = document.querySelector("[data-studio-scroll-viewport]");
  const found = viewport === null ? null : findPassage(viewport, text, source);
  if (viewport === null || found === null) return;
  const view = viewport.getBoundingClientRect();
  const place = found.range.getBoundingClientRect();
  viewport.scrollTop += place.top - view.top - Math.max(0, (view.height - place.height) / 2);
};
