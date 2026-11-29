import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { type FormattingSpan, formattingSpans } from "@zeke/shared/messageMarkdown";

/**
 * The message box's formatting, as pure functions: given the text and the
 * selection, the text and selection after a format is turned on or off, a
 * link or an emoji is inserted; and which formats are on at the caret,
 * for the formatting row's pressed buttons. `message-composer.tsx` applies
 * the result to the text area (`replacementOf` says which characters
 * changed, so the browser's undo keeps working).
 *
 * The box stays plain text: formatting is the Markdown that
 * `messageMarkdown.ts` in `@zeke/shared` reads, and "on at the caret" is
 * decided from that parser's own spans (`formattingSpans`), so the row
 * never disagrees with how the message will look.
 *
 * - Bold is `**text**`, italics `_text_` (`*text*` when the selection is
 *   inside a word, where `_` would stay plain), strikethrough `~text~`,
 *   inline code `` `text` ``. On a selection that spans lines, each line
 *   is wrapped on its own, since a line of a list or a quote is read on
 *   its own. Spaces at the edges of a selection stay outside the markers:
 *   `** word**` would not be read as bold.
 * - A format that is on where the selection is (inside its markers, or
 *   with its markers selected too) is turned off by taking its markers
 *   away; whatever marker the text used (`*text*` or `_text_`).
 * - Quote, bulleted and numbered list prefix each line the selection
 *   touches with `> `, `- ` or `1. `, `2. `…, replacing another of the
 *   three; blank lines in a longer selection stay blank. When every line
 *   already has it, it is taken away.
 * - A code block puts three backticks on a line before and after the
 *   lines; inside one, it takes those lines away.
 * - A link is `[label](address)`, the selection being the label (the
 *   address when nothing is selected). A selection that cannot be a label
 *   (it holds a bracket or spans lines) stays, and the link goes after it.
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

const inlineMarkers: Record<Exclude<InlineFormat, "italic" | "code">, string> = {
  bold: "**",
  strike: "~",
};

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Where the line holding `position` starts. */
const lineStartOf = (text: string, position: number) => text.lastIndexOf("\n", position - 1) + 1;

/** Where the line holding `position` ends (its `\n`, or the end of the text). */
const lineEndOf = (text: string, position: number) => {
  const end = text.indexOf("\n", position);
  return end === -1 ? text.length : end;
};

/** Whether the selection lies inside `span`'s content, its markers selected or not. */
const spanHolds = (span: FormattingSpan, start: number, end: number) =>
  (span.contentStart <= start && end <= span.contentEnd) ||
  (span.openStart === start && end === span.closeEnd);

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

