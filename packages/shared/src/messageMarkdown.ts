import { type MentionToken, tokenAt } from "./mentionTokens.ts";
import { safeLinkUrl } from "./messageLinks.ts";
import { topLevelDomains } from "./topLevelDomains.ts";

/**
 * Reads a message's text, which is Markdown stored exactly as typed, into a
 * small tree of plain objects that the desktop window's
 * `components/message-text.tsx` turns into React elements. It imports no
 * Effect, so the window bundles it as it is.
 *
 * It is also the one rule of where a mention token counts
 * ({@link countedMentions}): exactly where the window shows one, so the
 * server (`mentionClaims.ts`), the text box and the window never disagree.
 *
 * Message text is written by other people, so it is hostile. These
 * constructs are recognised: bold, italics, strikethrough, links, inline
 * code, code blocks, quotes, bulleted and numbered lists, and the mention
 * tokens of `mentionTokens.ts` (`<@id>`, `<!channel>`, `<!here>`), which
 * become mention pieces. Everything else, raw HTML, images, headings,
 * tables, nested lists and entities included, stays the plain characters
 * that were typed.
 *
 * Why our own parser and not a Markdown library: marked, markdown-it and
 * react-markdown/remark implement far more than these constructs,
 * raw HTML and images among them. We would have to switch those off, keep
 * them switched off across every upgrade, and add an HTML sanitizer behind
 * them. This parser never builds an HTML string: it returns plain objects,
 * and React's own escaping is the only way their text reaches the DOM.
 *
 * Hostile text must not be able to freeze the window either. The longest
 * message is 10,000 characters. Every search below either looks a position
 * up in a table built once per message or moves only forward, so the work
 * grows in step with the length of the text; there are no regular
 * expressions that can backtrack, and nesting is capped
 * ({@link maxEmphasisDepth}), so neither parsing nor rendering recurses
 * deeply.
 *
 * The syntax, deliberately small and close to Slack and GitHub:
 *
 * - A code block starts with a line that is three backticks, optionally
 *   followed straight away by one language word, which is ignored. It ends
 *   at the next line that is three backticks, or at the end of the text.
 *   Nothing inside is read.
 * - Inline code is text between two runs of the same number of backticks
 *   on one line, as in `` `code` `` or ``` `` a ` b `` ```. Nothing inside
 *   is read.
 * - A quote is a run of lines that each start with `> ` (or are just
 *   `>`); a bulleted list a run of lines that each start with `- `; a
 *   numbered list a run of lines that each start with a number of at most
 *   nine digits, `.` and a space (`1. `), numbered from the first one's
 *   number. The marker is not shown. Each line is read on its own, so
 *   emphasis does not cross from one line or item to the next; nothing
 *   nests (no list in a quote, no list in a list), and a line indented by
 *   a space or more stays plain text. A blank line, or any other line,
 *   ends the run.
 * - Bold is `*bold*`, as in Slack; `**bold**` and `***bold***` are bold
 *   too (people type them by habit). Italics is `_italic_`, the only
 *   italics marker; bold italics is the two nested, `*_both_*` or
 *   `_*both*_`. Strikethrough is `~strike~` or `~~strike~~`. A marker
 *   matches only the same marker, only at the edge of a word (so
 *   `snake_case_name`, `2*3*4` and `a~b~c` stay plain), and they may
 *   nest but not cross a blank line. (Until the first users came, `*x*`
 *   was italics and `***x***` bold italics; that meaning was changed once,
 *   on purpose. From now on add constructs; never change one.)
 * - `[label](url)` when the url passes `safeLinkUrl`; the label may hold
 *   bold, italics and code, but no link. A refused url leaves the whole
 *   `[label](url)` as typed. `![alt](url)` is a `!` followed by a link:
 *   there are no images.
 * - A bare `http://` or `https://` URL becomes a link, without trailing
 *   punctuation such as `.` `,` `!` `?` or an unbalanced `)`. It ends
 *   before a backslash that escapes punctuation, so the escape holds.
 * - A bare domain becomes a link to `https://` and the domain, read by
 *   {@link readBareDomain}: ASCII labels of letters, digits and hyphens
 *   joined by dots, at least two, the last one a top-level domain on
 *   IANA's list (`topLevelDomains.ts`) but those that read as file names
 *   ({@link fileLikeTopLevelDomains}), so `zeke.so` and
 *   `docs.zeke.so/billing` are links and `notes.md`, `v1.2.3` and `e.g.`
 *   are not. Never one that is part of a word, an email address or a path
 *   (after `@`, `/`, `\`, `.`, `:` or `-`, or before `@`), one with a
 *   port, nor in code or a link's label. A `/`, `?` or `#` right after
 *   it starts a path, which ends as a bare URL ends.
 * - A backslash before ASCII punctuation makes that character plain, so
 *   `\- not a list`, `\> not a quote` and `1\. not a list` stay lines of
 *   text.
 * - A mention token is a mention piece, except inside code and after a
 *   backslash (`\<!here>` is plain), and in a link that is refused (it
 *   stays as typed); what it shows (a name, `@channel`) is the renderer's
 *   to decide from what the message mentions. A `<` that starts no token
 *   is plain.
 *
 * Lines are kept: a single line break and the blank lines between
 * paragraphs stay in the text, except blank lines at the start or end of a
 * paragraph, where a code block's own spacing replaces them.
 */

