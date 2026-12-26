import { Fragment, Mark, type Node as ProseMirrorNode, type Schema, Slice } from "@tiptap/pm/model";
import { isSafeDocLinkUrl } from "./docLinks.ts";
import { docHeadingLevels } from "./docSchema.ts";
import { docTableMaxSpan, type DocTableAlignment } from "./docTableNodes.ts";

/**
 * Pure, linear-time CommonMark/GFM Markdown parser that builds a ProseMirror
 * `Slice` directly against `@zeke/doc-format`'s schema.
 *
 * Security & performance invariants:
 * - Never constructs HTML strings or invokes an HTML parser.
 * - Every link URL is validated with `isSafeDocLinkUrl` (only absolute
 *   `http:`, `https:`, and `mailto:`); links with other URI schemes (such as
 *   `t3-thread:`, `slack:`, `javascript:`, `data:`, `file:`) render only their
 *   readable label as inert text with no `link` mark, and non-URI targets stay
 *   literal plain text.
 * - Markdown images (`![alt](url)`) never create `docImage` nodes and stay
 *   literal plain text.
 * - Input length is capped (`maxMarkdownPasteChars`), block nesting is capped
 *   (`maxBlockNestingDepth`), table dimensions are capped (`maxTableColumns`,
 *   `maxTableCells`), and inline scanning uses precomputed lookup tables +
 *   CommonMark's `openersBottom` delimiter algorithm so hostile input runs in
 *   linear time without backtracking regexes.
 * - A paste returns `null` when no actual Markdown construct matched so
 *   plain-text pastes and standalone URL pastes (`LinkPreviewPaste`) run untouched.
 *
 * A whole file ({@link parseMarkdownFile}) reads closer to CommonMark than a
 * paste, since nobody is there to tidy up after it: a line break inside a
 * paragraph is a space unless the line asks for a break, indented lines are
 * code, and links may go through a reference (`[1]: https://…`). What a doc
 * cannot hold leaves its words rather than its Markdown.
 */

export const maxMarkdownPasteChars = 500_000;
export const maxBlockNestingDepth = 8;
export const maxEmphasisDepth = 8;
export const maxTableColumns = docTableMaxSpan;
export const maxTableCells = 5_000;

const maxHeadingLevel = Math.max(...docHeadingLevels);
const maxUrlParenDepth = 8;

/** ASCII punctuation characters escapable with a leading backslash (CommonMark). */
const escapable: ReadonlySet<string> = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

const isWordCharacter = (ch: string | undefined): boolean =>
  ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

const isUnicodePunctuation = (ch: string | undefined): boolean =>
  ch !== undefined && (escapable.has(ch) || /\p{P}|\p{S}/u.test(ch));

const endsUrl = (ch: string): boolean => /[\s\p{Cc}\p{Cf}]/u.test(ch);

const hasControlOrFormatChar = (value: string): boolean => /[\p{Cc}\p{Cf}]/u.test(value);

const endsBareUrl = (ch: string): boolean => endsUrl(ch) || ch === "<" || ch === ">" || ch === "`";

const trailingUrlPunctuation: ReadonlySet<string> = new Set([
  ".",
  ",",
  ":",
  ";",
  "!",
  "?",
  "'",
  '"',
  "*",
  "_",
  "~",
  "\u201D", // ” right double quotation mark
  "\u2019", // ’ right single quotation mark
  "\u00BB", // » right-pointing double angle quotation mark
  "\u203A", // › single right-pointing angle quotation mark
  "\u2026", // … horizontal ellipsis
  "\u3002", // 。 ideographic full stop
  "\u3001", // 、 ideographic comma
  "\uFF0C", // ， fullwidth comma
  "\uFF0E", // ． fullwidth full stop
  "\uFF01", // ！ fullwidth exclamation mark
  "\uFF1F", // ？ fullwidth question mark
  "\u300D", // 」 right corner bracket
  "\u300F", // 』 right white corner bracket
  "\u3011", // 】 right black lenticular bracket
  "\u3009", // 〉 right angle bracket
  "\u300B", // 》 right double angle bracket
]);

const balancedClosingBrackets: ReadonlyMap<string, string> = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);
const balancedOpeningBrackets: ReadonlySet<string> = new Set(balancedClosingBrackets.values());

interface ParseContext {
  readonly schema: Schema;
  hasMarkdownFormatting: boolean;
  /** Set for a whole file, `null` for a paste. */
  readonly file: MarkdownFileContext | null;
  /** Set for what an agent writes about a doc's blocks, which reads as a file does otherwise. */
  readonly agent: AgentMarkdownContext | null;
}

interface AgentMarkdownContext {
  /** The block a line `![…](zeke:id)` stands for. */
  readonly blockOf: (id: string) => ProseMirrorNode | null;
  /** The addresses `zeke:…` that stand for no block, or not on a line of their own. */
  readonly misplaced: Array<string>;
  /** Table rows with words past the last column of their heading, which no cell can hold. */
  readonly wideRows: Array<string>;
  /** The link references whose line was left out, and those a link goes through. */
  readonly definedReferences: Set<string>;
  readonly usedReferences: Set<string>;
}

interface MarkdownFileContext {
  /** Noted as the file is read. */
  readonly leftOut: MarkdownLeftOut;
  /** Where each link reference goes, by {@link referenceKey}. */
  readonly references: ReadonlyMap<string, string>;
}

/** What a Markdown file holds that its doc shows only the words of. */
export interface MarkdownLeftOut {
  /** How many pictures it names, each shown as its description. */
  pictures: number;
  /** Links to something other than a web page or an email address, such as a file beside this one. */
  links: boolean;
  /** Tables over the size a doc takes, shown as they were typed. */
  tables: boolean;
}

/**
 * Parses `text` as CommonMark/GFM Markdown into a ProseMirror `Slice` for
 * `schema`, or `null` if the text exceeds `maxMarkdownPasteChars`, is empty,
 * or contains no actual Markdown constructs.
 */
export const parseMarkdownToSlice = (text: string, schema: Schema): Slice | null => {
  if (text.length === 0 || text.length > maxMarkdownPasteChars) return null;
  const source = text.replace(/\r\n?/g, "\n");
  if (source.trim() === "") return null;

  const ctx: ParseContext = { schema, hasMarkdownFormatting: false, file: null, agent: null };
  const lines = source.split("\n");
  const blocks = parseBlocks(lines, 0, lines.length, 0, ctx);

  if (!ctx.hasMarkdownFormatting || blocks.length === 0) return null;

  const paragraphType = schema.nodes["paragraph"];
  if (blocks.length === 1 && paragraphType !== undefined && blocks[0]?.type === paragraphType) {
    return new Slice(Fragment.from(blocks), 1, 1);
  }
  return new Slice(Fragment.from(blocks), 0, 0);
};

/** The blocks of a whole Markdown file, and what they could not hold. The caller caps its length. */
export const parseMarkdownFile = (
  text: string,
  schema: Schema,
): { readonly blocks: ReadonlyArray<ProseMirrorNode>; readonly leftOut: MarkdownLeftOut } => {
  const { blocks, leftOut } = parseWhole(text, schema, null);
  return { blocks, leftOut };
};

const parseWhole = (text: string, schema: Schema, agent: AgentMarkdownContext | null) => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const leftOut: MarkdownLeftOut = { pictures: 0, links: false, tables: false };
  const file = { leftOut, references: readReferences(lines) };
  const ctx: ParseContext = { schema, hasMarkdownFormatting: false, file, agent };
  return { blocks: parseBlocks(lines, 0, lines.length, 0, ctx), leftOut };
};

/** Where a line that stands for a block of the doc points: `zeke:` and the block's id. */
export const docBlockAddress = (id: string): string => `zeke:${id}`;

// The label is only for the reader. It may hold escaped brackets.
const blockLine = /^[ \t]*!\[(?:[^\\[\]]|\\.)*\]\(zeke:([^\s()]*)\)[ \t]*$/;

/** The id in a line that stands for a block; moved in as far as code is, it is only text. */
const readBlockLine = (line: string): string | null =>
  indentInfo(line).columns > 3 ? null : (blockLine.exec(line)?.[1] ?? null);

/**
 * What an agent wrote, read as a Markdown file with two additions, both of
 * which `renderDocBlockMarkdown` writes: a line `![…](zeke:id)` is the very
 * node `blockOf` answers, and `<strong>`, `<em>` and `<del>` are emphasis.
 */
export const parseAgentMarkdown = (
  text: string,
  schema: Schema,
  blockOf: (id: string) => ProseMirrorNode | null,
): {
  readonly blocks: ReadonlyArray<ProseMirrorNode>;
  readonly leftOut: MarkdownLeftOut;
  /** The addresses that stand for no block, or are not on a line of their own. */
  readonly misplaced: ReadonlyArray<string>;
  /** The table rows with more cells filled than their heading has. */
  readonly wideRows: ReadonlyArray<string>;
} => {
  const agent: AgentMarkdownContext = {
    blockOf,
    misplaced: [],
    wideRows: [],
    definedReferences: new Set(),
    usedReferences: new Set(),
  };
  const { blocks, leftOut } = parseWhole(text, schema, agent);
  const { misplaced, wideRows, definedReferences, usedReferences } = agent;
  leftOut.links ||= [...definedReferences].some((key) => !usedReferences.has(key));
  return { blocks, leftOut, misplaced, wideRows };
};

// ---------------------------------------------------------------------------
// Block-level helpers
// ---------------------------------------------------------------------------

const isBlankLine = (line: string): boolean => line.trim() === "";