/** The markers that wrap `inside` as `format`, with what goes between them and `inside`. */
function markersFor(
  format: InlineFormat,
  inside: string,
  before: string | undefined,
  after: string | undefined,
) {
  if (format === "code") {
    // A run of backticks longer than any inside, with a space when the
    // text starts or ends with one, as `messageMarkdown.ts` reads them.
    const longestRun = Math.max(0, ...(inside.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longestRun + 1);
    const padStart = inside.startsWith("`") ? " " : "";
    const padEnd = inside.endsWith("`") ? " " : "";
    return { open: fence + padStart, close: padEnd + fence };
  }
  if (format === "italic") {
    // `_` is read only at the edge of a word.
    const marker = isWordCharacter(before) || isWordCharacter(after) ? "*" : "_";
    return { open: marker, close: marker };
  }
  return { open: inlineMarkers[format], close: inlineMarkers[format] };
}

function toggleInline(selection: TextSelection, format: InlineFormat): TextSelection {
  const on = spansHolding(selection).find((span) => span.kind === format);
  if (on !== undefined) {
    return withoutMarkers(selection, on);
  }
  const { text, selectionStart, selectionEnd } = selection;
  if (selectionStart === selectionEnd) {
    // Markers just added, with nothing typed between them yet, are taken
    // away again: the parser reads `****` as no bold at all.
    for (const marker of format === "italic" ? ["_", "*"] : [markersFor(format, "", "", "").open]) {
      const outerBefore = text[selectionStart - marker.length - 1];
      const outerAfter = text[selectionStart + marker.length];
      if (
        text.slice(selectionStart - marker.length, selectionStart) === marker &&
        text.slice(selectionStart, selectionStart + marker.length) === marker &&
        // Exactly these markers, not part of longer runs such as `****`.
        outerBefore !== marker[0] &&
        outerAfter !== marker[0]
      ) {
        return replaced(
          text,
          selectionStart - marker.length,
          selectionStart + marker.length,
          "",
          selectionStart - marker.length,
        );
      }
    }
    const { open, close } = markersFor(format, "", text[selectionStart - 1], text[selectionStart]);
    const caret = selectionStart + open.length;
    return replaced(text, selectionStart, selectionStart, open + close, caret);
  }

  // Each line on its own, spaces at its edges outside the markers.
  const selected = text.slice(selectionStart, selectionEnd);
  const wrapped = selected
    .split("\n")
    .map((line, index, lines) => {
      const leading = line.length - line.trimStart().length;
      const trailing = line.length - line.trimEnd().length;
      const inside = line.slice(leading, line.length - trailing);
      if (inside === "") {
        return line;
      }
      const before = index === 0 && leading === 0 ? text[selectionStart - 1] : " ";
      const after = index === lines.length - 1 && trailing === 0 ? text[selectionEnd] : " ";
      const { open, close } = markersFor(format, inside, before, after);
      return line.slice(0, leading) + open + inside + close + line.slice(line.length - trailing);
    })
    .join("\n");
  return replaced(
    text,
    selectionStart,
    selectionEnd,
    wrapped,
    selectionStart,
    selectionStart + wrapped.length,
  );
}

/** A line's quote or list prefix, if it has one. */
const linePrefix = /^(?:> ?$|> |- |\d{1,9}\. )/;

/** The prefix `format` gives the `index`th line it numbers. */
const prefixFor = (format: LineFormat, index: number) =>
  format === "quote" ? "> " : format === "bulleted-list" ? "- " : `${index + 1}. `;

/** Whether `line` already has `format`'s kind of prefix. */
const hasPrefix = (line: string, format: LineFormat) =>
  format === "quote"
    ? line === ">" || line.startsWith("> ")
    : format === "bulleted-list"
      ? line.startsWith("- ")
      : /^\d{1,9}\. /.test(line);

function toggleLines(selection: TextSelection, format: LineFormat): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  // A selection that ends at the start of a line does not touch that line.
  const lastPosition =
    selectionEnd > selectionStart && text[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const from = lineStartOf(text, selectionStart);
  const to = lineEndOf(text, lastPosition);
  const lines = text.slice(from, to).split("\n");
  const single = lines.length === 1;
  const touched = lines.filter((line) => single || line.trim() !== "");
  const turnOff = touched.length > 0 && touched.every((line) => hasPrefix(line, format));

  let numbered = 0;
  const edited = lines.map((line) => {
    if (!single && line.trim() === "") {
      return line;
    }
    const bare = line.replace(linePrefix, "");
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
    const bare = lines[0]!.replace(linePrefix, "");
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
    // Take away the fence lines, and the line break after the opening one
    // and before the closing one.
    const contentEnd = on.contentEnd;
    const hasClosing = on.closeEnd > contentEnd;
    const content = text.slice(on.contentStart, contentEnd);
    const removeTo = hasClosing ? on.closeEnd : contentEnd;
    const start = Math.max(selectionStart - (on.contentStart - on.openStart), on.openStart);
    const end = Math.min(
      Math.max(selectionEnd - (on.contentStart - on.openStart), on.openStart),
      on.openStart + content.length,
    );
    return replaced(text, on.openStart, removeTo, content, start, end);
  }

  // The fences go on lines of their own: a line break is added before the
  // opening one, and after the closing one, unless the text already has one.
  const before = selectionStart === 0 || text[selectionStart - 1] === "\n" ? "" : "\n";
  const after = selectionEnd === text.length || text[selectionEnd] === "\n" ? "" : "\n";
  const inside = text.slice(selectionStart, selectionEnd);
  const opening = `${before}\`\`\`\n`;
  const block = `${opening}${inside}\n\`\`\`${after}`;
  const contentStart = selectionStart + opening.length;
  return replaced(
    text,
    selectionStart,
    selectionEnd,
    block,
    contentStart,
    contentStart + inside.length,
  );
}

/**
 * The selection after a link to `address` is inserted (see the top of
 * this file): the caret goes after it. When the selection is inside a
 * link already, that link's address is replaced, its label kept.
 */
export function insertLink(selection: TextSelection, address: string): TextSelection {
  const { text, selectionStart, selectionEnd } = selection;
  const existing = spansHolding(selection).find((span) => span.kind === "link");
  if (existing !== undefined) {
    const label = text.slice(existing.contentStart, existing.contentEnd);
    const link = `[${label}](${address})`;
    return replaced(
      text,
      existing.openStart,
      existing.closeEnd,
      link,
      existing.openStart + link.length,
    );
  }
  const selected = text.slice(selectionStart, selectionEnd);
  if (/[[\]\n]/.test(selected)) {
    const link = ` [${address}](${address})`;
    return replaced(text, selectionEnd, selectionEnd, link, selectionEnd + link.length);
  }
  const link = `[${selected === "" ? address : selected}](${address})`;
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