/** A piece of a paragraph. */
export type MessageInline =
  | { kind: "text"; text: string }
  | { kind: "code"; code: string }
  | { kind: "bold"; children: MessageInline[] }
  | { kind: "italic"; children: MessageInline[] }
  | { kind: "strike"; children: MessageInline[] }
  /**
   * `url` is the normalised URL from `safeLinkUrl`. `bareDomain` marks a
   * bare domain (`zeke.so`), whose `url` is `https://` and the domain:
   * a writer that would not link it (Slack's) keeps it as text.
   */
  | { kind: "link"; url: string; children: MessageInline[]; bareDomain?: true }
  /** A mention token (`mentionTokens.ts`); the renderer decides what it shows. */
  | { kind: "mention"; mention: MentionToken };

/**
 * A paragraph; a code block, whose text is shown as typed; a quote, whose
 * lines are joined with `\n`; or a list, whose items are one line each.
 * A bulleted list's `start` is 1; a numbered list starts at its first
 * item's number.
 */
export type MessageBlock =
  | { kind: "paragraph"; children: MessageInline[] }
  | { kind: "code-block"; code: string }
  | { kind: "quote"; children: MessageInline[] }
  | { kind: "list"; ordered: boolean; start: number; items: MessageInline[][] };

/**
 * How many bold, italic and strikethrough markers may be open inside each other. Deeper
 * markers stay plain text, so hostile text cannot make rendering recurse
 * deeply.
 */
export const maxEmphasisDepth = 8;

/** A code block's opening line: three backticks and an optional language word. */
const fenceOpening = /^```[A-Za-z0-9_+#.-]*[ \t]*$/;
/** A code block's closing line. */
const fenceClosing = /^```[ \t]*$/;

/** The characters a backslash makes plain: ASCII punctuation, as in CommonMark. */
const escapable = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/** Characters that may start something other than plain text. */
const special = new Set(["\\", "`", "*", "_", "~", "[", "h", "H", "<"]);

/** Characters dropped from the end of a bare URL, as GitHub does. */
const trailingPunctuation = new Set([".", ",", ":", ";", "!", "?", "'", '"', "*", "_", "~"]);

const isWhitespace = (character: string) => /\s/.test(character);
/**
 * A letter or a digit: what the parser counts as part of a word, where a
 * marker such as `_` or `*` is not read. The text box's formatting row
 * goes by it too, so it never writes a marker inside a word.
 */
export const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);
/**
 * Top-level domains on IANA's list that read as file names, which a bare
 * domain never ends in, so `notes.md` and `build.zip` stay text.
 */
export const fileLikeTopLevelDomains: ReadonlySet<string> = new Set([
  "zip",
  "mov",
  "md",
  "py",
  "sh",
  "rs",
  "pl",
]);

let linkedTopLevelDomains: ReadonlySet<string> | undefined;

/**
 * Whether a bare domain may end in `label`: on IANA's list and not
 * {@link fileLikeTopLevelDomains}, in any case. The set is built on first
 * use.
 */
export function isLinkedTopLevelDomain(label: string): boolean {
  linkedTopLevelDomains ??= new Set(
    topLevelDomains.filter((domain) => !fileLikeTopLevelDomains.has(domain)),
  );
  return linkedTopLevelDomains.has(label.toLowerCase());
}

/** An ASCII letter or digit: what a domain's label starts with. */
const isAsciiAlphanumeric = (character: string | undefined) => {
  const code = character?.charCodeAt(0) ?? 0;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};
/** A character of a domain: an ASCII letter, a digit, a hyphen or a dot. */
const isDomainCharacter = (character: string | undefined) =>
  character === "." || character === "-" || isAsciiAlphanumeric(character);
/**
 * Characters after which no bare domain starts: it would be part of an
 * email address (`@`), a path (`/`, `\`), a longer name (`.`, `-`) or
 * another URL (`:`).
 */
const beforeNoDomain = new Set(["@", "/", "\\", ".", ":", "-"]);
/** The longest domain, and the longest label of one, as DNS allows. */
const domainMaxLength = 253;
const labelMaxLength = 63;

/** Where a URL, bare or in `(url)`, cannot continue. */
const endsUrl = (character: string) => /[\s\p{Cc}\p{Cf}]/u.test(character);
/** Where a bare URL cannot continue, besides {@link endsUrl}. */
const endsBareUrl = (character: string) =>
  endsUrl(character) || character === "<" || character === ">" || character === "`";

