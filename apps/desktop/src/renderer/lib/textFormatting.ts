import { safeLinkUrl } from "@zeke/shared/messageLinks";
import {
  type FormattingSpan,
  formattingSpans,
  isWordCharacter,
  lineMarker,
  parseMessage,
} from "@zeke/shared/messageMarkdown";

/**
 * The message box's formatting, as pure functions: given the text and the
 * selection, the text and selection after a format is turned on or off, a
 * link or an emoji is inserted; and which formats are on at the caret,
 * for the formatting row's pressed buttons. `lib/useTextEdits.ts` puts
 * the result in the text area (`replacementOf` says which characters
 * changed, so the browser's undo keeps working).
 *
 * The box stays plain text: formatting is the Markdown that
 * `messageMarkdown.ts` in `@zeke/shared` reads, and both "on at the
 * caret" and a line's quote or list marker are read with that parser's
 * own functions (`formattingSpans`, `lineMarker`), so the row never
 * disagrees with how the message will look. Nothing here writes markers
 * the parser would not read.
 *
 * - Bold is `*text*`, italics `_text_`, strikethrough `~text~`, inline
 *   code `` `text` ``, as in Slack. The parser reads the first three only
 *   at the edge of a word, so for them a selection edge inside a word, or
 *   a caret touching one, widens to the whole word (`atWordEdges`). The mention rule
 *   (`toSentText`) reads a `_` marker as the edge of a name, so a picked
 *   name keeps its mention in italics.
 * - Markers are written only where the parser reads them: when it would
 *   not read a format's markers around the selection (bold around
 *   `*a* b`, whose markers would touch), the button does nothing. The one
 *   exception is a format pressed with nothing selected, which puts empty
 *   markers at the caret for what the person types next; when the caret
 *   leaves that pair with nothing typed inside, the box takes that one
 *   pair away (`insertedPairOf`, `leftEmptyPair`). What is sent is always
 *   exactly what the box shows.
 * - No link goes inside code (`canInsertLink`). Enter's and Shift+Enter's
 *   decisions are here too: `isInCodeBlock`, `continuedList`.
 * - Each line of a selection is wrapped on its own (a line of a list or a
 *   quote is read on its own), after its quote or list marker, with the
 *   spaces at its edges outside the markers: `** word**` is not bold.
 * - A format is turned off when the selection, without the spaces and
 *   line breaks at its edges, is inside it (or is it with its markers);
 *   on several lines, when each line's text is exactly one span of it;
 *   and a span right inside other markers counts (the italics of
 *   `*_x_*` with all of it selected). So bold and italics nest in either
 *   order and come off in either order, and pressing a button twice
 *   gives the text back, or does nothing twice.
 * - Quote, bulleted and numbered list prefix each line the selection
 *   touches with `> `, `- ` or `1. `, `2. `…, replacing another of the
 *   three; blank lines in a longer selection stay blank. When every line
 *   already has it, it is taken away.
 * - A code block puts a line of three backticks before and after the
 *   lines the selection touches (whole lines, so nothing else is added);
 *   inside one, a fence line included, it takes those two lines away.
 * - A link is `[label](address)`, the selection being the label (the
 *   address when nothing is selected). The parser reads no escape inside
 *   a label, so a selection that cannot be one as typed (it holds a
 *   bracket, spans lines or ends with a backslash) stays, and the link
 *   goes after it. The address keeps the person's characters, except
 *   brackets, and parentheses the parser would cut it at, which are
 *   percent-encoded (the same address to a browser).
 */