/** Leading indentation width in columns (space = 1, tab expands to next multiple of 4). */
const indentInfo = (line: string): { readonly columns: number; readonly index: number } => {
  let columns = 0;
  let index = 0;
  while (index < line.length) {
    const ch = line[index];
    if (ch === " ") {
      columns += 1;
      index += 1;
    } else if (ch === "\t") {
      columns += 4 - (columns % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { columns, index };
};

/** Strips up to `targetColumns` of leading spaces/tabs from `line`. */
const stripIndentColumns = (line: string, targetColumns: number): string => {
  let columns = 0;
  let index = 0;
  while (index < line.length && columns < targetColumns) {
    const ch = line[index];
    if (ch === " ") {
      columns += 1;
      index += 1;
    } else if (ch === "\t") {
      const next = columns + (4 - (columns % 4));
      index += 1;
      if (next > targetColumns) {
        return " ".repeat(next - targetColumns) + line.slice(index);
      }
      columns = next;
    } else {
      break;
    }
  }
  return line.slice(index);
};

interface FenceOpening {
  readonly char: "`" | "~";
  readonly length: number;
  readonly indent: number;
  readonly language: string | null;
}

const matchFenceOpening = (line: string): FenceOpening | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length) return null;
  const ch = line[index];
  if (ch !== "`" && ch !== "~") return null;

  let end = index;
  while (end < line.length && line[end] === ch) {
    end += 1;
  }
  const length = end - index;
  if (length < 3) return null;

  const info = line.slice(end).trim();
  // CommonMark: info strings for backtick code blocks cannot contain backticks.
  if (ch === "`" && info.includes("`")) return null;

  let language: string | null = null;
  if (info !== "") {
    let wordEnd = 0;
    while (wordEnd < info.length && !isWhitespace(info[wordEnd])) {
      wordEnd += 1;
    }
    const candidate = info.slice(0, wordEnd);
    if (candidate !== "") language = candidate;
  }
  return { char: ch, length, indent: columns, language };
};

const isFenceClosing = (line: string, char: "`" | "~", minLength: number): boolean => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length || line[index] !== char) return false;
  let end = index;
  while (end < line.length && line[end] === char) {
    end += 1;
  }
  if (end - index < minLength) return false;
  for (let i = end; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
};

const isHorizontalRule = (line: string): boolean => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length) return false;
  let marker = "";
  let count = 0;
  for (let i = index; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " " || ch === "\t") continue;
    if (ch !== "-" && ch !== "*" && ch !== "_") return false;
    if (marker === "") {
      marker = ch;
    } else if (ch !== marker) {
      return false;
    }
    count += 1;
  }
  return count >= 3;
};

interface AtxHeadingMatch {
  readonly level: number;
  readonly text: string;
}

const matchAtxHeading = (line: string): AtxHeadingMatch | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length || line[index] !== "#") return null;

  let hashEnd = index;
  while (hashEnd < line.length && line[hashEnd] === "#") {
    hashEnd += 1;
  }
  const hashes = hashEnd - index;
  if (hashes > 6) return null;

  if (hashEnd < line.length && line[hashEnd] !== " " && line[hashEnd] !== "\t") {
    return null;
  }

  let contentStart = hashEnd;
  while (
    contentStart < line.length &&
    (line[contentStart] === " " || line[contentStart] === "\t")
  ) {
    contentStart += 1;
  }

  let contentEnd = line.length;
  while (
    contentEnd > contentStart &&
    (line[contentEnd - 1] === " " || line[contentEnd - 1] === "\t")
  ) {
    contentEnd -= 1;
  }

  // Strip optional closing `#` run if preceded by space/tab (or if the entire content is `#`s).
  let closingHashStart = contentEnd;
  while (closingHashStart > contentStart && line[closingHashStart - 1] === "#") {
    closingHashStart -= 1;
  }
  if (closingHashStart < contentEnd) {
    if (closingHashStart === contentStart) {
      contentEnd = contentStart;
    } else {
      const before = line[closingHashStart - 1];
      if (before === " " || before === "\t") {
        contentEnd = closingHashStart;
        while (
          contentEnd > contentStart &&
          (line[contentEnd - 1] === " " || line[contentEnd - 1] === "\t")
        ) {
          contentEnd -= 1;
        }
      }
    }
  }

  return {
    level: Math.min(hashes, maxHeadingLevel),
    text: line.slice(contentStart, contentEnd),
  };
};

/** Setext underline: `=` (H1) or `-` (H2), one or more contiguous markers, no inner spaces. */
const matchSetextUnderline = (line: string): 1 | 2 | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length) return null;
  const ch = line[index];
  if (ch !== "=" && ch !== "-") return null;
  let end = index + 1;
  while (end < line.length && line[end] === ch) {
    end += 1;
  }
  for (let i = end; i < line.length; i += 1) {
    if (line[i] !== " " && line[i] !== "\t") return null;
  }
  return ch === "=" ? 1 : 2;
};

const matchBlockquoteLine = (line: string): string | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length || line[index] !== ">") return null;
  const after = index + 1;
  if (after < line.length && line[after] === " ") {
    return line.slice(after + 1);
  }
  if (after < line.length && line[after] === "\t") {
    // Expand the tab after `>` and consume 1 column for the optional space.
    const nextCol = columns + 1;
    const expanded = 4 - (nextCol % 4);
    return " ".repeat(Math.max(0, expanded - 1)) + line.slice(after + 1);
  }
  return line.slice(after);
};

type ListKind = "bullet" | "ordered" | "task";

interface ListMarkerMatch {
  readonly kind: ListKind;
  readonly indent: number;
  readonly contentIndent: number;
  readonly text: string;
  readonly start: number;
  readonly delimiter: "." | ")" | null;
  readonly checked: boolean;
}

/** `allowsBare`: a sign with nothing after it, not even a space, is an empty item. */
const matchListMarker = (
  line: string,
  maxIndent = 3,
  allowsBare = false,
): ListMarkerMatch | null => {
  const { columns, index } = indentInfo(line);
  if (columns > maxIndent || index >= line.length) return null;

  const ch = line[index];
  if (ch === "-" || ch === "*" || ch === "+") {
    const after = line[index + 1];
    if (after !== " " && after !== "\t" && !(allowsBare && after === undefined)) return null;
    // Horizontal rule takes precedence over bullet list markers (`- - -`, `* * *`).
    if (columns <= 3 && isHorizontalRule(line)) return null;

    const afterMarkerCol = columns + 1;
    const spaceWidth = after === "\t" ? 4 - (afterMarkerCol % 4) : 1;
    const contentIndent = afterMarkerCol + spaceWidth;
    const restStart = index + 2;

    // Check GFM task list item: `[ ]`, `[x]`, `[X]` followed by space, tab, or EOL.
    let taskStart = restStart;
    while (taskStart < line.length && (line[taskStart] === " " || line[taskStart] === "\t")) {
      taskStart += 1;
    }
    if (
      taskStart + 2 < line.length &&
      line[taskStart] === "[" &&
      line[taskStart + 2] === "]" &&
      (line[taskStart + 1] === " " || line[taskStart + 1] === "x" || line[taskStart + 1] === "X")
    ) {
      const afterBox = line[taskStart + 3];
      if (afterBox === undefined || afterBox === " " || afterBox === "\t") {
        const text = afterBox === undefined ? "" : line.slice(taskStart + 4);
        return {
          kind: "task",
          indent: columns,
          contentIndent,
          text,
          start: 1,
          delimiter: null,
          checked: line[taskStart + 1] !== " ",
        };
      }
    }

    return {
      kind: "bullet",
      indent: columns,
      contentIndent,
      text: line.slice(restStart),
      start: 1,
      delimiter: null,
      checked: false,
    };
  }

  // Ordered list: 1..9 digits followed by `.` or `)` and space/tab.
  let digitEnd = index;
  while (digitEnd < line.length && digitEnd - index < 9) {
    const code = line.charCodeAt(digitEnd);
    if (code < 48 || code > 57) break;
    digitEnd += 1;
  }
  const digitCount = digitEnd - index;
  if (digitCount === 0 || digitEnd + (allowsBare ? 0 : 1) >= line.length) return null;
  const delimiter = line[digitEnd];
  if (delimiter !== "." && delimiter !== ")") return null;
  const after = line[digitEnd + 1];
  if (after !== " " && after !== "\t" && !(allowsBare && after === undefined)) return null;

  const afterMarkerCol = columns + digitCount + 1;
  const spaceWidth = after === "\t" ? 4 - (afterMarkerCol % 4) : 1;
  return {
    kind: "ordered",
    indent: columns,
    contentIndent: afterMarkerCol + spaceWidth,
    text: line.slice(digitEnd + 2),
    start: Number(line.slice(index, digitEnd)),
    delimiter,
    checked: false,
  };
};

const isSameListKind = (a: ListMarkerMatch, b: ListMarkerMatch): boolean =>
  a.kind === b.kind && (a.kind !== "ordered" || a.delimiter === b.delimiter);

// ---------------------------------------------------------------------------
// GFM Table helpers
// ---------------------------------------------------------------------------

/**
 * Builds a linear-time backtick-run index for a single table row line so pipes
 * inside inline code spans (`` `a | b` ``) do not split table cells.
 */
const buildBacktickRuns = (line: string): ReadonlyMap<number, ReadonlyArray<number>> => {
  const runs = new Map<number, number[]>();
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === "`") {
      i += 1;
    }
    const len = i - start;
    const existing = runs.get(len);
    if (existing === undefined) {
      runs.set(len, [start]);
    } else {
      existing.push(start);
    }
  }
  return runs;
};

