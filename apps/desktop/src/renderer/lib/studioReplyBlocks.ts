import { cutsOf, withoutCode } from "./openMarks.ts";
import {
  type MarkdownBlock,
  parseMarkdownBlocks,
} from "../components/file-preview/markdown-content.tsx";

/**
 * How much of a reply that is still being written can be shown without any of
 * it changing later: whole blocks. A list is finished an item at a time, long
 * code a few lines at a time, and a heading only with what is under it.
 */

/** What is being written after that. */
export type StudioComing = "start" | "paragraph" | "list" | "table" | "code";

export interface StudioReplyParts {
  /** The length of the text up to the end of what is finished. */
  readonly blocksEnd: number;
  /** The same with the finished sentences of the block after it; at least `blocksEnd`. */
  readonly sentencesEnd: number;
  readonly coming: StudioComing;
}

/** Long code shows this many lines at a time. */
const codeLinesAtOnce = 12;

/** A last line that can still turn out to be another block: a list's item, a heading, a fence. */
const canBeOther = /^\s*(?:\d{1,9}\.?|[-*+]|#{1,6}|[-*_]{2,}|[`~]{2,}.*)\s*$/;

/** Whether `line` can be a table's first: in code a `|` splits nothing. */
const canHeadTable = (line: string) => line.includes("|") && withoutCode(line).includes("|");

/** The part of an open block that stays in it: not a line that may yet be a table's first. */
const settledPart = (text: string): string => {
  const lines = text.split("\n");
  const last = lines.length - 1;
  const from = canHeadTable(lines[last - 1] ?? "") ? last - 1 : last;
  return canHeadTable(lines[from] ?? "") || canBeOther.test(lines[last] ?? "")
    ? lines.slice(0, from).join("\n")
    : text;
};

/** Where a sentence ends: not at "e.g. a" nor "No. of", which a small letter follows. */
const sentenceEnds =
  /(?<![.!?…])[.!?…]+["'”’)\]*_`]*(?=\s+[^\s\p{Ll}]|\s*$)|[。！？।؟۔]+[”’」』）]*/gu;

/**
 * Where the last whole sentence of `text` ends, or 0. Its very end counts only
 * when `isAtRest`, and then a colon ends one too: "Here is the plan:".
 */
const sentencesIn = (text: string, isAtRest: boolean): number => {
  // The number of a list's item is no sentence.
  const start = /^\s*(?:[-*+]|\d{1,9}\.)\s+/.exec(text)?.[0].length ?? 0;
  const last = text.trimEnd().length;
  const ends = [...text.slice(start).matchAll(sentenceEnds)]
    .map((end) => start + end.index + end[0].length)
    .filter((end) => end < last || isAtRest);
  if (isAtRest && text[last - 1] === ":") {
    ends.push(last);
  }
  let line = { start: Number.POSITIVE_INFINITY, canCut: cutsOf("") };
  for (const end of ends.toReversed()) {
    if (end <= line.start) {
      const lineStart = text.lastIndexOf("\n", end - 1) + 1;
      const lineEnd = text.indexOf("\n", end);
      line = {
        start: lineStart,
        canCut: cutsOf(text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)),
      };
    }
    if (line.canCut(end - line.start)) return end;
  }
  return 0;
};

/**
 * The line up to which the text's last block is finished, or its first one.
 * `ended` is how many lines have ended: the one after them can still change.
 */
const finishedLineOf = (block: MarkdownBlock, ended: number, isAtRest: boolean): number => {
  const { kind, startLine, endLine } = block;
  switch (kind) {
    case "code": {
      if (block.isClosed && (endLine <= ended || isAtRest)) return endLine;
      const codeLines = Math.min(endLine, ended) - startLine - 1;
      const shown = Math.floor(codeLines / codeLinesAtOnce) * codeLinesAtOnce;
      return shown > 0 ? startLine + 1 + shown : startLine;
    }
    case "list":
      // Each item is one line.
      return Math.max(startLine, Math.min(endLine, ended));
    case "hr":
      return endLine <= ended ? endLine : startLine;
    case "heading":
      return startLine;
    default:
      // Only an empty line ends it.
      return endLine < ended ? endLine : startLine;
  }
};

/**
 * `isAtRest`: the agent has paused, so what looks finished at the very end of
 * the text is taken for finished.
 */
export const studioReplyParts = (text: string, isAtRest = false): StudioReplyParts => {
  const lines = text.split("\n");
  const ended = lines.length - 1;
  const ending = lines[ended] ?? "";
  const lengthOf = (line: number) =>
    Math.min(text.length, lines.slice(0, line).join("\n").length + (line > 0 ? 1 : 0));

  const blocks = [...parseMarkdownBlocks(text)];
  const last = blocks.at(-1);
  if (last === undefined) {
    return { blocksEnd: 0, sentencesEnd: 0, coming: "start" };
  }
  // Its last row has its last cell, so only another row can follow.
  const isWholeTable =
    last.kind === "table" &&
    isAtRest &&
    text.trimEnd().endsWith("|") &&
    Boolean(last.rows.at(-1)?.at(-1));
  let line = isWholeTable ? last.endLine : finishedLineOf(last, ended, isAtRest);
  const isOpen = line < last.endLine;

  // What the line that is being written can still make of the ones before it:
  // another row of a table, or a table of what looked like words.
  const before = blocks.findLast(({ endLine }) => endLine <= ended && endLine === ended);
  const hasOuterPipes = (lines[before?.startLine ?? 0] ?? "").trimStart().startsWith("|");
  const isRowPerhaps =
    before?.kind === "table" &&
    ending.trim() !== "" &&
    (!hasOuterPipes || sentencesIn(ending, isAtRest) === 0);
  const isHeaderPerhaps =
    (before?.kind === "paragraph" || before?.kind === "list" || last.kind === "list") &&
    canHeadTable(lines[ended - 1] ?? "") &&
    /^[\s|:-]*$/.test(ending);
  const latest = isRowPerhaps
    ? (before?.startLine ?? 0)
    : isHeaderPerhaps
      ? before?.kind === "paragraph"
        ? before.startLine
        : ended - 1
      : lines.length;
  if (line === last.startLine || line > latest) {
    line = Math.min(line, latest);
    while (blocks.length > 0 && (blocks.at(-1)?.startLine ?? 0) >= line) blocks.pop();
    while (blocks.at(-1)?.kind === "heading") blocks.pop();
    line = Math.min(line, blocks.at(-1)?.endLine ?? 0);
  }
  const blocksEnd = lengthOf(line);

  const openLine = last.kind === "list" ? ended : last.startLine;
  const hasSentences =
    isOpen &&
    !isRowPerhaps &&
    !isHeaderPerhaps &&
    (last.kind === "paragraph" || last.kind === "quote" || last.kind === "list");
  const sentences = hasSentences
    ? sentencesIn(settledPart(text.slice(lengthOf(openLine))), isAtRest)
    : 0;

  const coming = (): StudioComing => {
    if (last.kind === "list") return "list";
    if (isOpen && (last.kind === "code" || last.kind === "table")) return last.kind;
    if (isOpen && (lines[last.startLine] ?? "").trimStart().startsWith("|")) return "table";
    return blocksEnd === 0 ? "start" : "paragraph";
  };
  return {
    blocksEnd,
    sentencesEnd: sentences === 0 ? blocksEnd : lengthOf(openLine) + sentences,
    coming: coming(),
  };
};