/** A mention token that counts, and where it is in the text. */
export interface CountedMention {
  readonly token: MentionToken;
  /** Where the token starts and ends (exclusive), with line breaks read as `\n`. */
  readonly start: number;
  readonly end: number;
}

/**
 * Where one piece of formatting is in the text, for the text box's
 * formatting row (`renderer/lib/textFormatting.ts`): which formats are on
 * at the caret, and which markers to take away when one is turned off.
 * Offsets read every line break (`\r\n`, `\r`) as `\n`; the end of each
 * range is exclusive.
 *
 * - Bold, italics, strikethrough, inline code and links: the opening
 *   marker is `[openStart, contentStart)`, the closing one
 *   `[contentEnd, closeEnd)`; for a link that is `](url)`.
 * - A code block: the opening fence's line, then the content, then the
 *   closing fence's line, if there is one.
 * - A quote or a list: its lines, from the first line's start to the last
 *   line's end; content and markers are the whole range.
 */
export interface FormattingSpan {
  readonly kind:
    | "bold"
    | "italic"
    | "strike"
    | "code"
    | "link"
    | "code-block"
    | "quote"
    | "bulleted-list"
    | "numbered-list";
  readonly openStart: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly closeEnd: number;
}

/** Reads a message's text into blocks. See the top of this file. */
export function parseMessage(text: string): MessageBlock[] {
  return parse(text).blocks;
}

/**
 * Every piece of formatting {@link parseMessage} reads in `text`, with
 * where it is (see {@link FormattingSpan}), in no particular order. Bare
 * URLs and bare domains have no markers, so they have no span.
 */
export function formattingSpans(text: string): ReadonlyArray<FormattingSpan> {
  return parse(text).spans;
}

/**
 * The blocks of `text`, as {@link parseMessage} reads them, each with
 * whether one blank line or more comes before it in the text, for a
 * place that writes the blocks out as plain text (`plainMessageText`).
 */
export function blocksWithSpacing(
  text: string,
): ReadonlyArray<{ readonly block: MessageBlock; readonly afterBlankLine: boolean }> {
  const { blocks, blockLines, lines } = parse(text);
  return blocks.map((block, index) => {
    const previous = blockLines[index - 1];
    const current = blockLines[index]!;
    let afterBlankLine = false;
    if (previous !== undefined) {
      for (let line = previous.last + 1; line < current.first; line += 1) {
        afterBlankLine ||= lines[line]!.trim() === "";
      }
    }
    return { block, afterBlankLine };
  });
}

/**
 * The mention tokens of `text` that count, in order: those {@link parseMessage}
 * reads as mention pieces, never one in code, after a backslash or in a
 * refused link. Offsets read every line break (`\r\n`, `\r`) as `\n`.
 */
export function countedMentions(text: string): ReadonlyArray<CountedMention> {
  return parse(text).mentions;
}

function parse(text: string) {
  const source = text.replace(/\r\n?/g, "\n");
  const tables = buildTables(source);
  const lines = source.split("\n");
  const blocks: MessageBlock[] = [];

  /** Where each line starts in `source`. */
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  let paragraphStart = 0;
  let index = 0;
  while (index < lines.length) {
    if (!fenceOpening.test(lines[index]!)) {
      index += 1;
      continue;
    }
    addLines(blocks, tables, lines, lineStarts, paragraphStart, index);
    let end = index + 1;
    while (end < lines.length && !fenceClosing.test(lines[end]!)) {
      end += 1;
    }
    blocks.push({ kind: "code-block", code: lines.slice(index + 1, end).join("\n") });
    tables.blockLines.push({ first: index, last: Math.min(end, lines.length - 1) });
    const contentStart = Math.min(lineStarts[index]! + lines[index]!.length + 1, source.length);
    const contentEnd =
      end > index + 1 ? lineStarts[end - 1]! + lines[end - 1]!.length : contentStart;
    tables.spans.push({
      kind: "code-block",
      openStart: lineStarts[index]!,
      contentStart,
      contentEnd,
      closeEnd: end < lines.length ? lineStarts[end]! + lines[end]!.length : source.length,
    });
    index = end + 1;
    paragraphStart = index;
  }
  addLines(blocks, tables, lines, lineStarts, paragraphStart, lines.length);
  return {
    blocks,
    mentions: tables.mentions,
    spans: tables.spans,
    blockLines: tables.blockLines,
    lines,
  };
}

/**
 * What a line starts, when it starts a quote's or a list's line: its
 * kind, how many characters the marker takes, and a numbered item's
 * number.
 */
export type LineMarker =
  | { readonly kind: "quote" | "bullet"; readonly length: number }
  | { readonly kind: "number"; readonly length: number; readonly number: number };