/** The text and its selection; a caret is a selection whose ends are equal. */
export interface TextSelection {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export type InlineFormat = "bold" | "italic" | "strike" | "code";
export type LineFormat = "quote" | "bulleted-list" | "numbered-list";
/** A button of the formatting row, besides the link. */
export type Format = InlineFormat | LineFormat | "code-block";
/** What the row can show as on: a format, or a link. */
export type ActiveFormat = Format | "link";

/** Where the line holding `position` starts. */
const lineStartOf = (text: string, position: number) => text.lastIndexOf("\n", position - 1) + 1;

/** Where the line holding `position` ends (its `\n`, or the end of the text). */
const lineEndOf = (text: string, position: number) => {
  const end = text.indexOf("\n", position);
  return end === -1 ? text.length : end;
};

/** The selection without the spaces and line breaks at its edges; a blank one becomes a caret. */
function trimmedSelection(selection: TextSelection): TextSelection {
  const { text } = selection;
  let start = selection.selectionStart;
  let end = selection.selectionEnd;
  while (start < end && /\s/.test(text[start]!)) {
    start += 1;
  }
  while (end > start && /\s/.test(text[end - 1]!)) {
    end -= 1;
  }
  return { text, selectionStart: start, selectionEnd: end };
}

/**
 * Whether the selection lies inside `span`'s content, its markers
 * selected or not. A code block holds its fence lines too.
 */
const spanHolds = (span: FormattingSpan, start: number, end: number) =>
  (span.contentStart <= start && end <= span.contentEnd) ||
  (span.openStart === start && end === span.closeEnd) ||
  (span.kind === "code-block" && span.openStart <= start && end <= span.closeEnd);

/**
 * The spans that hold the selection, innermost (shortest) first, from
 * `spans` when the caller has read them already.
 */
function spansHolding(
  selection: TextSelection,
  spans: ReadonlyArray<FormattingSpan> = formattingSpans(selection.text),
) {
  const { selectionStart, selectionEnd } = selection;
  return spans
    .filter((span) => spanHolds(span, selectionStart, selectionEnd))
    .toSorted((a, b) => a.closeEnd - a.openStart - (b.closeEnd - b.openStart));
}

/**
 * The formats on where the selection is, for the row's pressed buttons:
 * every span of the parser that holds it.
 */
export function activeFormats(selection: TextSelection): ReadonlySet<ActiveFormat> {
  const active = new Set<ActiveFormat>();
  for (const span of spansHolding(selection)) {
    active.add(span.kind);
  }
  return active;
}

/** The selection after `format` is turned on or off. See the top of this file. */
export function applyFormat(selection: TextSelection, format: Format): TextSelection {
  if (format === "code-block") {
    return toggleCodeBlock(selection);
  }
  if (format === "quote" || format === "bulleted-list" || format === "numbered-list") {
    return toggleLines(selection, format);
  }
  return toggleInline(selection, format);
}

/**
 * The text with `[from, to)` replaced by `inserted`, and the selection
 * at `selectionStart` to `selectionEnd` of the new text.
 */
function replaced(
  text: string,
  from: number,
  to: number,
  inserted: string,
  selectionStart: number,
  selectionEnd = selectionStart,
): TextSelection {
  return {
    text: text.slice(0, from) + inserted + text.slice(to),
    selectionStart,
    selectionEnd,
  };
}

/**
 * The text with `span`'s markers taken away. The selection keeps its
 * place in the content; an end that was on a marker moves to the
 * content's edge.
 */
function withoutMarkers(selection: TextSelection, span: FormattingSpan): TextSelection {
  const { text } = selection;
  const opening = span.contentStart - span.openStart;
  const closing = span.closeEnd - span.contentEnd;
  const moved = (position: number) => {
    if (position <= span.openStart) {
      return position;
    }
    if (position <= span.contentStart) {
      return span.openStart;
    }
    if (position <= span.contentEnd) {
      return position - opening;
    }
    if (position <= span.closeEnd) {
      return span.contentEnd - opening;
    }
    return position - opening - closing;
  };
  return {
    text:
      text.slice(0, span.openStart) +
      text.slice(span.contentStart, span.contentEnd) +
      text.slice(span.closeEnd),
    selectionStart: moved(selection.selectionStart),
    selectionEnd: moved(selection.selectionEnd),
  };
}

/**
 * The markers that wrap `inside` as `format`: `*` for bold, `_` for
 * italics, `~` for strikethrough, and for code a run of backticks longer
 * than any inside, with a space when the text starts or ends with one,
 * as `messageMarkdown.ts` reads them.
 */
function markersFor(format: InlineFormat, inside: string): { open: string; close: string } {
  if (format === "code") {
    const longestRun = Math.max(0, ...(inside.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longestRun + 1);
    const padStart = inside.startsWith("`") ? " " : "";
    const padEnd = inside.endsWith("`") ? " " : "";
    return { open: fence + padStart, close: padEnd + fence };
  }
  const marker = format === "bold" ? "*" : format === "italic" ? "_" : "~";
  return { open: marker, close: marker };
}

/**
 * For bold, italics and strikethrough, which the parser reads only at the
 * edge of a word: the selection widened to the whole words at its edges,
 * so the markers are never written inside a word, where they would stay
 * plain text. Code, read anywhere, keeps the selection.
 */
function atWordEdges(selection: TextSelection, format: InlineFormat): TextSelection {
  if (format === "code") {
    return selection;
  }
  const { text, selectionStart, selectionEnd } = selection;
  // A caret touching a word takes that word: empty markers against a
  // word would never be read, whatever the person types next.
  const caret =
    selectionStart === selectionEnd &&
    (isWordCharacter(text[selectionStart - 1]) || isWordCharacter(text[selectionStart]));
  let start = selectionStart;
  let end = selectionEnd;
  // Only an edge that is inside a word moves: a selection that starts or
  // ends on a space keeps that edge.
  if (caret || (start < end && isWordCharacter(text[start]))) {
    while (start > 0 && isWordCharacter(text[start - 1])) {
      start -= 1;
    }
  }
  if (caret || (start < end && isWordCharacter(text[end - 1]))) {
    while (end < text.length && isWordCharacter(text[end])) {
      end += 1;
    }
  }
  return { text, selectionStart: start, selectionEnd: end };
}

/**
 * The stretches of the selection to wrap, one per line that holds more
 * than spaces: each from after the line's quote or list marker (when the
 * selection holds the line's start) and its leading spaces, to before its
 * trailing spaces.
 */
function lineParts(selection: TextSelection): Array<{ start: number; end: number }> {
  const { text, selectionStart, selectionEnd } = selection;
  const parts: Array<{ start: number; end: number }> = [];
  let lineStart = selectionStart;
  while (lineStart <= selectionEnd) {
    const lineEnd = Math.min(lineEndOf(text, lineStart), selectionEnd);
    let start = lineStart;
    if (start === lineStartOf(text, start)) {
      start += lineMarker(text.slice(start, lineEndOf(text, start)))?.length ?? 0;
    }
    while (start < lineEnd && /\s/.test(text[start]!)) {
      start += 1;
    }
    let end = lineEnd;
    while (end > start && /\s/.test(text[end - 1]!)) {
      end -= 1;
    }
    if (end > start) {
      parts.push({ start, end });
    }
    lineStart = lineEnd + 1;
  }
  return parts;
}

/**
 * The spans of `format` that are exactly the selection's lines, when
 * every line that holds more than spaces is one (see {@link lineParts});
 * otherwise `undefined`.
 */
function wholeLineSpans(
  selection: TextSelection,
  format: InlineFormat,
  spans: ReadonlyArray<FormattingSpan>,
): FormattingSpan[] | undefined {
  const byStart = new Map(
    spans.filter((span) => span.kind === format).map((span) => [span.openStart, span]),
  );
  const found: FormattingSpan[] = [];
  for (const part of lineParts(selection)) {
    const span = byStart.get(part.start);
    if (span?.closeEnd !== part.end) {
      return undefined;
    }
    found.push(span);
  }
  return found.length > 0 ? found : undefined;
}

function toggleInline(given: TextSelection, format: InlineFormat): TextSelection {
  const selection = atWordEdges(given, format);
  const off = turnedOff(given, selection, format);
  if (off !== undefined) {
    return off;
  }
  return selection.selectionStart === selection.selectionEnd
    ? toggleEmptyMarkers(selection, format)
    : turnedOn(selection, format);
}

/**
 * The text with `format` taken away, or `undefined` when it is not on
 * there: the trimmed selection is inside one span of it (or right inside
 * other markers, `justInside`), or each of its lines is one. `given` is
 * the person's own selection, which keeps its place (a caret stays a
 * caret); `selection` is it widened to whole words. One reading of the
 * text.
 */
function turnedOff(
  given: TextSelection,
  selection: TextSelection,
  format: InlineFormat,
): TextSelection | undefined {
  const trimmed = trimmedSelection(selection);
  const spans = formattingSpans(selection.text);
  const on =
    spansHolding(trimmed, spans).find((span) => span.kind === format) ??
    justInside(trimmed, format, spans);
  if (on !== undefined) {
    return withoutMarkers(given, on);
  }
  if (trimmed.selectionStart === trimmed.selectionEnd) {
    return undefined;
  }
  const lines = wholeLineSpans(trimmed, format, spans);
  if (lines === undefined) {
    return undefined;
  }
  // From the last, so the offsets of the earlier ones stay true.
  let result = selection;
  for (const span of lines.toSorted((a, b) => b.openStart - a.openStart)) {
    result = withoutMarkers(result, span);
  }
  return result;
}

/**
 * The text with `format` put around each line of the selection (see
 * `lineParts`), the selection kept over the whole stretch so a second
 * press finds the spans again; or the selection unchanged when the parser
 * would not read every one of those markers (lines can also pair across
 * each other in a paragraph). One reading of the result, whatever the
 * number of lines.
 */
function turnedOn(selection: TextSelection, format: InlineFormat): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  let wrapped = "";
  let from = selectionStart;
  const written: Array<{ openStart: number; closeEnd: number }> = [];
  for (const part of lineParts(selection)) {
    const inside = text.slice(part.start, part.end);
    const { open, close } = markersFor(format, inside);
    wrapped += text.slice(from, part.start);
    const openStart = selectionStart + wrapped.length;
    wrapped += open + inside + close;
    written.push({ openStart, closeEnd: selectionStart + wrapped.length });
    from = part.end;
  }
  wrapped += text.slice(from, selectionEnd);
  const result = replaced(
    text,
    selectionStart,
    selectionEnd,
    wrapped,
    selectionStart,
    selectionStart + wrapped.length,
  );
  const read = new Set(
    formattingSpans(result.text)
      .filter((span) => span.kind === format)
      .map((span) => `${span.openStart}:${span.closeEnd}`),
  );
  return written.every((span) => read.has(`${span.openStart}:${span.closeEnd}`))
    ? result
    : selection;
}

/**
 * A span of `format` that is exactly the content of another span that is
 * exactly the selection: the italics of `*_x_*` with all of it selected.
 */
function justInside(
  selection: TextSelection,
  format: InlineFormat,
  spans: ReadonlyArray<FormattingSpan>,
): FormattingSpan | undefined {
  const outer = spans.find(
    (span) =>
      span.openStart === selection.selectionStart && span.closeEnd === selection.selectionEnd,
  );
  return outer === undefined
    ? undefined
    : spans.find(
        (span) =>
          span.kind === format &&
          span.openStart === outer.contentStart &&
          span.closeEnd === outer.contentEnd,
      );
}

/**
 * At a caret: takes away markers just added with nothing typed between
 * them yet (the parser reads `**` as no bold at all), or adds empty
 * markers with the caret between them.
 */
function toggleEmptyMarkers(selection: TextSelection, format: InlineFormat): TextSelection {
  const { text, selectionStart: caret } = selection;
  const { open, close } = markersFor(format, "");
  const justAdded =
    text.slice(caret - open.length, caret) === open &&
    text.slice(caret, caret + close.length) === close &&
    // Exactly these markers, not part of longer runs such as `****`.
    text[caret - open.length - 1] !== open[0] &&
    text[caret + close.length] !== close[0];
  if (justAdded) {
    return replaced(text, caret - open.length, caret + close.length, "", caret - open.length);
  }
  // Nothing is between them yet, so the parser reads them once the person types.
  return replaced(text, caret, caret, open + close, caret + open.length);
}

/** The prefix `format` gives the `index`th line it numbers. */
const prefixFor = (format: LineFormat, index: number) =>
  format === "quote" ? "> " : format === "bulleted-list" ? "- " : `${index + 1}. `;

/** The kind of line marker `format` writes, as `lineMarker` names it. */
const markerKindOf = (format: LineFormat) =>
  format === "quote" ? "quote" : format === "bulleted-list" ? "bullet" : "number";

/** `line` without its quote or list marker, as the parser reads it. */
const withoutLineMarker = (line: string) => line.slice(lineMarker(line)?.length ?? 0);

/** The first and last line the selection touches; one that ends at a line's start does not touch it. */
function touchedLines(selection: TextSelection) {
  const { text, selectionStart, selectionEnd } = selection;
  const lastPosition =
    selectionEnd > selectionStart && text[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  return { from: lineStartOf(text, selectionStart), to: lineEndOf(text, lastPosition) };
}

function toggleLines(selection: TextSelection, format: LineFormat): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  const { from, to } = touchedLines(selection);
  const lines = text.slice(from, to).split("\n");
  const single = lines.length === 1;
  const touched = lines.filter((line) => single || line.trim() !== "");
  const turnOff =
    touched.length > 0 && touched.every((line) => lineMarker(line)?.kind === markerKindOf(format));

  let numbered = 0;
  const edited = lines.map((line) => {
    if (!single && line.trim() === "") {
      return line;
    }
    const bare = withoutLineMarker(line);
    if (turnOff) {
      return bare;
    }
    const prefix = prefixFor(format, numbered);
    numbered += 1;
    return prefix + bare;
  });
  const block = edited.join("\n");

  if (selectionStart === selectionEnd) {
    // One line: the caret keeps its place in the line's text, after the
    // new prefix (a caret inside the old prefix goes just after it).
    const bare = withoutLineMarker(lines[0]!);
    const oldPrefix = lines[0]!.length - bare.length;
    const newPrefix = block.length - bare.length;
    const column = Math.max(selectionStart - from - oldPrefix, 0);
    return replaced(text, from, to, block, from + newPrefix + column);
  }
  return replaced(text, from, to, block, from, from + block.length);
}

function toggleCodeBlock(selection: TextSelection): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  const on = spansHolding(selection).find((span) => span.kind === "code-block");
  if (on !== undefined) {
    // Off: the opening fence's line with its line break, and the line
    // break before the closing fence with that line: what on added.
    return withoutMarkers(selection, on);
  }
  // On: a fence line before the lines the selection touches and one after.
  const { from, to } = touchedLines(selection);
  const opening = "```\n";
  const lines = text.slice(from, to);
  return replaced(
    text,
    from,
    to,
    `${opening}${lines}\n\`\`\``,
    selectionStart + opening.length,
    selectionEnd + opening.length,
  );
}

