import { safeLinkUrl } from "@zeke/shared/messageLinks";
import {
  type FormattingSpan,
  formattingSpans,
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
 * - Bold is `**text**`, italics `*text*` (`_text_` where a `*` would
 *   touch another, inside or outside the selection, and make a run the
 *   parser does not pair), strikethrough `~text~`, inline code
 *   `` `text` ``. `_` is the second choice because the parser reads it
 *   only at the edge of a word; the mention rule (`toSentText`) reads a
 *   `_` marker as the edge of a name, so a picked name keeps its mention
 *   either way. Strikethrough is read only at the edge of a word, so a
 *   selection or caret inside a word strikes the whole word.
 * - Markers are written only where the parser reads them: when it would
 *   read none of a format's markers around the selection (bold around
 *   `**a** b`, strikethrough around `~a~ b`), the button does nothing.
 * - Each line of a selection is wrapped on its own (a line of a list or a
 *   quote is read on its own), after its quote or list marker, with the
 *   spaces at its edges outside the markers: `** word**` is not bold.
 * - A format is turned off when the selection, without the spaces and
 *   line breaks at its edges, is inside it (or is it with its markers);
 *   on several lines, when each line's text is exactly one span of it;
 *   and an italic span right inside other markers (`***x***`) counts. So
 *   pressing a button twice gives the text back, or does nothing twice.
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

/** A letter or a digit: what the parser counts as part of a word. */
const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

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