/** A numbered list item's marker: at most nine digits, `.`, a space. */
const numberMarker = /^(\d{1,9})\. /;

/**
 * The marker at the start of `line`, or `undefined` for any other line:
 * `> ` or a lone `>` for a quote, `- ` for a bullet, `1. ` for a number.
 * The text box's formatting row reads lines with it too, so it never
 * disagrees with how a message shows.
 */
export function lineMarker(line: string): LineMarker | undefined {
  if (line === ">" || line.startsWith("> ")) {
    return { kind: "quote", length: Math.min(line.length, 2) };
  }
  if (line.startsWith("- ")) {
    return { kind: "bullet", length: 2 };
  }
  const numbered = numberMarker.exec(line);
  if (numbered !== null) {
    return { kind: "number", length: numbered[0].length, number: Number(numbered[1]) };
  }
  return undefined;
}

/**
 * Adds the blocks of lines `first` to `end` (exclusive), which hold no
 * code block: each run of quote lines, or of list items of one kind,
 * becomes its own block, and the lines between them paragraphs.
 */
function addLines(
  blocks: MessageBlock[],
  tables: Tables,
  lines: string[],
  lineStarts: number[],
  first: number,
  end: number,
) {
  let paragraphStart = first;
  let line = first;
  while (line < end) {
    const marker = lineMarker(lines[line]!);
    if (marker === undefined) {
      line += 1;
      continue;
    }
    addParagraph(blocks, tables, lines, lineStarts, paragraphStart, line);
    let runEnd = line;
    const pieces: MessageInline[][] = [];
    while (runEnd < end) {
      const next = lineMarker(lines[runEnd]!);
      if (next?.kind !== marker.kind) {
        break;
      }
      const from = lineStarts[runEnd]! + next.length;
      const to = lineStarts[runEnd]! + lines[runEnd]!.length;
      pieces.push(parseInlines(tables, from, to, true));
      runEnd += 1;
    }
    const runStart = lineStarts[line]!;
    const runEndOffset = lineStarts[runEnd - 1]! + lines[runEnd - 1]!.length;
    tables.spans.push({
      kind:
        marker.kind === "quote"
          ? "quote"
          : marker.kind === "bullet"
            ? "bulleted-list"
            : "numbered-list",
      openStart: runStart,
      contentStart: runStart,
      contentEnd: runEndOffset,
      closeEnd: runEndOffset,
    });
    tables.blockLines.push({ first: line, last: runEnd - 1 });
    if (marker.kind === "quote") {
      const children: MessageInline[] = [];
      pieces.forEach((piece, index) => {
        if (index > 0) {
          appendText(children, "\n");
        }
        appendAll(children, piece);
      });
      blocks.push({ kind: "quote", children });
    } else {
      blocks.push({
        kind: "list",
        ordered: marker.kind === "number",
        start: marker.kind === "number" ? marker.number : 1,
        items: pieces,
      });
    }
    line = runEnd;
    paragraphStart = runEnd;
  }
  addParagraph(blocks, tables, lines, lineStarts, paragraphStart, end);
}

/**
 * Adds the paragraph made of lines `first` to `end` (exclusive), if any of
 * them holds more than whitespace. Each group of lines between blank lines
 * is read on its own, so nothing crosses a blank line, and the line breaks
 * between groups are kept as text.
 */
function addParagraph(
  blocks: MessageBlock[],
  tables: Tables,
  lines: string[],
  lineStarts: number[],
  first: number,
  end: number,
) {
  const isBlank = (line: number) => lines[line]!.trim() === "";
  let start = first;
  let stop = end;
  while (start < stop && isBlank(start)) {
    start += 1;
  }
  while (stop > start && isBlank(stop - 1)) {
    stop -= 1;
  }
  // `first` is past the last line when a code block runs to the end.
  if (start >= stop) {
    return;
  }

  const children: MessageInline[] = [];
  let line = start;
  while (line < stop) {
    let groupEnd = line;
    while (groupEnd < stop && !isBlank(groupEnd)) {
      groupEnd += 1;
    }
    const from = lineStarts[line]!;
    const to = lineStarts[groupEnd - 1]! + lines[groupEnd - 1]!.length;
    appendAll(children, parseInlines(tables, from, to, true));

    let next = groupEnd;
    while (next < stop && isBlank(next)) {
      next += 1;
    }
    if (next < stop) {
      // One line break ends the group's last line, one more for each blank line.
      appendText(children, "\n".repeat(next - groupEnd + 1));
    }
    line = next;
  }
  blocks.push({ kind: "paragraph", children });
  tables.blockLines.push({ first: start, last: stop - 1 });
}

/**
 * Lookup tables built once per message, so no search has to walk the text
 * again: for each position, where the next character of a kind is (or the
 * text's length when there is none), and the runs of backticks.
 *
 * All of it is read-only except each backtick run list's `searchedUpTo`, a
 * cursor that only moves forward. That is correct because the parser asks
 * for closing backticks at ever later positions, in one pass over the
 * text, so a run left behind is never needed again; it is what keeps
 * text full of backticks linear.
 */