/** Whether `label` can stand between `[` and `]` as typed: the parser reads no escape there. */
const canBeLabel = (label: string) => !/[[\]\n]/.test(label) && !label.endsWith("\\");

/** Whether `[label](address)` reads back as a link to `address`, whole. */
function readsBack(label: string, address: string) {
  const blocks = parseMessage(`[${label}](${address})`);
  const [block] = blocks;
  if (blocks.length !== 1 || block?.kind !== "paragraph" || block.children.length !== 1) {
    return false;
  }
  const [piece] = block.children;
  return piece?.kind === "link" && piece.url === safeLinkUrl(address);
}

/**
 * `address` as written in a link: brackets percent-encoded always, and
 * parentheses too when the parser would otherwise cut the address at one
 * (`https://x.example/a)b`). Percent-encoded, they are the same address
 * to a browser.
 */
function writtenAddress(address: string) {
  const bracketsEncoded = address.replaceAll("[", "%5B").replaceAll("]", "%5D");
  return readsBack("x", bracketsEncoded)
    ? bracketsEncoded
    : bracketsEncoded.replaceAll("(", "%28").replaceAll(")", "%29");
}

/**
 * The selection after a link to `address` is inserted (see the top of
 * this file): the caret goes after it. When the selection is inside a
 * link already, that link's address is replaced, its label kept.
 */