const findRowClosingBackticks = (
  runs: ReadonlyMap<number, ReadonlyArray<number>>,
  start: number,
  runLength: number,
  end: number,
): number | undefined => {
  const starts = runs.get(runLength);
  if (starts === undefined) return undefined;
  const minPos = start + runLength;
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! < minPos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const closing = starts[lo];
  if (closing === undefined || closing + runLength > end) return undefined;
  return closing;
};

/** Unescapes GFM `\|` inside a table cell code span while preserving `\\`. */
const unescapePipesInCodeSpan = (raw: string): string => {
  if (!raw.includes("\\|")) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "|") {
        out += "|";
        i += 1;
        continue;
      }
      if (next === "\\") {
        out += "\\\\";
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
};

/**
 * Splits a single GFM table row into trimmed cell strings, or `null` if the
 * line is indented past 3 columns or has no unescaped `|` delimiter outside
 * inline code spans. Preserves escaped pipes (`\|`) and pipes inside code spans
 * (`` `a | b` ``).
 */
const splitTableRow = (line: string): string[] | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length || !line.includes("|")) return null;

  let end = line.length;
  while (end > index && (line[end - 1] === " " || line[end - 1] === "\t")) {
    end -= 1;
  }
  if (end <= index) return null;

  const hasLeadingPipe = line[index] === "|";
  let scanStart = hasLeadingPipe ? index + 1 : index;

  // Check if the last character is an unescaped trailing border pipe.
  let hasTrailingPipe = false;
  let scanEnd = end;
  if (scanEnd > scanStart && line[scanEnd - 1] === "|") {
    let slashes = 0;
    for (let i = scanEnd - 2; i >= scanStart && line[i] === "\\"; i -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 0) {
      hasTrailingPipe = true;
      scanEnd -= 1;
    }
  }

  // A bare single `|` with nothing else is not a table row.
  if (hasLeadingPipe && !hasTrailingPipe && scanStart === scanEnd) {
    return null;
  }

  const backtickRuns = line.includes("`") ? buildBacktickRuns(line) : null;
  const cells: string[] = [];
  let current = "";
  let foundInnerPipe = false;
  let i = scanStart;

  while (i < scanEnd) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < scanEnd) {
      const next = line[i + 1]!;
      if (next === "|") {
        current += "|";
        i += 2;
        continue;
      }
      if (next === "\\") {
        // Keep `\\` intact so `parseInlines` unescapes it to `\` and any
        // immediately following `|` acts as a real cell delimiter.
        current += "\\\\";
        i += 2;
        continue;
      }
      if (escapable.has(next)) {
        // Consume escaped punctuation (including `\``) as a pair so an escaped
        // backtick cannot open a code span and swallow a column separator.
        current += ch + next;
        i += 2;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "`" && backtickRuns !== null) {
      let runEnd = i;
      while (runEnd < scanEnd && line[runEnd] === "`") {
        runEnd += 1;
      }
      const runLength = runEnd - i;
      const closing = findRowClosingBackticks(backtickRuns, i, runLength, scanEnd);
      if (closing !== undefined) {
        current += line.slice(i, runEnd);
        current += unescapePipesInCodeSpan(line.slice(runEnd, closing));
        current += line.slice(closing, closing + runLength);
        i = closing + runLength;
        continue;
      }
      current += line.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (ch === "|") {
      foundInnerPipe = true;
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  if (!hasLeadingPipe && !hasTrailingPipe && !foundInnerPipe) {
    return null;
  }
  cells.push(current.trim());
  return cells;
};

/**
 * Parses a GFM table delimiter row (e.g. `|---|:---:|---:|`), returning each
 * column's alignment, or `null` if the line is not a valid delimiter row.
 */
const parseTableDelimiterRow = (line: string): ReadonlyArray<DocTableAlignment | null> | null => {
  const { columns, index } = indentInfo(line);
  if (columns > 3 || index >= line.length || !line.includes("|")) return null;
  for (let i = index; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch !== "|" && ch !== "-" && ch !== ":" && ch !== " " && ch !== "\t") {
      return null;
    }
  }
  const cells = splitTableRow(line);
  if (cells === null || cells.length === 0 || cells.length > maxTableColumns) return null;

  const alignments: Array<DocTableAlignment | null> = [];
  for (const cell of cells) {
    if (cell.length === 0) return null;
    const leftColon = cell.startsWith(":");
    const rightColon = cell.endsWith(":");
    const dashStart = leftColon ? 1 : 0;
    const dashEnd = rightColon ? cell.length - 1 : cell.length;
    if (dashEnd <= dashStart) return null;
    for (let i = dashStart; i < dashEnd; i += 1) {
      if (cell[i] !== "-") return null;
    }
    alignments.push(
      leftColon && rightColon ? "center" : leftColon ? "left" : rightColon ? "right" : null,
    );
  }
  return alignments;
};

interface TableHeaderMatch {
  readonly headers: ReadonlyArray<string>;
  readonly alignments: ReadonlyArray<DocTableAlignment | null>;
}

const matchTableStart = (
  lines: ReadonlyArray<string>,
  index: number,
  end: number,
): TableHeaderMatch | null => {
  if (index + 1 >= end) return null;
  const alignments = parseTableDelimiterRow(lines[index + 1]!);
  if (alignments === null) return null;
  const headers = splitTableRow(lines[index]!);
  if (headers === null || headers.length !== alignments.length) return null;
  return { headers, alignments };
};

type ParsedTable =
  | { readonly kind: "table"; readonly node: ProseMirrorNode; readonly nextIndex: number }
  | { readonly kind: "overflow"; readonly skipUntil: number };

const parseTable = (
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  headerMatch: TableHeaderMatch,
  depth: number,
  ctx: ParseContext,
): ParsedTable | null => {
  const { schema } = ctx;
  const isAgent = ctx.agent !== null;
  const tableType = schema.nodes["table"];
  const rowType = schema.nodes["tableRow"];
  const headerType = schema.nodes["tableHeader"];
  const cellType = schema.nodes["tableCell"];
  const paragraphType = schema.nodes["paragraph"];
  if (
    tableType === undefined ||
    rowType === undefined ||
    headerType === undefined ||
    cellType === undefined ||
    paragraphType === undefined
  ) {
    return null;
  }

  const colCount = headerMatch.alignments.length;
  const bodyRows: string[][] = [];
  let scan = start + 2;
  let totalCells = colCount;

  while (scan < end) {
    const candidate = lines[scan]!;
    if (isBlankLine(candidate)) break;
    if (startsBlockConstruct(candidate, depth, isAgent)) break;
    const cells = splitTableRow(candidate);
    if (cells === null) break;
    totalCells += colCount;
    if (totalCells > maxTableCells) {
      // Advance past the entire contiguous pipe-row block once so `parseBlocks`
      // never re-scans subsequent header/delimiter pairs inside an oversized run.
      scan += 1;
      while (scan < end) {
        const trailing = lines[scan]!;
        if (isBlankLine(trailing) || startsBlockConstruct(trailing, depth, isAgent)) break;
        if (splitTableRow(trailing) === null) break;
        scan += 1;
      }
      return { kind: "overflow", skipUntil: scan };
    }
    if (cells.slice(colCount).some((cell) => cell !== "")) ctx.agent?.wideRows.push(candidate);
    bodyRows.push(cells);
    scan += 1;
  }

  const buildRow = (cells: ReadonlyArray<string>, isHeader: boolean): ProseMirrorNode => {
    const cellNodeType = isHeader ? headerType : cellType;
    const cellNodes: ProseMirrorNode[] = [];
    for (let col = 0; col < colCount; col += 1) {
      const raw = col < cells.length ? cells[col]! : "";
      const inlineNodes = raw === "" ? [] : parseInlines(raw, ctx);
      const paragraph =
        inlineNodes.length === 0 ? paragraphType.create() : paragraphType.create(null, inlineNodes);
      const align = headerMatch.alignments[col] ?? null;
      cellNodes.push(cellNodeType.create(align === null ? null : { align }, [paragraph]));
    }
    return rowType.create(null, cellNodes);
  };

  const rows: ProseMirrorNode[] = [
    buildRow(headerMatch.headers, true),
    ...bodyRows.map((row) => buildRow(row, false)),
  ];
  return {
    kind: "table",
    node: tableType.create(null, rows),
    nextIndex: scan,
  };
};

/** `isAgent`: a line that stands for a block starts one too. */
const startsBlockConstruct = (line: string, depth: number, isAgent: boolean): boolean => {
  if (isAgent && readBlockLine(line) !== null) return true;
  if (matchFenceOpening(line) !== null) return true;
  if (isHorizontalRule(line)) return true;
  if (matchAtxHeading(line) !== null) return true;
  if (depth < maxBlockNestingDepth) {
    if (matchBlockquoteLine(line) !== null) return true;
    const listMarker = matchListMarker(line);
    // CommonMark §5.2: only an ordered list starting at 1 may interrupt a paragraph
    // so wrapped prose like `"May 5,\n2025. Then..."` stays a paragraph.
    if (listMarker !== null && (listMarker.kind !== "ordered" || listMarker.start === 1)) {
      return true;
    }
  }
  return false;
};

/**
 * Strips a trailing hard-break marker (`\` when preceded by an even number of
 * backslashes, or two or more trailing spaces) from a non-final paragraph line.
 */
const stripHardBreakSuffix = (line: string): string => {
  if (line.endsWith("\\")) {
    let slashes = 0;
    for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 1) {
      return line.slice(0, -1);
    }
  }
  if (line.endsWith("  ")) {
    let end = line.length;
    while (end > 0 && line[end - 1] === " ") {
      end -= 1;
    }
    return line.slice(0, end);
  }
  return line;
};