type Tables = {
  source: string;
  nextNewline: Int32Array;
  nextOpenBracket: Int32Array;
  nextCloseBracket: Int32Array;
  nextOpenParenthesis: Int32Array;
  nextCloseParenthesis: Int32Array;
  nextUrlEnd: Int32Array;
  /**
   * Every run of backticks, by its length: where each run starts, in order,
   * and `searchedUpTo`, the forward-only cursor: how many of those runs the
   * searches so far have moved past.
   */
  backtickRuns: Map<number, { starts: number[]; searchedUpTo: number }>;
  /** Every mention piece read, in order, with where it is: {@link countedMentions}. */
  mentions: CountedMention[];
  /** Every piece of formatting read, with where it is: {@link formattingSpans}. */
  spans: FormattingSpan[];
  /** The first and last line of each block, in the order of the blocks. */
  blockLines: Array<{ first: number; last: number }>;
};

function buildTables(source: string): Tables {
  const length = source.length;
  const table = () => new Int32Array(length + 1).fill(length);
  const tables: Tables = {
    source,
    nextNewline: table(),
    nextOpenBracket: table(),
    nextCloseBracket: table(),
    nextOpenParenthesis: table(),
    nextCloseParenthesis: table(),
    nextUrlEnd: table(),
    backtickRuns: new Map(),
    mentions: [],
    spans: [],
    blockLines: [],
  };
  for (let index = length - 1; index >= 0; index -= 1) {
    const character = source[index]!;
    const after = index + 1;
    tables.nextNewline[index] = character === "\n" ? index : tables.nextNewline[after]!;
    tables.nextOpenBracket[index] = character === "[" ? index : tables.nextOpenBracket[after]!;
    tables.nextCloseBracket[index] = character === "]" ? index : tables.nextCloseBracket[after]!;
    tables.nextOpenParenthesis[index] =
      character === "(" ? index : tables.nextOpenParenthesis[after]!;
    tables.nextCloseParenthesis[index] =
      character === ")" ? index : tables.nextCloseParenthesis[after]!;
    tables.nextUrlEnd[index] = endsUrl(character) ? index : tables.nextUrlEnd[after]!;
  }

  let index = 0;
  while (index < length) {
    if (source[index] !== "`") {
      index += 1;
      continue;
    }
    const start = index;
    while (index < length && source[index] === "`") {
      index += 1;
    }
    const runLength = index - start;
    const runs = tables.backtickRuns.get(runLength);
    if (runs === undefined) {
      tables.backtickRuns.set(runLength, { starts: [start], searchedUpTo: 0 });
    } else {
      runs.starts.push(start);
    }
  }
  return tables;
}

/**
 * A step between reading the text and building the tree: plain text, a
 * finished piece, or a run of `*` or `_` that may open or close emphasis.
 */
type Token =
  | { kind: "text"; text: string }
  | { kind: "piece"; piece: MessageInline }
  | { kind: "marker"; text: string; start: number; canOpen: boolean; canClose: boolean };

/**
 * Reads `source` from `from` to `to` (exclusive) into inline pieces. Links
 * are read only when `allowLinks`: a link's label is read with it off, so
 * this calls itself at most one level deep.
 */