export function insertLink(selection: TextSelection, address: string): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  const written = writtenAddress(address);
  const existing = spansHolding(selection).find((span) => span.kind === "link");
  if (existing !== undefined) {
    const label = text.slice(existing.contentStart, existing.contentEnd);
    const link = `[${label}](${written})`;
    return replaced(
      text,
      existing.openStart,
      existing.closeEnd,
      link,
      existing.openStart + link.length,
    );
  }
  const selected = text.slice(selectionStart, selectionEnd);
  if (selected !== "" && !canBeLabel(selected)) {
    const link = ` [${written}](${written})`;
    return replaced(text, selectionEnd, selectionEnd, link, selectionEnd + link.length);
  }
  const link = `[${selected === "" ? written : selected}](${written})`;
  return replaced(text, selectionStart, selectionEnd, link, selectionStart + link.length);
}

/**
 * The address to write for what the person typed in the link box, or
 * `undefined` when no message could open it: spaces trimmed, and
 * `https://` put first when no scheme is written (`zeke.so/x`). The link
 * rule (`safeLinkUrl`) decides, as it will for whoever reads the message.
 */
export function linkAddressFrom(typed: string): string | undefined {
  const trimmed = typed.trim();
  const withScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeLinkUrl(withScheme) === undefined ? undefined : withScheme;
}