// The space before a title belongs to the title: two runs of spaces side by
// side would try every split of a long one.
const referenceLine =
  /^ {0,3}\[([^\]\\^][^\]\\]{0,300})\]:[ \t]*<?([^\s<>]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/;

/** Whether `target` can be where a link goes, not words that happen to stand in its place. */
const looksLikeTarget = (target: string): boolean =>
  /^(?:[a-z][a-z\d+.-]*:|#|~?\/|\.{1,2}\/|www\.)/i.test(target) || /\.\w{1,8}$/.test(target);

const referenceKey = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The reference `line` defines (`[1]: https://… "Title"`), or `null`. A footnote is none. */
const readReference = (line: string) => {
  const match = referenceLine.exec(line);
  const [, name, target] = match ?? [];
  return name === undefined || target === undefined || !looksLikeTarget(target)
    ? null
    : { key: referenceKey(name), target };
};

const readReferences = (lines: ReadonlyArray<string>): ReadonlyMap<string, string> => {
  const references = new Map<string, string>();
  for (const line of lines) {
    const reference = readReference(line);
    if (reference !== null && !references.has(reference.key)) {
      references.set(reference.key, reference.target);
    }
  }
  return references;
};

// ---------------------------------------------------------------------------
// Block-level parser
// ---------------------------------------------------------------------------

const parseBlocks = (
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  depth: number,
  ctx: ParseContext,
): ProseMirrorNode[] => {
  const { schema } = ctx;
  const blocks: ProseMirrorNode[] = [];
  let index = start;
  let skipTablesBefore = start;

  while (index < end) {
    const line = lines[index]!;
    if (isBlankLine(line)) {
      index += 1;
      continue;
    }

    if (ctx.agent !== null) {
      const id = readBlockLine(line);
      const block = id === null ? null : ctx.agent.blockOf(id);
      if (block !== null) {
        blocks.push(block);
        index += 1;
        continue;
      }
    }

    // 1. Fenced code block
    const fence = matchFenceOpening(line);
    if (fence !== null) {
      const codeBlockType = schema.nodes["codeBlock"];
      let close = index + 1;
      while (close < end && !isFenceClosing(lines[close]!, fence.char, fence.length)) {
        close += 1;
      }
      if (codeBlockType !== undefined) {
        const bodyLines: string[] = [];
        for (let i = index + 1; i < close; i += 1) {
          bodyLines.push(stripIndentColumns(lines[i]!, fence.indent));
        }
        const content = bodyLines.join("\n");
        const attrs = fence.language !== null ? { language: fence.language } : {};
        blocks.push(
          content === ""
            ? codeBlockType.create(attrs)
            : codeBlockType.create(attrs, schema.text(content)),
        );
        ctx.hasMarkdownFormatting = true;
      }
      index = close < end ? close + 1 : close;
      continue;
    }

    // 2. Horizontal rule
    if (isHorizontalRule(line)) {
      const hrType = schema.nodes["horizontalRule"];
      if (hrType !== undefined) {
        blocks.push(hrType.create());
        ctx.hasMarkdownFormatting = true;
      }
      index += 1;
      continue;
    }

    // 3. ATX heading
    const heading = matchAtxHeading(line);
    if (heading !== null) {
      const headingType = schema.nodes["heading"];
      if (headingType !== undefined) {
        const children = parseInlines(heading.text, ctx);
        blocks.push(headingType.create({ level: heading.level }, children));
        ctx.hasMarkdownFormatting = true;
      }
      index += 1;
      continue;
    }

    // 4. Blockquote (capped by `maxBlockNestingDepth`)
    if (depth < maxBlockNestingDepth) {
      const firstQuote = matchBlockquoteLine(line);
      if (firstQuote !== null) {
        const quoteLines: string[] = [firstQuote];
        let next = index + 1;
        while (next < end) {
          const stripped = matchBlockquoteLine(lines[next]!);
          if (stripped === null) break;
          quoteLines.push(stripped);
          next += 1;
        }
        const blockquoteType = schema.nodes["blockquote"];
        const paragraphType = schema.nodes["paragraph"];
        if (blockquoteType !== undefined) {
          const inner = parseBlocks(quoteLines, 0, quoteLines.length, depth + 1, ctx);
          const content =
            inner.length > 0 ? inner : paragraphType !== undefined ? [paragraphType.create()] : [];
          if (content.length > 0) {
            blocks.push(blockquoteType.create(null, content));
            ctx.hasMarkdownFormatting = true;
          }
        }
        index = next;
        continue;
      }

      // 5. Lists (bullet, ordered, task)
      const listStart = matchListMarker(line, 3, ctx.agent !== null);
      if (listStart !== null) {
        const parsed = parseList(lines, index, end, listStart, depth, ctx);
        if (parsed.node !== null) {
          blocks.push(parsed.node);
          ctx.hasMarkdownFormatting = true;
        }
        index = parsed.nextIndex;
        continue;
      }
    }

    // 5.5. GFM Table
    if (schema.nodes["table"] !== undefined && index >= skipTablesBefore) {
      const tableStart = matchTableStart(lines, index, end);
      if (tableStart !== null) {
        const parsed = parseTable(lines, index, end, tableStart, depth, ctx);
        if (parsed !== null) {
          if (parsed.kind === "table") {
            blocks.push(parsed.node);
            ctx.hasMarkdownFormatting = true;
            index = parsed.nextIndex;
            continue;
          }
          if (ctx.file !== null) {
            ctx.file.leftOut.tables = true;
            blocks.push(codeBlockOf(schema, lines.slice(index, parsed.skipUntil)));
            index = parsed.skipUntil;
            continue;
          }
          skipTablesBefore = parsed.skipUntil;
        }
      }
    }

    if (ctx.file !== null) {
      const reference = readReference(line);
      if (reference !== null) {
        ctx.agent?.definedReferences.add(reference.key);
        index += 1;
        continue;
      }
      if (indentInfo(line).columns >= 4) {
        let next = index + 1;
        let codeEnd = next;
        while (next < end && (isBlankLine(lines[next]!) || indentInfo(lines[next]!).columns >= 4)) {
          next += 1;
          if (!isBlankLine(lines[next - 1]!)) codeEnd = next;
        }
        const code = lines.slice(index, codeEnd).map((codeLine) => stripIndentColumns(codeLine, 4));
        blocks.push(codeBlockOf(schema, code));
        index = codeEnd;
        continue;
      }
    }

    // 6. Paragraph (or Setext heading if immediately underlined with `=` / `-`)
    const paraLines: string[] = [line];
    let next = index + 1;
    let setextLevel: 1 | 2 | null = null;
    while (next < end) {
      const candidate = lines[next]!;
      if (isBlankLine(candidate)) break;
      const underline = matchSetextUnderline(candidate);
      if (underline !== null) {
        setextLevel = underline;
        next += 1;
        break;
      }
      if (startsBlockConstruct(candidate, depth, ctx.agent !== null)) break;
      if (
        schema.nodes["table"] !== undefined &&
        next >= skipTablesBefore &&
        matchTableStart(lines, next, end) !== null
      ) {
        break;
      }
      paraLines.push(candidate);
      next += 1;
    }

    const isFile = ctx.file !== null;
    const joined = paraLines
      .map((rawLine, lineIdx) => {
        const paraLine = isFile && lineIdx > 0 ? rawLine.trimStart() : rawLine;
        if (lineIdx >= paraLines.length - 1) return paraLine;
        const stripped = stripHardBreakSuffix(paraLine);
        if (stripped !== paraLine) {
          ctx.hasMarkdownFormatting = true;
        }
        return isFile && stripped === paraLine ? `${paraLine.trimEnd()} ` : `${stripped}\n`;
      })
      .join("");
    const children = parseInlines(joined, ctx);

    if (setextLevel !== null) {
      const headingType = schema.nodes["heading"];
      if (headingType !== undefined) {
        blocks.push(headingType.create({ level: setextLevel }, children));
        ctx.hasMarkdownFormatting = true;
      }
    } else {
      const paragraphType = schema.nodes["paragraph"];
      if (paragraphType !== undefined) {
        blocks.push(paragraphType.create(null, children));
      }
    }
    index = next;
  }

  return blocks;
};

interface ParsedList {
  readonly node: ProseMirrorNode | null;
  readonly nextIndex: number;
}

const codeBlockOf = (schema: Schema, lines: ReadonlyArray<string>): ProseMirrorNode => {
  const code = lines.join("\n");
  return schema.node("codeBlock", null, code === "" ? [] : [schema.text(code)]);
};

const parseList = (
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  firstMarker: ListMarkerMatch,
  depth: number,
  ctx: ParseContext,
): ParsedList => {
  const { schema } = ctx;
  const isAgent = ctx.agent !== null;
  const paragraphType = schema.nodes["paragraph"];
  const listKind = firstMarker.kind;
  const baseIndent = firstMarker.indent;
  const items: ProseMirrorNode[] = [];
  let index = start;
  let currentMarker: ListMarkerMatch | null = firstMarker;

  while (currentMarker !== null && index < end) {
    const marker = currentMarker;
    // Allow 2-space nested sub-items under `1. ` as well as `- `, while keeping
    // sibling items at `baseIndent` (or `baseIndent + 1`) at the same level.
    const nestedThreshold = Math.min(marker.contentIndent, baseIndent + 2);
    const rawContinuation: Array<{
      readonly line: string;
      readonly indent: number;
      readonly lazy: boolean;
    }> = [];
    let scan = index + 1;
    let openFence: { readonly char: "`" | "~"; readonly length: number } | null = null;

    // Check if the item's own first line opens a fenced code block (rare: `- ```js`).
    const firstLineFence = matchFenceOpening(marker.text);
    if (firstLineFence !== null) {
      openFence = { char: firstLineFence.char, length: firstLineFence.length };
    }
    // CommonMark §5.2: an unindented non-block line may lazily continue an item's open paragraph.
    let inLazyParagraph =
      openFence === null &&
      marker.text.trim() !== "" &&
      !startsBlockConstruct(marker.text, depth + 1, isAgent);
    let inNestedContainer = false;
    let sawNarrowIndent = false;

    let nextItemIndex: number | null = null;
    let nextItemMarker: ListMarkerMatch | null = null;

    while (scan < end) {
      const line = lines[scan]!;

      if (openFence !== null) {
        const { columns } = indentInfo(line);
        if (isBlankLine(line)) {
          rawContinuation.push({ line: "", indent: 0, lazy: false });
          scan += 1;
          continue;
        }
        if (columns >= nestedThreshold) {
          const stripped = stripIndentColumns(line, nestedThreshold);
          rawContinuation.push({ line, indent: columns, lazy: false });
          if (isFenceClosing(stripped, openFence.char, openFence.length)) {
            openFence = null;
          }
          scan += 1;
          continue;
        }
        // Unindented line ends the indented code block & item.
        openFence = null;
      }

      if (isBlankLine(line)) {
        // Peek past contiguous blank lines to decide whether the item continues,
        // the list continues with a loose sibling item, or the list ends.
        let peek = scan;
        while (peek < end && isBlankLine(lines[peek]!)) {
          peek += 1;
        }
        if (peek >= end) {
          break;
        }
        const afterBlank = lines[peek]!;
        const afterIndent = indentInfo(afterBlank).columns;
        const afterMarker = matchListMarker(afterBlank, nestedThreshold - 1, isAgent);
        if (afterMarker !== null && isSameListKind(firstMarker, afterMarker)) {
          nextItemIndex = peek;
          nextItemMarker = afterMarker;
          break;
        }
        if (afterIndent >= nestedThreshold) {
          for (let b = scan; b < peek; b += 1) {
            rawContinuation.push({ line: "", indent: 0, lazy: false });
          }
          inLazyParagraph = false;
          inNestedContainer = false;
          scan = peek;
          continue;
        }
        break;
      }

      const { columns } = indentInfo(line);

      // Same-level list marker or lazy paragraph continuation?
      if (columns < nestedThreshold) {
        const sibling = matchListMarker(line, nestedThreshold - 1, isAgent);
        if (sibling !== null && isSameListKind(firstMarker, sibling)) {
          nextItemIndex = scan;
          nextItemMarker = sibling;
          break;
        }
        const trimmed = line.trimStart();
        if (
          inLazyParagraph &&
          !startsBlockConstruct(line, depth, isAgent) &&
          !startsBlockConstruct(trimmed, depth, false) &&
          matchSetextUnderline(line) === null &&
          matchSetextUnderline(trimmed) === null &&
          (schema.nodes["table"] === undefined || matchTableStart(lines, scan, end) === null)
        ) {
          rawContinuation.push({ line: trimmed, indent: columns, lazy: true });
          scan += 1;
          continue;
        }
        break;
      }

      // Indented continuation line (nested list, nested block, or wrapped text).
      if (columns < marker.contentIndent) {
        sawNarrowIndent = true;
      }
      rawContinuation.push({ line, indent: columns, lazy: false });
      const effectiveStrip = sawNarrowIndent ? nestedThreshold : marker.contentIndent;
      const strippedLine = stripIndentColumns(line, effectiveStrip);
      const fence = matchFenceOpening(strippedLine);
      if (fence !== null) {
        openFence = { char: fence.char, length: fence.length };
        inLazyParagraph = false;
        inNestedContainer = false;
      } else if (
        startsBlockConstruct(strippedLine, depth + 1, isAgent) ||
        matchSetextUnderline(strippedLine) !== null ||
        columns >= effectiveStrip + 4
      ) {
        inLazyParagraph = false;
        if (
          matchBlockquoteLine(strippedLine) !== null ||
          matchListMarker(strippedLine) !== null ||
          columns >= effectiveStrip + 4
        ) {
          inNestedContainer = true;
        }
      } else if (!inNestedContainer) {
        inLazyParagraph = true;
      }
      scan += 1;
    }

    // Choose strip width: if any non-blank indented continuation line sits between
    // `nestedThreshold` and `marker.contentIndent` (e.g., 2-space indent under `1. `),
    // strip `nestedThreshold` so deeper sub-items retain relative indentation.
    let stripCols = marker.contentIndent;
    for (const entry of rawContinuation) {
      if (!entry.lazy && entry.line !== "" && entry.indent < stripCols) {
        stripCols = nestedThreshold;
        break;
      }
    }

    const itemLines: string[] = [marker.text];
    for (const entry of rawContinuation) {
      itemLines.push(
        entry.line === "" || entry.lazy ? entry.line : stripIndentColumns(entry.line, stripCols),
      );
    }

    const parsedChildren = parseBlocks(itemLines, 0, itemLines.length, depth + 1, ctx);
    let itemChildren = parsedChildren;
    if (paragraphType !== undefined) {
      if (itemChildren.length === 0) {
        itemChildren = [paragraphType.create()];
      } else if (itemChildren[0]?.type !== paragraphType) {
        // Satisfy `listItem` / `taskItem` content spec: `paragraph block*`.
        itemChildren = [paragraphType.create(), ...itemChildren];
      }
    }

    if (listKind === "task") {
      const taskItemType = schema.nodes["taskItem"];
      if (taskItemType !== undefined && itemChildren.length > 0) {
        items.push(taskItemType.create({ checked: marker.checked }, itemChildren));
      }
    } else {
      const listItemType = schema.nodes["listItem"];
      if (listItemType !== undefined && itemChildren.length > 0) {
        items.push(listItemType.create(null, itemChildren));
      }
    }

    if (nextItemIndex !== null && nextItemMarker !== null) {
      index = nextItemIndex;
      currentMarker = nextItemMarker;
    } else {
      index = scan;
      currentMarker = null;
    }
  }

  if (items.length === 0) return { node: null, nextIndex: index };

  if (listKind === "task") {
    const taskListType = schema.nodes["taskList"];
    return { node: taskListType?.create(null, items) ?? null, nextIndex: index };
  }
  if (listKind === "ordered") {
    const orderedListType = schema.nodes["orderedList"];
    return {
      node: orderedListType?.create({ start: firstMarker.start }, items) ?? null,
      nextIndex: index,
    };
  }
  const bulletListType = schema.nodes["bulletList"];
  return { node: bulletListType?.create(null, items) ?? null, nextIndex: index };
};

// ---------------------------------------------------------------------------
// Inline-level lookup tables & parser
// ---------------------------------------------------------------------------

interface InlineTables {
  readonly source: string;
  readonly nextCloseBracket: Int32Array;
  readonly nextCloseParen: Int32Array;
  readonly backtickRuns: ReadonlyMap<number, ReadonlyArray<number>>;
}

const buildInlineTables = (source: string): InlineTables => {
  const length = source.length;
  const nextCloseBracket = new Int32Array(length + 1).fill(length);
  const nextCloseParen = new Int32Array(length + 1).fill(length);

  for (let i = length - 1; i >= 0; i -= 1) {
    const ch = source[i];
    nextCloseBracket[i] = ch === "]" ? i : nextCloseBracket[i + 1]!;
    nextCloseParen[i] = ch === ")" ? i : nextCloseParen[i + 1]!;
  }

  const backtickRuns = new Map<number, number[]>();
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
    const existing = backtickRuns.get(runLength);
    if (existing === undefined) {
      backtickRuns.set(runLength, [start]);
    } else {
      existing.push(start);
    }
  }

  return { source, nextCloseBracket, nextCloseParen, backtickRuns };
};

/** Stateless binary-search lookup for the next matching backtick run (safe across link label recursion). */
const findClosingBackticks = (
  tables: InlineTables,
  start: number,
  runLength: number,
  to: number,
): number | undefined => {
  const starts = tables.backtickRuns.get(runLength);
  if (starts === undefined) return undefined;
  const minPos = start + runLength;
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! < minPos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const closing = starts[lo];
  if (closing === undefined || closing + runLength > to) return undefined;
  return closing;
};

const codeSpanText = (raw: string): string => {
  const normalized = raw.replace(/\n/g, " ");
  if (
    normalized.length >= 2 &&
    normalized.startsWith(" ") &&
    normalized.endsWith(" ") &&
    normalized.trim() !== ""
  ) {
    return normalized.slice(1, -1);
  }
  return normalized;
};

const unescapeUrl = (raw: string): string => {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length && escapable.has(raw[i + 1]!)) {
      out += raw[i + 1]!;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
};

interface MarkdownLinkMatch {
  readonly labelEnd: number;
  readonly end: number;
  readonly url: string;
}

/** Where the label opened by the `[` at `start` closes, or `-1`. */
const readLabelEnd = (
  tables: InlineTables,
  start: number,
  to: number,
  maxNesting: number,
): number => {
  const { source } = tables;
  if (tables.nextCloseBracket[start + 1]! >= to) return -1;
  let i = start + 1;
  let nesting = 0;
  while (i < to) {
    const ch = source[i]!;
    if (ch === "\\" && i + 1 < to && escapable.has(source[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < to && source[runEnd] === "`") {
        runEnd += 1;
      }
      const closing = findClosingBackticks(tables, i, runEnd - i, to);
      i = closing !== undefined ? closing + (runEnd - i) : runEnd;
      continue;
    }
    if (ch === "[") {
      nesting += 1;
      if (nesting > maxNesting) return -1;
    } else if (ch === "]") {
      if (nesting === 0) return i;
      nesting -= 1;
    }
    i += 1;
  }
  return -1;
};

/**
 * Reads `[label](url)`, `[label](<url>)`, or `[label](url "title")` starting at
 * `[` at `start`. Bounded & linear-time via `nextCloseBracket`, `nextCloseParen`,
 * `maxUrlParenDepth`, and `maxLabelNesting`.
 */
const readMarkdownLink = (
  tables: InlineTables,
  start: number,
  to: number,
  allowEmptyLabel = false,
  maxLabelNesting = 0,
): MarkdownLinkMatch | undefined => {
  const { source } = tables;
  const labelEnd = readLabelEnd(tables, start, to, maxLabelNesting);
  const minLabelEnd = allowEmptyLabel ? start + 1 : start + 2;
  if (labelEnd < minLabelEnd || labelEnd + 1 >= to || source[labelEnd + 1] !== "(") {
    return undefined;
  }

  let pos = labelEnd + 2;
  if (tables.nextCloseParen[pos]! >= to) return undefined;

  // Optional leading whitespace inside `(`.
  while (pos < to && isWhitespace(source[pos])) {
    pos += 1;
  }
  if (pos >= to) return undefined;

  let rawUrl = "";
  if (source[pos] === "<") {
    // Angle-bracketed destination: `<url>` (reject control/format chars so WHATWG URL
    // parsing cannot silently strip `\0`, `\t`, or `\x07` while raw `href` retains them).
    pos += 1;
    const urlStart = pos;
    while (pos < to && source[pos] !== ">" && source[pos] !== "<" && source[pos] !== "\n") {
      if (hasControlOrFormatChar(source[pos]!)) return undefined;
      if (source[pos] === "\\" && pos + 1 < to && escapable.has(source[pos + 1]!)) {
        pos += 2;
        continue;
      }
      pos += 1;
    }
    if (pos >= to || source[pos] !== ">") return undefined;
    rawUrl = unescapeUrl(source.slice(urlStart, pos)).trim();
    pos += 1;
  } else {
    // Bare destination with balanced parentheses up to `maxUrlParenDepth`.
    const urlStart = pos;
    let parenDepth = 0;
    while (pos < to) {
      const ch = source[pos]!;
      if (ch === "\\" && pos + 1 < to && escapable.has(source[pos + 1]!)) {
        pos += 2;
        continue;
      }
      if (endsUrl(ch)) break;
      if (ch === "(") {
        parenDepth += 1;
        if (parenDepth > maxUrlParenDepth) return undefined;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      pos += 1;
    }
    if (parenDepth !== 0) return undefined;
    rawUrl = unescapeUrl(source.slice(urlStart, pos));
  }

  if (rawUrl === "" || hasControlOrFormatChar(rawUrl)) return undefined;

  // Optional whitespace + optional title (`"..."`, `'...'`, `(...)`) + `)`.
  const afterDest = pos;
  while (pos < to && isWhitespace(source[pos])) {
    pos += 1;
  }
  if (pos < to && pos > afterDest) {
    const quote = source[pos];
    if (quote === '"' || quote === "'" || quote === "(") {
      const closeQuote = quote === "(" ? ")" : quote;
      pos += 1;
      while (pos < to && source[pos] !== closeQuote) {
        if (source[pos] === "\\" && pos + 1 < to && escapable.has(source[pos + 1]!)) {
          pos += 2;
          continue;
        }
        if (quote === "(" && source[pos] === "(") return undefined;
        pos += 1;
      }
      if (pos >= to || source[pos] !== closeQuote) return undefined;
      pos += 1;
      while (pos < to && isWhitespace(source[pos])) {
        pos += 1;
      }
    }
  }

  if (pos >= to || source[pos] !== ")") return undefined;
  return { labelEnd, end: pos + 1, url: rawUrl };
};

/** How many brackets a link's label may hold in a file, for a picture that is a link. */
const maxFileLabelNesting = 2;
const maxLooseTargetChars = 500;

/**
 * A link only a file writes: through a reference (`[label][1]`, `[1]`), or to
 * a path CommonMark refuses because it holds spaces (`[label](./my notes.md)`).
 */
const readFileLink = (
  tables: InlineTables,
  start: number,
  to: number,
  references: ReadonlyMap<string, string>,
  used: Set<string> | undefined,
): MarkdownLinkMatch | undefined => {
  const { source } = tables;
  const labelEnd = readLabelEnd(tables, start, to, maxFileLabelNesting);
  if (labelEnd < start + 2) return undefined;
  const after = labelEnd + 1 < to ? source[labelEnd + 1] : undefined;
  if (after === "(") {
    const close = tables.nextCloseParen[labelEnd + 2]!;
    if (close >= to || close - labelEnd > maxLooseTargetChars) return undefined;
    const target = source.slice(labelEnd + 2, close).trim();
    return looksLikeTarget(target) ? { labelEnd, end: close + 1, url: target } : undefined;
  }
  if (references.size === 0) return undefined;
  let end = labelEnd + 1;
  let name = source.slice(start + 1, labelEnd);
  if (after === "[") {
    const close = tables.nextCloseBracket[labelEnd + 2]!;
    if (close >= to || close - labelEnd > maxLooseTargetChars) return undefined;
    end = close + 1;
    name = close === labelEnd + 2 ? name : source.slice(labelEnd + 2, close);
  }
  const key = referenceKey(name);
  const url = references.get(key);
  if (url !== undefined) used?.add(key);
  return url === undefined ? undefined : { labelEnd, end, url };
};

/** Reads `<https://...>`, `<http://...>`, or `<mailto:...>`. */
const readAutolink = (
  source: string,
  start: number,
  to: number,
): { readonly end: number; readonly url: string } | undefined => {
  let pos = start + 1;
  while (pos < to) {
    const ch = source[pos]!;
    if (ch === ">") break;
    if (ch === "<" || endsUrl(ch)) return undefined;
    pos += 1;
  }
  if (pos >= to || source[pos] !== ">") return undefined;
  const candidate = source.slice(start + 1, pos);
  if (candidate === "") return undefined;
  const lower = candidate.toLowerCase();
  if (
    !lower.startsWith("http://") &&
    !lower.startsWith("https://") &&
    !lower.startsWith("mailto:")
  ) {
    return undefined;
  }
  if (!isSafeDocLinkUrl(candidate)) return undefined;
  return { end: pos + 1, url: candidate };
};

/**
 * Reads a bare `http://` or `https://` URL run, trimming trailing sentence
 * punctuation and unbalanced brackets. Always returns the full scanned `end`
 * (with `url: undefined` when refused) so `parseInlineRange` advances past
 * invalid runs in linear time rather than re-scanning them on every `http://`.
 */
const readBareHttpUrl = (
  source: string,
  start: number,
  from: number,
  to: number,
): { readonly end: number; readonly url: string | undefined } | undefined => {
  if (start > from && isWordCharacter(source[start - 1])) return undefined;
  const prefix = source.slice(start, start + 8).toLowerCase();
  if (!prefix.startsWith("http://") && !prefix.startsWith("https://")) return undefined;

  let scannedEnd = start;
  const bracketCounts = new Map<string, number>();
  while (scannedEnd < to && !endsBareUrl(source[scannedEnd]!)) {
    const ch = source[scannedEnd]!;
    if (ch === "\\" && scannedEnd + 1 < to && escapable.has(source[scannedEnd + 1]!)) {
      break;
    }
    if (balancedClosingBrackets.has(ch) || balancedOpeningBrackets.has(ch)) {
      bracketCounts.set(ch, (bracketCounts.get(ch) ?? 0) + 1);
    }
    scannedEnd += 1;
  }

  let end = scannedEnd;
  while (end > start) {
    const last = source[end - 1]!;
    const opening = balancedClosingBrackets.get(last);
    if (trailingUrlPunctuation.has(last)) {
      end -= 1;
    } else if (
      opening !== undefined &&
      (bracketCounts.get(last) ?? 0) > (bracketCounts.get(opening) ?? 0)
    ) {
      bracketCounts.set(last, (bracketCounts.get(last) ?? 0) - 1);
      end -= 1;
    } else {
      break;
    }
  }

  if (end <= start) return { end: scannedEnd, url: undefined };
  const candidate = source.slice(start, end);
  if (!isSafeDocLinkUrl(candidate)) return { end: scannedEnd, url: undefined };
  return { end, url: candidate };
};

type DelimChar = "*" | "_" | "~";
type EmphasisMarkKind = "bold" | "italic" | "strike";

interface DelimToken {
  readonly kind: "delim";
  readonly char: DelimChar;
  count: number;
  readonly origCount: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
}

/**
 * Whether `url` has a syntactically valid URI scheme (such as `t3-thread:`,
 * `slack:`, `vscode:`, `javascript:`, `data:`, `file:`) that `isSafeDocLinkUrl`
 * does not allow. Non-URI targets like `/relative/path` or `bar` return `false`
 * so plain text/code stays untouched.
 */
const hasUnsupportedLinkScheme = (url: string): boolean => {
  const trimmed = url.trim();
  if (trimmed === "" || isSafeDocLinkUrl(trimmed)) return false;
  try {
    return new URL(trimmed).protocol !== "";
  } catch {
    return false;
  }
};

type InlineToken =
  | { readonly kind: "text"; text: string }
  | { readonly kind: "code"; readonly text: string }
  | {
      readonly kind: "link";
      readonly url: string;
      readonly labelStart: number;
      readonly labelEnd: number;
    }
  | {
      readonly kind: "inert-link";
      readonly labelStart: number;
      readonly labelEnd: number;
    }
  | { readonly kind: "direct-link"; readonly url: string; readonly text: string }
  | { readonly kind: "tag"; readonly mark: EmphasisMarkKind; readonly opens: boolean }
  | DelimToken;

const specialInlineChars: ReadonlySet<string> = new Set([
  "\\",
  "`",
  "*",
  "_",
  "~",
  "[",
  "!",
  "<",
  "h",
  "H",
]);

/** What a picture without a description reads as. */
const unnamedPicture = "Picture";

const lineBreakTag = /<br\s{0,8}\/?>/iy;

/** Where the `<br>` at `index` ends, or `null` when there is none before `to`. */
const lineBreakTagAt = (source: string, index: number, to: number): number | null => {
  lineBreakTag.lastIndex = index;
  const end = lineBreakTag.test(source) ? lineBreakTag.lastIndex : null;
  return end !== null && end <= to ? end : null;
};

const emphasisTag = /<(\/?)(strong|em|del)>/y;
const emphasisOfTag: Readonly<Record<string, EmphasisMarkKind>> = {
  strong: "bold",
  em: "italic",
  del: "strike",
};

/** Reads the emphasis tags of one text from its start to its end; one that nothing closes is text. */
const emphasisTagReader = (source: string, to: number) => {
  const open = new Map<string, number>();
  /** Where each closing tag comes next, kept so that no search runs over the same text twice. */
  const closings = new Map<string, number>();
  return (index: number) => {
    emphasisTag.lastIndex = index;
    const [tag, slash, name] = emphasisTag.exec(source) ?? [];
    const mark = name === undefined ? undefined : emphasisOfTag[name];
    if (tag === undefined || name === undefined || mark === undefined || index + tag.length > to) {
      return null;
    }
    const depth = open.get(name) ?? 0;
    const opens = slash === "";
    if (opens) {
      let closing = closings.get(name) ?? 0;
      if (closing <= index) {
        const found = source.indexOf(`</${name}>`, index);
        closing = found === -1 || found >= to ? Infinity : found;
        closings.set(name, closing);
      }
      if (closing === Infinity) return null;
    } else if (depth === 0) {
      return null;
    }
    open.set(name, depth + (opens ? 1 : -1));
    return { end: index + tag.length, token: { kind: "tag", mark, opens } as const };
  };
};

const appendPlainToken = (tokens: InlineToken[], text: string): void => {
  if (text === "") return;
  const last = tokens.at(-1);
  if (last?.kind === "text") {
    last.text += text;
  } else {
    tokens.push({ kind: "text", text });
  }
};

interface DelimNode {
  readonly tokenIndex: number;
  readonly token: DelimToken;
  prev: DelimNode | null;
  next: DelimNode | null;
}

/**
 * CommonMark delimiter-stack matching with `openersBottom` so even hostile
 * runs of unmatched `*`/`_`/`~` execute in linear time.
 */
const matchDelimiters = (
  tokens: ReadonlyArray<InlineToken>,
  ctx: ParseContext,
): {
  readonly opens: Map<number, EmphasisMarkKind[]>;
  readonly closes: Map<number, EmphasisMarkKind[]>;
} => {
  const opens = new Map<number, EmphasisMarkKind[]>();
  const closes = new Map<number, EmphasisMarkKind[]>();

  let head: DelimNode | null = null;
  let tail: DelimNode | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "delim") continue;
    const node: DelimNode = { tokenIndex: i, token, prev: tail, next: null };
    if (tail !== null) {
      tail.next = node;
    } else {
      head = node;
    }
    tail = node;
  }

  const removeNode = (node: DelimNode): void => {
    if (node.prev !== null) {
      node.prev.next = node.next;
    } else {
      head = node.next;
    }
    if (node.next !== null) {
      node.next.prev = node.prev;
    } else {
      tail = node.prev;
    }
  };

  // Lower-bound token indices keyed by `${char}:${origCount % 3}:${canOpen ? 1 : 0}`.
  // Storing numeric `tokenIndex` (strictly increasing along the list) ensures node
  // removals never invalidate the bound.
  const openersBottom = new Map<string, number>();

  let closer: DelimNode | null = head;
  while (closer !== null) {
    if (!closer.token.canClose) {
      closer = closer.next;
      continue;
    }

    const closerToken = closer.token;
    const key = `${closerToken.char}:${String(closerToken.origCount % 3)}:${closerToken.canOpen ? "1" : "0"}`;
    const bottomIndex = openersBottom.get(key) ?? -1;

    let opener: DelimNode | null = closer.prev;
    let found = false;
    while (opener !== null && opener.tokenIndex > bottomIndex) {
      const openerToken = opener.token;
      if (openerToken.char === closerToken.char && openerToken.canOpen) {
        const oddMatch =
          (openerToken.canClose || closerToken.canOpen) &&
          closerToken.origCount % 3 !== 0 &&
          (openerToken.origCount + closerToken.origCount) % 3 === 0;
        const strikeOk =
          closerToken.char !== "~" || (openerToken.count === 2 && closerToken.count === 2);
        if (!oddMatch && strikeOk) {
          found = true;
          break;
        }
      }
      opener = opener.prev;
    }

    if (!found || opener === null) {
      openersBottom.set(key, Math.max(bottomIndex, closer.prev?.tokenIndex ?? -1));
      const next = closer.next;
      if (!closerToken.canOpen) {
        removeNode(closer);
      }
      closer = next;
      continue;
    }

    const openerToken = opener.token;
    const use =
      closerToken.char === "~" ? 2 : openerToken.count >= 2 && closerToken.count >= 2 ? 2 : 1;
    const markKind: EmphasisMarkKind =
      closerToken.char === "~" ? "strike" : use === 2 ? "bold" : "italic";

    openerToken.count -= use;
    closerToken.count -= use;
    ctx.hasMarkdownFormatting = true;

    const openList = opens.get(opener.tokenIndex);
    if (openList === undefined) {
      opens.set(opener.tokenIndex, [markKind]);
    } else {
      // Inner pairs match first; push in O(1) and reverse once after matching so outer
      // opens precede inner opens (LIFO with closes) without quadratic `unshift` shifts.
      openList.push(markKind);
    }
    const closeList = closes.get(closer.tokenIndex);
    if (closeList === undefined) {
      closes.set(closer.tokenIndex, [markKind]);
    } else {
      closeList.push(markKind);
    }

    // Drop any unmatched delimiters strictly between opener and closer.
    let between = opener.next;
    while (between !== null && between !== closer) {
      const nextBetween = between.next;
      removeNode(between);
      between = nextBetween;
    }

    if (openerToken.count === 0) {
      removeNode(opener);
    }
    if (closerToken.count === 0) {
      const next = closer.next;
      removeNode(closer);
      closer = next;
    }
  }

  for (const openList of opens.values()) {
    if (openList.length > 1) {
      openList.reverse();
    }
  }

  return { opens, closes };
};

const addMarkSafely = (
  marks: ReadonlyArray<Mark>,
  mark: Mark,
  schema: Schema,
): ReadonlyArray<Mark> => {
  const linkType = schema.marks["link"];
  // `code` has `excludes: "_"`. Inside a link label, preserve the `link` mark
  // rather than letting `code` drop it so the link stays clickable and passes `node.check()`.
  if (
    mark.type.name === "code" &&
    linkType !== undefined &&
    mark.type.excludes(linkType) &&
    marks.some((existing) => existing.type === linkType)
  ) {
    return marks;
  }
  return mark.addToSet(marks);
};

const emitTextWithBreaks = (
  out: ProseMirrorNode[],
  text: string,
  marks: ReadonlyArray<Mark>,
  schema: Schema,
): void => {
  if (text === "") return;
  const hardBreakType = schema.nodes["hardBreak"];
  if (!text.includes("\n") || hardBreakType === undefined) {
    out.push(schema.text(text, marks));
    return;
  }
  const parts = text.split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part !== "") {
      out.push(schema.text(part, marks));
    }
    if (i < parts.length - 1) {
      out.push(hardBreakType.create());
    }
  }
};