function parseInlines(
  tables: Tables,
  from: number,
  to: number,
  allowLinks: boolean,
): MessageInline[] {
  const { source } = tables;
  const tokens: Token[] = [];
  /** Whether a bare domain may start at `at` here: never in a link's label. */
  const domainAt = (at: number) => allowLinks && startsDomain(source, at, from);

  let index = from;
  while (index < to) {
    const character = source[index]!;

    if (!special.has(character) && !domainAt(index)) {
      let end = index + 1;
      while (end < to && !special.has(source[end]!) && !domainAt(end)) {
        end += 1;
      }
      appendText(tokens, source.slice(index, end));
      index = end;
      continue;
    }

    if (character === "\\") {
      const next = source[index + 1];
      if (index + 1 < to && next !== undefined && escapable.has(next)) {
        appendText(tokens, next);
        index += 2;
      } else {
        appendText(tokens, "\\");
        index += 1;
      }
      continue;
    }

    if (character === "`") {
      let runEnd = index;
      while (runEnd < to && source[runEnd] === "`") {
        runEnd += 1;
      }
      const runLength = runEnd - index;
      const closing = findClosingBackticks(tables, index, runLength, to);
      if (closing === undefined) {
        appendText(tokens, source.slice(index, runEnd));
        index = runEnd;
      } else {
        tokens.push({
          kind: "piece",
          piece: { kind: "code", code: codeSpanText(source.slice(runEnd, closing)) },
        });
        tables.spans.push({
          kind: "code",
          openStart: index,
          contentStart: runEnd,
          contentEnd: closing,
          closeEnd: closing + runLength,
        });
        index = closing + runLength;
      }
      continue;
    }

    if (character === "*" || character === "_" || character === "~") {
      let runEnd = index;
      while (runEnd < to && source[runEnd] === character) {
        runEnd += 1;
      }
      const marker = readMarker(source, index, runEnd, from, to);
      if (marker === undefined) {
        appendText(tokens, source.slice(index, runEnd));
      } else {
        tokens.push(marker);
      }
      index = runEnd;
      continue;
    }

    if (character === "[") {
      const link = allowLinks ? readLink(tables, index, to) : undefined;
      if (link === undefined) {
        appendText(tokens, "[");
        index += 1;
      } else if (link.url === undefined) {
        // A refused url: the whole `[label](url)` stays as typed.
        appendText(tokens, source.slice(index, link.end));
        index = link.end;
      } else {
        const children = parseInlines(tables, index + 1, link.labelEnd, false);
        tokens.push({ kind: "piece", piece: { kind: "link", url: link.url, children } });
        tables.spans.push({
          kind: "link",
          openStart: index,
          contentStart: index + 1,
          contentEnd: link.labelEnd,
          closeEnd: link.end,
        });
        index = link.end;
      }
      continue;
    }

    if (character === "<") {
      // `tokenAt` looks a bounded number of characters ahead.
      const found = tokenAt(source, index);
      if (found === undefined || found.end > to) {
        appendText(tokens, "<");
        index += 1;
      } else {
        tokens.push({ kind: "piece", piece: { kind: "mention", mention: found.token } });
        tables.mentions.push({ token: found.token, start: index, end: found.end });
        index = found.end;
      }
      continue;
    }

    // "h" or "H": perhaps a bare URL; or the start of a bare domain.
    const url =
      allowLinks && (character === "h" || character === "H")
        ? readBareUrl(source, index, from, to)
        : undefined;
    const domain =
      url === undefined && domainAt(index) ? readBareDomain(source, index, to) : undefined;
    const bare = url ?? domain;
    if (bare === undefined) {
      appendText(tokens, character);
      index += 1;
    } else {
      const typed = source.slice(index, bare.end);
      if (bare.url === undefined) {
        appendText(tokens, typed);
      } else {
        const children: MessageInline[] = [{ kind: "text", text: typed }];
        tokens.push({
          kind: "piece",
          piece:
            domain === undefined
              ? { kind: "link", url: bare.url, children }
              : { kind: "link", url: bare.url, children, bareDomain: true },
        });
      }
      index = bare.end;
    }
  }

  return buildInlines(tokens, tables.spans);
}

/**
 * Where the backticks that close a code span of `runLength` backticks
 * starting at `start` begin: the next run of exactly that length on the
 * same line, before `to`. `undefined` when there is none.
 */
function findClosingBackticks(
  tables: Tables,
  start: number,
  runLength: number,
  to: number,
): number | undefined {
  const runs = tables.backtickRuns.get(runLength);
  if (runs === undefined) {
    return undefined;
  }
  while (
    runs.searchedUpTo < runs.starts.length &&
    runs.starts[runs.searchedUpTo]! < start + runLength
  ) {
    runs.searchedUpTo += 1;
  }
  const closing = runs.starts[runs.searchedUpTo];
  const limit = Math.min(tables.nextNewline[start]!, to);
  if (closing === undefined || closing + runLength > limit) {
    return undefined;
  }
  return closing;
}

/**
 * A code span's text. As in CommonMark, one space is dropped from each end
 * when both ends have one, so `` ` `a` ` `` can show backticks at its edges.
 */