/** The address of the `[label](address)` link at the selection, if there is one. */
export function linkAddressAt(selection: TextSelection): string | undefined {
  const link = spansHolding(selection).find((span) => span.kind === "link");
  // The closing markers are `](address)`.
  return link === undefined
    ? undefined
    : selection.text.slice(link.contentEnd + 2, link.closeEnd - 1);
}

/**
 * The selection after the link at the caret is taken away, its label
 * kept; unchanged when there is none.
 */
export function removeLink(selection: TextSelection): TextSelection {
  const link = spansHolding(selection).find((span) => span.kind === "link");
  return link === undefined ? selection : withoutMarkers(selection, link);
}

/** The selection after `inserted` (an emoji) replaces the selected text: the caret goes after it. */
export function insertText(selection: TextSelection, inserted: string): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  return replaced(text, selectionStart, selectionEnd, inserted, selectionStart + inserted.length);
}

/**
 * The one stretch that differs between `before` and `after`: from
 * `start` to `end` of `before`, replaced by `inserted`. The text box
 * selects that stretch and has the browser insert it, so the change is
 * one step of its undo.
 */
export function replacementOf(
  before: string,
  after: string,
): { start: number; end: number; inserted: string } {
  let start = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before[start] === after[start]) {
    start += 1;
  }
  let fromEnd = 0;
  while (
    fromEnd < shorter - start &&
    before[before.length - 1 - fromEnd] === after[after.length - 1 - fromEnd]
  ) {
    fromEnd += 1;
  }
  return {
    start,
    end: before.length - fromEnd,
    inserted: after.slice(start, after.length - fromEnd),
  };
}

