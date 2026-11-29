import { type MentionToken, tokenAt } from "./mentionTokens.ts";
import { safeLinkUrl } from "./messageLinks.ts";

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
 * Message text is written by other people, so it is hostile. Six
 * constructs are recognised: bold, italics, links, inline code, code
 * blocks, and the mention tokens of `mentionTokens.ts` (`<@id>`,
 * `<!channel>`, `<!here>`), which become mention pieces. Everything
 * else, raw HTML, images, headings, lists, tables and entities included,
 * stays the plain characters that were typed.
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
 * - `**bold**`, `*italic*`, `***both***` and `_italic_`. A marker matches
 *   only the same marker, `_` only at the edge of a word (so
 *   `snake_case_name` stays plain), and they may nest but not cross a
 *   blank line.
 * - `[label](url)` when the url passes `safeLinkUrl`; the label may hold
 *   bold, italics and code, but no link. A refused url leaves the whole
 *   `[label](url)` as typed. `![alt](url)` is a `!` followed by a link:
 *   there are no images.
 * - A bare `http://` or `https://` URL becomes a link, without trailing
 *   punctuation such as `.` `,` `!` `?` or an unbalanced `)`.
 * - A backslash before ASCII punctuation makes that character plain.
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
  /** `url` is the normalised URL from `safeLinkUrl`. */
  | { kind: "link"; url: string; children: MessageInline[] }
  /** A mention token (`mentionTokens.ts`); the renderer decides what it shows. */
  | { kind: "mention"; mention: MentionToken };

/** A paragraph, or a code block whose text is shown as typed. */
export type MessageBlock =
  { kind: "paragraph"; children: MessageInline[] } | { kind: "code-block"; code: string };

/**
 * How many bold and italic markers may be open inside each other. Deeper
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
const special = new Set(["\\", "`", "*", "_", "[", "h", "H", "<"]);

/** Characters dropped from the end of a bare URL, as GitHub does. */
const trailingPunctuation = new Set([".", ",", ":", ";", "!", "?", "'", '"', "*", "_", "~"]);

const isWhitespace = (character: string) => /\s/.test(character);
const isWordCharacter = (character: string) => /[\p{L}\p{N}]/u.test(character);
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

/** Reads a message's text into blocks. See the top of this file. */
export function parseMessage(text: string): MessageBlock[] {
  return parse(text).blocks;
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
    addParagraph(blocks, tables, lines, lineStarts, paragraphStart, index);
    let end = index + 1;
    while (end < lines.length && !fenceClosing.test(lines[end]!)) {
      end += 1;
    }
    blocks.push({ kind: "code-block", code: lines.slice(index + 1, end).join("\n") });
    index = end + 1;
    paragraphStart = index;
  }
  addParagraph(blocks, tables, lines, lineStarts, paragraphStart, lines.length);
  return { blocks, mentions: tables.mentions };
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
  | { kind: "marker"; text: string; canOpen: boolean; canClose: boolean };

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

  let index = from;
  while (index < to) {
    const character = source[index]!;

    if (!special.has(character)) {
      let end = index + 1;
      while (end < to && !special.has(source[end]!)) {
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
        index = closing + runLength;
      }
      continue;
    }

    if (character === "*" || character === "_") {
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

    // "h" or "H": perhaps a bare URL.
    const bare = allowLinks ? readBareUrl(source, index, from, to) : undefined;
    if (bare === undefined) {
      appendText(tokens, character);
      index += 1;
    } else {
      const typed = source.slice(index, bare.end);
      if (bare.url === undefined) {
        appendText(tokens, typed);
      } else {
        tokens.push({
          kind: "piece",
          piece: { kind: "link", url: bare.url, children: [{ kind: "text", text: typed }] },
        });
      }
      index = bare.end;
    }
  }

  return buildInlines(tokens);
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
 * The run of `*` or `_` from `start` to `end` as a marker, or `undefined`
 * when it can only be plain text. `*`, `**` and `***` are markers, and `_`;
 * a longer run is plain. A marker can open when a non-space follows it and
 * close when a non-space comes before it; `_` also needs the edge of a
 * word on its outer side, so `snake_case_name` stays plain.
 */
function readMarker(
  source: string,
  start: number,
  end: number,
  from: number,
  to: number,
): Token | undefined {
  const text = source.slice(start, end);
  const isUnderscore = text[0] === "_";
  if (text.length > (isUnderscore ? 1 : 3)) {
    return undefined;
  }
  const before = start > from ? source[start - 1]! : " ";
  const after = end < to ? source[end]! : " ";
  let canOpen = !isWhitespace(after);
  let canClose = !isWhitespace(before);
  if (isUnderscore) {
    canOpen = canOpen && !isWordCharacter(before);
    canClose = canClose && !isWordCharacter(after);
  }
  if (!canOpen && !canClose) {
    return undefined;
  }
  return { kind: "marker", text, canOpen, canClose };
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
  if (start > from && isWordCharacter(source[start - 1]!)) {
    return undefined;
  }
  const scheme = source.slice(start, start + 8).toLowerCase();
  if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
    return undefined;
  }

  let end = start;
  let open = 0;
  let close = 0;
  while (end < to && !endsBareUrl(source[end]!)) {
    if (source[end] === "(") {
      open += 1;
    } else if (source[end] === ")") {
      close += 1;
    }
    end += 1;
  }
  while (end > start) {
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
  if (end <= start) {
    return undefined;
  }
  return { end, url: safeLinkUrl(source.slice(start, end)) };
}

/**
 * Pairs the markers and builds the pieces. A closing marker matches the
 * nearest open marker of the same text; markers of other kinds opened
 * after that one are left unclosed inside it, and stay plain, so pairs
 * never cross. One stack per kind keeps each step short: every marker is
 * pushed and removed at most once.
 */
function buildInlines(tokens: Token[]): MessageInline[] {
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
  const open: { text: string; children: MessageInline[] }[] = [];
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
      open.push({ text: token.text, children: [] });
    } else if (other !== undefined && other < index && opened.has(other)) {
      const finished = open.pop()!;
      current().push(emphasis(finished.text, finished.children));
    } else {
      appendText(current(), token.text);
    }
  });
  return root;
}

function emphasis(marker: string, children: MessageInline[]): MessageInline {
  if (marker === "**") {
    return { kind: "bold", children };
  }
  if (marker === "***") {
    return { kind: "bold", children: [{ kind: "italic", children }] };
  }
  return { kind: "italic", children };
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