function codeSpanText(text: string) {
  if (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "") {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * The run of `*`, `_` or `~` from `start` to `end` as a marker, or
 * `undefined` when it can only be plain text. `*`, `**` and `***` are
 * markers, `_`, and `~` and `~~`; a longer run is plain. A marker can open
 * when a non-space follows it and close when a non-space comes before it,
 * and each also needs the edge of a word on its outer side, so
 * `snake_case_name`, `2*3*4` and `a~b~c` stay plain.
 */
function readMarker(
  source: string,
  start: number,
  end: number,
  from: number,
  to: number,
): Token | undefined {
  const text = source.slice(start, end);
  const longest = text[0] === "*" ? 3 : text[0] === "~" ? 2 : 1;
  if (text.length > longest) {
    return undefined;
  }
  const before = start > from ? source[start - 1]! : " ";
  const after = end < to ? source[end]! : " ";
  let canOpen = !isWhitespace(after);
  let canClose = !isWhitespace(before);
  canOpen = canOpen && !isWordCharacter(before);
  canClose = canClose && !isWordCharacter(after);
  if (!canOpen && !canClose) {
    return undefined;
  }
  return { kind: "marker", text, start, canOpen, canClose };
}

/**
 * Reads `[label](url)` starting at the `[` at `start`. `undefined` when the
 * text there is not shaped like a link, so the `[` is plain and reading
 * goes on after it. Otherwise where the label ends, where the whole link
 * ends, and the url from `safeLinkUrl`, which is `undefined` when the url
 * is refused.
 *
 * The label is on one line and holds no other bracket. The url holds no
 * whitespace and ends at the first `)`, or at the second when an `(` comes
 * before the first, so `[x](https://en.wikipedia.org/wiki/Foo_(bar))`
 * works.
 */
function readLink(
  tables: Tables,
  start: number,
  to: number,
): { labelEnd: number; end: number; url: string | undefined } | undefined {
  const { source } = tables;
  const labelEnd = tables.nextCloseBracket[start + 1]!;
  if (
    labelEnd + 1 >= to ||
    labelEnd === start + 1 ||
    tables.nextOpenBracket[start + 1]! < labelEnd ||
    tables.nextNewline[start + 1]! < labelEnd ||
    source[labelEnd - 1] === "\\" ||
    source[labelEnd + 1] !== "("
  ) {
    return undefined;
  }
  const urlStart = labelEnd + 2;
  const urlLimit = Math.min(tables.nextUrlEnd[urlStart]!, to);
  let urlEnd = tables.nextCloseParenthesis[urlStart]!;
  if (urlEnd < urlLimit && tables.nextOpenParenthesis[urlStart]! < urlEnd) {
    urlEnd = tables.nextCloseParenthesis[urlEnd + 1]!;
  }
  if (urlEnd >= urlLimit) {
    return undefined;
  }
  return { labelEnd, end: urlEnd + 1, url: safeLinkUrl(source.slice(urlStart, urlEnd)) };
}

/**
 * Reads a bare `http://` or `https://` URL starting at `start`. `undefined`
 * when there is none there; it must not follow a letter or digit, so
 * `xhttp://` is plain. Otherwise where the URL ends, after trailing
 * punctuation is dropped, and the url from `safeLinkUrl`, which is
 * `undefined` when it is refused.
 */
function readBareUrl(
  source: string,
  start: number,
  from: number,
  to: number,
): { end: number; url: string | undefined } | undefined {
  if (start > from && isWordCharacter(source[start - 1])) {
    return undefined;
  }
  const scheme = source.slice(start, start + 8).toLowerCase();
  if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
    return undefined;
  }

  const end = bareUrlEnd(source, start, start, to);
  if (end <= start) {
    return undefined;
  }
  return { end, url: safeLinkUrl(source.slice(start, end)) };
}

/**
 * Where a bare URL that starts at `start` ends: before whitespace, `<`,
 * `>`, a backtick or a backslash that escapes punctuation, then without
 * trailing punctuation and unbalanced `)`, but never before `keep`.
 */
function bareUrlEnd(source: string, start: number, keep: number, to: number): number {
  let end = start;
  let open = 0;
  let close = 0;
  while (end < to && !endsBareUrl(source[end]!)) {
    // A backslash before punctuation is an escape, not part of the URL
    // (`safeLinkUrl` refuses every URL with a backslash anyway), so
    // `https://a.example/\<!here>` keeps its `<` plain.
    if (source[end] === "\\" && end + 1 < to && escapable.has(source[end + 1]!)) {
      break;
    }
    if (source[end] === "(") {
      open += 1;
    } else if (source[end] === ")") {
      close += 1;
    }
    end += 1;
  }
  while (end > keep) {
    const last = source[end - 1]!;
    if (trailingPunctuation.has(last)) {
      end -= 1;
    } else if (last === ")" && close > open) {
      close -= 1;
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

/**
 * Whether a bare domain may start at `at`: an ASCII letter or digit that
 * follows no letter, digit or {@link beforeNoDomain} character, nor a `_`
 * inside a word (`my_lib.so`; an italics marker such as `_zeke.so_` is
 * fine). Only the first character of a run of domain characters can
 * start one, so each run is read once.
 */
function startsDomain(source: string, at: number, from: number): boolean {
  if (!isAsciiAlphanumeric(source[at])) {
    return false;
  }
  if (at === from) {
    return true;
  }
  const before = source[at - 1]!;
  if (isWordCharacter(before) || beforeNoDomain.has(before)) {
    return false;
  }
  return !(before === "_" && at - 2 >= from && isWordCharacter(source[at - 2]));
}

/**
 * Reads a bare domain starting at `start`, where {@link startsDomain}
 * says one may start. `undefined` when there is none (see the top of this
 * file); otherwise where it ends, with its path if one follows, and the
 * url from `safeLinkUrl` of `https://` and the text.
 */
function readBareDomain(
  source: string,
  start: number,
  to: number,
): { end: number; url: string | undefined } | undefined {
  let scanned = start;
  while (scanned < to && isDomainCharacter(source[scanned])) {
    scanned += 1;
  }
  // A sentence's full stop is not the domain's: `see zeke.so.`
  let hostEnd = scanned;
  while (hostEnd > start && source[hostEnd - 1] === ".") {
    hostEnd -= 1;
  }
  if (hostEnd - start > domainMaxLength) {
    return undefined;
  }
  const labels = source.slice(start, hostEnd).split(".");
  if (
    labels.length < 2 ||
    !labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= labelMaxLength &&
        !label.startsWith("-") &&
        !label.endsWith("-"),
    ) ||
    !isLinkedTopLevelDomain(labels.at(-1)!)
  ) {
    return undefined;
  }
  // Not part of a longer word or name, an email address (`zeke.so@x`) or
  // a host with a port (`zeke.so:8080`).
  const after = scanned < to ? source[scanned] : undefined;
  if (
    isWordCharacter(after) ||
    after === "@" ||
    (after === "_" && scanned + 1 < to && isWordCharacter(source[scanned + 1])) ||
    (after === ":" && scanned + 1 < to && /[0-9]/.test(source[scanned + 1]!))
  ) {
    return undefined;
  }
  let end = hostEnd;
  if (hostEnd === scanned && (after === "/" || after === "?" || after === "#")) {
    end = bareUrlEnd(source, start, hostEnd, to);
  }
  return { end, url: safeLinkUrl(`https://${source.slice(start, end)}`) };
}

/**
 * Pairs the markers and builds the pieces. A closing marker matches the
 * nearest open marker of the same text; markers of other kinds opened
 * after that one are left unclosed inside it, and stay plain, so pairs
 * never cross. One stack per kind keeps each step short: every marker is
 * pushed and removed at most once.
 */
function buildInlines(tokens: Token[], spans: FormattingSpan[]): MessageInline[] {
  const partner = new Map<number, number>();
  const openByKind = new Map<string, number[]>();
  tokens.forEach((token, index) => {
    if (token.kind !== "marker") {
      return;
    }
    const sameKind = openByKind.get(token.text) ?? [];
    openByKind.set(token.text, sameKind);
    const opening = sameKind.at(-1);
    if (token.canClose && opening !== undefined) {
      sameKind.pop();
      partner.set(opening, index);
      partner.set(index, opening);
      for (const [text, open] of openByKind) {
        while (text !== token.text && open.length > 0 && open.at(-1)! > opening) {
          open.pop();
        }
      }
    } else if (token.canOpen) {
      sameKind.push(index);
    }
  });

  // Built with a stack of open markers rather than by recursion, and no
  // deeper than maxEmphasisDepth: a pair beyond it stays plain text.
  const root: MessageInline[] = [];
  const open: { text: string; start: number; children: MessageInline[] }[] = [];
  const opened = new Set<number>();
  const current = () => open.at(-1)?.children ?? root;
  tokens.forEach((token, index) => {
    if (token.kind === "text") {
      appendText(current(), token.text);
      return;
    }
    if (token.kind === "piece") {
      current().push(token.piece);
      return;
    }
    const other = partner.get(index);
    if (other !== undefined && other > index && open.length < maxEmphasisDepth) {
      opened.add(index);
      open.push({ text: token.text, start: token.start, children: [] });
    } else if (other !== undefined && other < index && opened.has(other)) {
      const finished = open.pop()!;
      current().push(emphasis(finished.text, finished.children));
      spans.push(emphasisSpan(finished.text, finished.start, token.start));
    } else {
      appendText(current(), token.text);
    }
  });
  return root;
}

/** What a pair of `marker` makes: a run of `*` bold, `_` italics, `~` strikethrough. */
const emphasisKind = (marker: string) =>
  marker.startsWith("*") ? "bold" : marker === "_" ? "italic" : "strike";

/** The span of a pair of `marker` opening at `open` and closing at `close`. */
function emphasisSpan(marker: string, open: number, close: number): FormattingSpan {
  return {
    kind: emphasisKind(marker),
    openStart: open,
    contentStart: open + marker.length,
    contentEnd: close,
    closeEnd: close + marker.length,
  };
}

function emphasis(marker: string, children: MessageInline[]): MessageInline {
  return { kind: emphasisKind(marker), children };
}

/**
 * Adds text to a list of pieces or tokens, joining it to the text before
 * it so the tree stays small.
 */
function appendText(list: Array<MessageInline | Token>, text: string) {
  const last = list.at(-1);
  if (last?.kind === "text") {
    last.text += text;
  } else {
    list.push({ kind: "text", text });
  }
}

function appendAll(children: MessageInline[], more: MessageInline[]) {
  for (const piece of more) {
    if (piece.kind === "text") {
      appendText(children, piece.text);
    } else {
      children.push(piece);
    }
  }
}