/** The spans that hold the selection, innermost (shortest) first. */
function spansHolding(selection: TextSelection) {
  const { text, selectionStart, selectionEnd } = selection;
  return formattingSpans(text)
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
 * The markers that may wrap `inside` as `format`, between the characters
 * `before` and `after`, best first. Only italics has a second choice:
 * `*`, or `_` where a `*` would touch another (inside or outside the
 * selection) and make a run the parser does not pair. The caller keeps
 * the first the parser reads (`wrappedPart`).
 */
function markersFor(
  format: InlineFormat,
  inside: string,
  before: string | undefined,
  after: string | undefined,
): Array<{ open: string; close: string }> {
  if (format === "code") {
    // A run of backticks longer than any inside, with a space when the
    // text starts or ends with one, as `messageMarkdown.ts` reads them.
    const longestRun = Math.max(0, ...(inside.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longestRun + 1);
    const padStart = inside.startsWith("`") ? " " : "";
    const padEnd = inside.endsWith("`") ? " " : "";
    return [{ open: fence + padStart, close: padEnd + fence }];
  }
  if (format === "italic") {
    const touchesStar =
      before === "*" || after === "*" || inside.startsWith("*") || inside.endsWith("*");
    const order = touchesStar ? ["_", "*"] : ["*", "_"];
    return order.map((marker) => ({ open: marker, close: marker }));
  }
  const marker = format === "bold" ? "**" : "~";
  return [{ open: marker, close: marker }];
}

/** Whether the parser reads a span of `format` from `openStart` to `closeEnd` in `text`. */
const readsAs = (text: string, format: InlineFormat, openStart: number, closeEnd: number) =>
  formattingSpans(text).some(
    (span) => span.kind === format && span.openStart === openStart && span.closeEnd === closeEnd,
  );

/**
 * The markers to wrap the stretch `part` of `text` with, as `format`:
 * the first of `markersFor` that the parser reads there; `undefined`
 * when it reads none (`**a** b` cannot take bold around it).
 */
function wrappedPart(text: string, part: { start: number; end: number }, format: InlineFormat) {
  const inside = text.slice(part.start, part.end);
  return markersFor(format, inside, text[part.start - 1], text[part.end]).find(({ open, close }) =>
    readsAs(
      text.slice(0, part.start) + open + inside + close + text.slice(part.end),
      format,
      part.start,
      part.end + open.length + close.length,
    ),
  );
}

/**
 * For strikethrough, which the parser reads only at the edge of a word:
 * the selection widened to the whole words at its edges, so the markers
 * are never written inside a word, where they would stay plain text.
 * Other formats keep the selection.
 */
function atWordEdges(selection: TextSelection, format: InlineFormat): TextSelection {
  if (format !== "strike") {
    return selection;
  }
  const { text } = selection;
  let start = selection.selectionStart;
  let end = selection.selectionEnd;
  while (start > 0 && isWordCharacter(text[start - 1])) {
    start -= 1;
  }
  while (end < text.length && isWordCharacter(text[end])) {
    end += 1;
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
): FormattingSpan[] | undefined {
  const parts = lineParts(selection);
  const spans = formattingSpans(selection.text).filter((span) => span.kind === format);
  const found: FormattingSpan[] = [];
  for (const part of parts) {
    const span = spans.find((each) => each.openStart === part.start && each.closeEnd === part.end);
    if (span === undefined) {
      return undefined;
    }
    found.push(span);
  }
  return found.length > 0 ? found : undefined;
}

function toggleInline(given: TextSelection, format: InlineFormat): TextSelection {
  const selection = atWordEdges(given, format);
  const trimmed = trimmedSelection(selection);

  // Off: the trimmed selection is inside one span of the format, or each
  // of its lines is one.
  const on =
    spansHolding(trimmed).find((span) => span.kind === format) ?? justInside(trimmed, format);
  if (on !== undefined) {
    return withoutMarkers(selection, on);
  }
  const lines =
    trimmed.selectionStart === trimmed.selectionEnd ? undefined : wholeLineSpans(trimmed, format);
  if (lines !== undefined) {
    // From the last, so the offsets of the earlier ones stay true.
    let result = selection;
    for (const span of lines.toSorted((a, b) => b.openStart - a.openStart)) {
      result = withoutMarkers(result, span);
    }
    return result;
  }

  const { text, selectionStart, selectionEnd } = selection;
  if (selectionStart === selectionEnd) {
    return toggleEmptyMarkers(selection, format);
  }

  // On: each line on its own (see `lineParts`), the selection kept over
  // the whole stretch, so a second press finds the spans again. When the
  // parser would read no markers around a line, nothing changes.
  let wrapped = "";
  let from = selectionStart;
  const written: Array<{ openStart: number; closeEnd: number }> = [];
  for (const part of lineParts(selection)) {
    const markers = wrappedPart(text, part, format);
    if (markers === undefined) {
      return selection;
    }
    const inside = text.slice(part.start, part.end);
    wrapped += text.slice(from, part.start);
    const openStart = selectionStart + wrapped.length;
    wrapped += markers.open + inside + markers.close;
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
  // Lines read on their own may still pair across each other in a
  // paragraph: write nothing unless every line reads as wrapped.
  return written.every((span) => readsAs(result.text, format, span.openStart, span.closeEnd))
    ? result
    : selection;
}

/**
 * A span of `format` that is exactly the content of another span that is
 * exactly the selection: the italics of `***x***` with all of it selected.
 */
function justInside(selection: TextSelection, format: InlineFormat): FormattingSpan | undefined {
  const spans = formattingSpans(selection.text);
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
 * them yet (the parser reads `****` as no bold at all), or adds empty
 * markers with the caret between them.
 */
function toggleEmptyMarkers(selection: TextSelection, format: InlineFormat): TextSelection {
  const { text, selectionStart: caret } = selection;
  const candidates = markersFor(format, "", "", "").map((markers) => markers.open);
  for (const marker of candidates) {
    if (
      text.slice(caret - marker.length, caret) === marker &&
      text.slice(caret, caret + marker.length) === marker &&
      // Exactly these markers, not part of longer runs such as `****`.
      text[caret - marker.length - 1] !== marker[0] &&
      text[caret + marker.length] !== marker[0]
    ) {
      return replaced(
        text,
        caret - marker.length,
        caret + marker.length,
        "",
        caret - marker.length,
      );
    }
  }
  // The best markers here; nothing is between them yet, so the parser
  // reads them only once the person types.
  const { open, close } = markersFor(format, "", text[caret - 1], text[caret])[0]!;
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