const parseInlines = (text: string, ctx: ParseContext): ProseMirrorNode[] => {
  if (text === "") return [];
  const tables = buildInlineTables(text);
  return parseInlineRange(tables, 0, text.length, true, Mark.none, ctx);
};

const parseInlineRange = (
  tables: InlineTables,
  from: number,
  to: number,
  allowLinks: boolean,
  baseMarks: ReadonlyArray<Mark>,
  ctx: ParseContext,
): ProseMirrorNode[] => {
  const { source } = tables;
  const { schema } = ctx;
  const tokens: InlineToken[] = [];
  const readTag = ctx.agent === null ? null : emphasisTagReader(source, to);
  let index = from;

  while (index < to) {
    const ch = source[index]!;

    if (!specialInlineChars.has(ch)) {
      let end = index + 1;
      while (end < to && !specialInlineChars.has(source[end]!)) {
        end += 1;
      }
      appendPlainToken(tokens, source.slice(index, end));
      index = end;
      continue;
    }

    if (ch === "\\") {
      const next = source[index + 1];
      if (index + 1 < to && next !== undefined && escapable.has(next)) {
        // Backslash escapes do not flip `hasMarkdownFormatting` by themselves,
        // so plain paths/text with backslashes return `null` from `parseMarkdownToSlice`.
        appendPlainToken(tokens, next);
        index += 2;
      } else {
        appendPlainToken(tokens, "\\");
        index += 1;
      }
      continue;
    }

    if (ch === "`") {
      let runEnd = index;
      while (runEnd < to && source[runEnd] === "`") {
        runEnd += 1;
      }
      const runLength = runEnd - index;
      const closing = findClosingBackticks(tables, index, runLength, to);
      if (closing === undefined) {
        appendPlainToken(tokens, source.slice(index, runEnd));
        index = runEnd;
      } else {
        tokens.push({ kind: "code", text: codeSpanText(source.slice(runEnd, closing)) });
        ctx.hasMarkdownFormatting = true;
        index = closing + runLength;
      }
      continue;
    }

    if (ch === "!" && index + 1 < to && source[index + 1] === "[") {
      const imgLike = readMarkdownLink(tables, index + 1, to, true);
      if (imgLike !== undefined && ctx.agent !== null && imgLike.url.startsWith("zeke:")) {
        ctx.agent.misplaced.push(imgLike.url);
        index = imgLike.end;
      } else if (imgLike !== undefined && ctx.file !== null) {
        ctx.file.leftOut.pictures += 1;
        const hasWords = source.slice(index + 2, imgLike.labelEnd).trim() !== "";
        const isLink = allowLinks && isSafeDocLinkUrl(imgLike.url);
        if (hasWords) {
          const label = { labelStart: index + 2, labelEnd: imgLike.labelEnd };
          tokens.push(
            isLink
              ? { kind: "link", url: imgLike.url.trim(), ...label }
              : { kind: "inert-link", ...label },
          );
        } else if (isLink) {
          tokens.push({ kind: "direct-link", url: imgLike.url.trim(), text: unnamedPicture });
        } else {
          appendPlainToken(tokens, unnamedPicture);
        }
        index = imgLike.end;
      } else if (imgLike !== undefined) {
        // Markdown images (including empty-alt `![](url)`) never create `docImage` nodes
        // or links; keep safely literal and prevent Tiptap's link paste rule from mangling
        // the URL inside `(...)`.
        appendPlainToken(tokens, source.slice(index, imgLike.end));
        ctx.hasMarkdownFormatting = true;
        index = imgLike.end;
      } else {
        appendPlainToken(tokens, "!");
        index += 1;
      }
      continue;
    }

    if (ch === "[") {
      const link =
        ctx.file !== null
          ? (readMarkdownLink(tables, index, to, false, maxFileLabelNesting) ??
            readFileLink(tables, index, to, ctx.file.references, ctx.agent?.usedReferences))
          : allowLinks
            ? readMarkdownLink(tables, index, to)
            : undefined;
      if (link === undefined) {
        appendPlainToken(tokens, "[");
        index += 1;
      } else if (ctx.agent !== null && link.url.startsWith("zeke:")) {
        // Without its exclamation mark, or through a reference.
        ctx.agent.misplaced.push(link.url);
        index = link.end;
      } else if (allowLinks && isSafeDocLinkUrl(link.url)) {
        tokens.push({
          kind: "link",
          url: link.url.trim(),
          labelStart: index + 1,
          labelEnd: link.labelEnd,
        });
        ctx.hasMarkdownFormatting = true;
        index = link.end;
      } else if (
        (ctx.file !== null || hasUnsupportedLinkScheme(link.url)) &&
        source.slice(index + 1, link.labelEnd).trim() !== ""
      ) {
        if (ctx.file !== null && !isSafeDocLinkUrl(link.url)) ctx.file.leftOut.links = true;
        // Unsupported URI schemes (e.g. `t3-thread://`, `slack://`, `javascript:`)
        // render their readable label as inert text with no link mark.
        tokens.push({
          kind: "inert-link",
          labelStart: index + 1,
          labelEnd: link.labelEnd,
        });
        ctx.hasMarkdownFormatting = true;
        index = link.end;
      } else {
        appendPlainToken(tokens, source.slice(index, link.end));
        index = link.end;
      }
      continue;
    }

    if (ch === "<") {
      const lineBreak = ctx.file === null ? null : lineBreakTagAt(source, index, to);
      if (lineBreak !== null) {
        appendPlainToken(tokens, "\n");
        index = lineBreak;
        continue;
      }
      const tag = readTag?.(index) ?? null;
      if (tag !== null) {
        tokens.push(tag.token);
        index = tag.end;
        continue;
      }
      const autolink = allowLinks ? readAutolink(source, index, to) : undefined;
      if (autolink !== undefined) {
        tokens.push({ kind: "direct-link", url: autolink.url, text: autolink.url });
        ctx.hasMarkdownFormatting = true;
        index = autolink.end;
      } else {
        appendPlainToken(tokens, "<");
        index += 1;
      }
      continue;
    }

    if (ch === "h" || ch === "H") {
      const bare = allowLinks ? readBareHttpUrl(source, index, from, to) : undefined;
      if (bare !== undefined) {
        if (bare.url === undefined) {
          appendPlainToken(tokens, source.slice(index, bare.end));
        } else {
          // Bare URLs alone do not set `hasMarkdownFormatting` so standalone URL
          // pastes continue to trigger `LinkPreviewPaste`.
          tokens.push({ kind: "direct-link", url: bare.url, text: bare.url });
        }
        index = bare.end;
      } else {
        appendPlainToken(tokens, ch);
        index += 1;
      }
      continue;
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      let runEnd = index;
      while (runEnd < to && source[runEnd] === ch) {
        runEnd += 1;
      }
      const count = runEnd - index;
      // Only `~~` (length 2) is strikethrough; single `~` (`~50 ~60`) stays literal.
      if (ch === "~" && count !== 2) {
        appendPlainToken(tokens, source.slice(index, runEnd));
        index = runEnd;
        continue;
      }

      const before = index > from ? source[index - 1] : " ";
      const after = runEnd < to ? source[runEnd] : " ";
      const beforeSpace = isWhitespace(before);
      const afterSpace = isWhitespace(after);
      const beforePunct = isUnicodePunctuation(before);
      const afterPunct = isUnicodePunctuation(after);

      const leftFlanking = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
      const rightFlanking = !beforeSpace && (!beforePunct || afterSpace || afterPunct);

      const canOpen = ch === "_" ? leftFlanking && (!rightFlanking || beforePunct) : leftFlanking;
      const canClose = ch === "_" ? rightFlanking && (!leftFlanking || afterPunct) : rightFlanking;

      if (!canOpen && !canClose) {
        appendPlainToken(tokens, source.slice(index, runEnd));
      } else {
        tokens.push({ kind: "delim", char: ch, count, origCount: count, canOpen, canClose });
      }
      index = runEnd;
      continue;
    }

    appendPlainToken(tokens, ch);
    index += 1;
  }

  const { opens, closes } = matchDelimiters(tokens, ctx);
  const out: ProseMirrorNode[] = [];
  let boldDepth = 0;
  let italicDepth = 0;
  let strikeDepth = 0;
  const openStack: Array<EmphasisMarkKind | null> = [];

  const activeMarks = (): ReadonlyArray<Mark> => {
    let marks = baseMarks;
    const boldType = schema.marks["bold"];
    const italicType = schema.marks["italic"];
    const strikeType = schema.marks["strike"];
    if (boldDepth > 0 && boldType !== undefined) {
      marks = addMarkSafely(marks, boldType.create(), schema);
    }
    if (italicDepth > 0 && italicType !== undefined) {
      marks = addMarkSafely(marks, italicType.create(), schema);
    }
    if (strikeDepth > 0 && strikeType !== undefined) {
      marks = addMarkSafely(marks, strikeType.create(), schema);
    }
    return marks;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "text") {
      emitTextWithBreaks(out, token.text, activeMarks(), schema);
      continue;
    }
    if (token.kind === "tag") {
      const step = token.opens ? 1 : -1;
      if (token.mark === "bold") boldDepth += step;
      else if (token.mark === "italic") italicDepth += step;
      else strikeDepth += step;
      continue;
    }
    if (token.kind === "code") {
      const codeType = schema.marks["code"];
      const marks =
        codeType !== undefined
          ? addMarkSafely(activeMarks(), codeType.create(), schema)
          : activeMarks();
      if (token.text !== "") {
        out.push(schema.text(token.text, marks));
      }
      continue;
    }
    if (token.kind === "direct-link") {
      const linkType = schema.marks["link"];
      const marks =
        linkType !== undefined
          ? addMarkSafely(activeMarks(), linkType.create({ href: token.url }), schema)
          : activeMarks();
      emitTextWithBreaks(out, token.text, marks, schema);
      continue;
    }
    if (token.kind === "link") {
      const linkType = schema.marks["link"];
      const linkMarks =
        linkType !== undefined
          ? addMarkSafely(activeMarks(), linkType.create({ href: token.url }), schema)
          : activeMarks();
      const children = parseInlineRange(
        tables,
        token.labelStart,
        token.labelEnd,
        false,
        linkMarks,
        ctx,
      );
      for (const child of children) out.push(child);
      continue;
    }
    if (token.kind === "inert-link") {
      const children = parseInlineRange(
        tables,
        token.labelStart,
        token.labelEnd,
        false,
        activeMarks(),
        ctx,
      );
      for (const child of children) out.push(child);
      continue;
    }

    // Delimiter token: apply closes -> emit leftover literal chars -> apply opens.
    const closing = closes.get(i);
    if (closing !== undefined) {
      for (let c = 0; c < closing.length; c += 1) {
        const applied = openStack.pop();
        if (applied === "bold" && boldDepth > 0) boldDepth -= 1;
        else if (applied === "italic" && italicDepth > 0) italicDepth -= 1;
        else if (applied === "strike" && strikeDepth > 0) strikeDepth -= 1;
      }
    }
    if (token.count > 0) {
      emitTextWithBreaks(out, token.char.repeat(token.count), activeMarks(), schema);
    }
    const opening = opens.get(i);
    if (opening !== undefined) {
      for (const kind of opening) {
        if (openStack.length < maxEmphasisDepth) {
          openStack.push(kind);
          if (kind === "bold") boldDepth += 1;
          else if (kind === "italic") italicDepth += 1;
          else strikeDepth += 1;
        } else {
          openStack.push(null);
        }
      }
    }
  }

  return out;
};