/**
 * Whether the caret is inside a code block as the parser reads it: on its
 * opening fence's line after the fence, or between the fences (an
 * unclosed fence runs to the end of the text). There Enter starts a new
 * line instead of sending, as in Slack.
 */
export function isInCodeBlock(selection: TextSelection): boolean {
  const { selectionStart, selectionEnd } = selection;
  return formattingSpans(selection.text).some(
    (span) =>
      span.kind === "code-block" &&
      span.openStart < selectionStart &&
      selectionEnd <= span.contentEnd,
  );
}

/**
 * The selection after Shift+Enter in a list item, as the parser reads
 * lists: a new line with the next marker (`- `, or the next number), or,
 * on an item with nothing after its marker, the marker taken away, which
 * ends the list. `undefined` outside a list item (the caret not in a
 * bulleted or numbered list, or text selected), where Shift+Enter is an
 * ordinary new line.
 */
export function continuedList(selection: TextSelection): TextSelection | undefined {
  const { text, selectionStart, selectionEnd } = selection;
  if (selectionStart !== selectionEnd) {
    return undefined;
  }
  const inList = formattingSpans(text).some(
    (span) =>
      (span.kind === "bulleted-list" || span.kind === "numbered-list") &&
      span.openStart <= selectionStart &&
      selectionStart <= span.closeEnd,
  );
  const lineStart = lineStartOf(text, selectionStart);
  const lineEnd = lineEndOf(text, selectionStart);
  const marker = lineMarker(text.slice(lineStart, lineEnd));
  if (!inList || marker === undefined || marker.kind === "quote") {
    return undefined;
  }
  if (selectionStart < lineStart + marker.length) {
    return undefined;
  }
  if (text.slice(lineStart + marker.length, lineEnd).trim() === "") {
    return replaced(text, lineStart, lineEnd, "", lineStart);
  }
  const next = marker.kind === "number" ? `${marker.number + 1}. ` : "- ";
  const inserted = `\n${next}`;
  return replaced(text, selectionStart, selectionStart, inserted, selectionStart + inserted.length);
}

/**
 * Whether a link can go at the selection: not inside inline code or a
 * code block, where the parser would show its markers as typed. The link
 * button and its shortcuts do nothing there.
 */
export function canInsertLink(selection: TextSelection): boolean {
  return !spansHolding(selection).some(
    (span) => span.kind === "code" || span.kind === "code-block",
  );
}

/**
 * An empty pair of markers the row or a shortcut just put at the caret,
 * and the text it was put in: `[start, end)` holds both markers, the
 * caret between them.
 */
export interface InsertedPair {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The pair a format put at a caret, from the selection before and after
 * it, or `undefined` when the format did anything else (wrapped a word,
 * took a format off, did nothing).
 */
export function insertedPairOf(
  before: TextSelection,
  after: TextSelection,
): InsertedPair | undefined {
  const added = after.text.length - before.text.length;
  const caretBefore = before.selectionStart === before.selectionEnd;
  const caretAfter = after.selectionStart === after.selectionEnd;
  if (!caretBefore || !caretAfter || added <= 0) {
    return undefined;
  }
  const start = before.selectionStart;
  return after.text.slice(0, start) === before.text.slice(0, start)
    ? { text: after.text, start, end: start + added }
    : undefined;
}

/**
 * What becomes of `pair` at `selection`: `"keep"` while the text is the
 * same and the caret still between its markers; `"forget"` once the text
 * changed (something typed in it, or anywhere: the pair is no longer
 * known to be where it was, nor empty); else the text without that one
 * pair, the caret having left it with nothing typed inside. Only a pair
 * the row put there is ever taken away, never one the person typed.
 */
export function leftEmptyPair(
  pair: InsertedPair,
  selection: TextSelection,
): "keep" | "forget" | TextSelection {
  if (selection.text !== pair.text) {
    return "forget";
  }
  const { selectionStart, selectionEnd } = selection;
  if (selectionStart === selectionEnd && pair.start < selectionStart && selectionStart < pair.end) {
    return "keep";
  }
  const width = pair.end - pair.start;
  const moved = (position: number) =>
    position <= pair.start ? position : position >= pair.end ? position - width : pair.start;
  return replaced(
    selection.text,
    pair.start,
    pair.end,
    "",
    moved(selectionStart),
    moved(selectionEnd),
  );
}
