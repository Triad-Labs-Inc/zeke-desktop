import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { isSafeDocLinkUrl } from "./docLinks.ts";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { type DocTableAlignment, normalizeDocTableAlignment } from "./docTableNodes.ts";

/**
 * A doc as GitHub-flavoured Markdown: a person's download, and what an agent
 * can be shown of a doc. It says everything a doc says but its comments,
 * and what Markdown has no words for as closely as it can:
 *
 * - A picture is its description in italics (`*Picture: …*`): Markdown holds
 *   no bytes, and a doc's pictures have no address anyone could open.
 * - A merged cell keeps its text in its first place, and the places it covers
 *   are empty. A table without a heading row gets an empty one.
 * - Emphasis that `*` and `~~` cannot close, such as half a word that ends in
 *   a full stop, is written as `<strong>`, `<em>` or `<del>`.
 */

type Emphasis = "bold" | "italic" | "strike";

const emphases: Readonly<Record<Emphasis, { readonly sign: string; readonly tag: string }>> = {
  strike: { sign: "~~", tag: "del" },
  bold: { sign: "**", tag: "strong" },
  italic: { sign: "*", tag: "em" },
};

/** A piece of a line under one set of marks, already escaped. */
interface Piece {
  readonly text: string;
  readonly marks: ReadonlySet<string>;
}

const lineBreak = "\\\n";
const linkMark = (href: string) => `link ${href}`;

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);
const isPunctuation = (character: string | undefined) =>
  character !== undefined && /[\p{P}\p{S}]/u.test(character);

/** `text` with every character Markdown would read as its own escaped. */
const escapeText = (text: string): string =>
  text
    .replace(/[\\`*[\]~_]/g, (sign, at: number) =>
      sign === "_" && isWordCharacter(text[at - 1]) && isWordCharacter(text[at + 1])
        ? sign
        : `\\${sign}`,
    )
    .replace(/<(?=[A-Za-z/!?])/g, "\\<")
    .replace(/&(?=#?\w+;)/g, "\\&")
    .replace(/\r\n?|\n/g, lineBreak);

const bareAddress = /(\bhttps?:\/\/[^\s<>\\]*[^\s<>\\.,:;!?'"()[\]{}*_~`|])/i;

/** `text` outside a link, its web addresses marked off so none takes in what comes after it. */
const escapePlainText = (text: string): string =>
  text
    .split(bareAddress)
    .map((part, index) => (index % 2 === 1 ? `<${part}>` : escapeText(part)))
    .join("");

/** How many backticks stand in a row in `text` at most. */
const longestFence = (text: string): number => {
  let longest = 0;
  let run = 0;
  for (let at = 0; at < text.length; at += 1) {
    run = text[at] === "`" ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
};

/** `text` as a code span, fenced by more backticks than it holds in a row. */
const codeSpan = (raw: string): string => {
  const text = raw.replace(/\s*\n\s*/g, " ");
  const fence = "`".repeat(longestFence(text) + 1);
  const needsRoom = /^`|`$/.test(text) || (/^ .* $/.test(text) && text.trim() !== "");
  return needsRoom ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
};

const addressOf = (href: string): string =>
  href
    .trim()
    .replace(
      /[\s<>()\\|]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );

const hrefOf = (marks: ReadonlyArray<Mark>): string | null => {
  const href: unknown = marks.find((mark) => mark.type.name === "link")?.attrs["href"];
  return typeof href === "string" && isSafeDocLinkUrl(href) ? href : null;
};

const pieceOf = (node: ProseMirrorNode): Piece => {
  const marks = new Set<string>();
  const href = hrefOf(node.marks);
  if (href !== null) marks.add(linkMark(href));
  let isCode = false;
  for (const { type } of node.marks) {
    if (type.name === "code") isCode = true;
    else if (Object.hasOwn(emphases, type.name)) marks.add(type.name);
  }
  if (!node.isText) return { text: lineBreak, marks };
  const text = node.text ?? "";
  if (isCode) return { text: codeSpan(text), marks };
  return { text: href === null ? escapePlainText(text) : escapeText(text), marks };
};

/** The white space and line breaks at both ends of `text`, which no mark may hold, and the rest. */
const withoutEnds = (text: string) => {
  const isBlank = (at: number) =>
    /\s/.test(text[at]!) || (text[at] === "\\" && text[at + 1] === "\n");
  let start = 0;
  let end = text.length;
  while (start < end && isBlank(start)) start += 1;
  while (end > start && isBlank(end - 1)) end -= 1;
  return { start: text.slice(0, start), inner: text.slice(start, end), end: text.slice(end) };
};

/** `inner` in bold, italics or struck through, between the characters `before` and `after`. */
const emphasized = (
  emphasis: Emphasis,
  inner: string,
  before: string | undefined,
  after: string | undefined,
): string => {
  const { sign, tag } = emphases[emphasis];
  // Signs of an emphasis inside this one run into this one's, so what counts is what they hold.
  const plain = sign === "~~" ? inner : inner.replace(/^\*+|\*+$/g, "");
  const opens = !(isWordCharacter(before) && isPunctuation(plain[0]));
  const closes = !(isWordCharacter(after) && isPunctuation(plain.at(-1)));
  const isAlone = before !== sign[0] && after !== sign[0];
  return opens && closes && isAlone ? `${sign}${inner}${sign}` : `<${tag}>${inner}</${tag}>`;
};

/** The character `piece` starts with, once written with the marks not already `open`. */
const firstCharacterOf = ({ marks, text }: Piece, open: ReadonlySet<string>) => {
  const starting = [...marks].filter((mark) => !open.has(mark));
  if (starting.includes("bold") || starting.includes("italic")) return "*";
  return starting.includes("strike") ? "~" : starting.length > 0 ? "[" : text[0];
};

/**
 * `pieces` as one text. Of the marks a piece starts, the one that goes on
 * longest is put around the others, so marks nest as Markdown needs.
 */
const joinPieces = (
  pieces: ReadonlyArray<Piece>,
  open: ReadonlySet<string>,
  before: string | undefined,
  after: string | undefined,
): string => {
  let out = "";
  // Kept apart: reading the end of a text that still grows copies all of it each time.
  let last = before;
  const add = (text: string) => {
    if (text === "") return;
    out += text;
    last = text.at(-1);
  };
  let at = 0;
  while (at < pieces.length) {
    const piece = pieces[at]!;
    let longest: { readonly mark: string; readonly end: number } | null = null;
    for (const mark of piece.marks) {
      if (open.has(mark)) continue;
      let end = at + 1;
      while (end < pieces.length && pieces[end]!.marks.has(mark)) end += 1;
      if (longest === null || end > longest.end) longest = { mark, end };
    }
    if (longest === null) {
      const isBeforeLink = [...(pieces[at + 1]?.marks ?? [])].some(
        (mark) => !open.has(mark) && !Object.hasOwn(emphases, mark),
      );
      // Right before a link's bracket it would make a picture of the link.
      add(isBeforeLink ? piece.text.replace(/!$/, "\\!") : piece.text);
      at += 1;
      continue;
    }
    const { mark, end } = longest;
    const inside = pieces.slice(at, end);
    const next = pieces[end];
    const following = next === undefined ? after : firstCharacterOf(next, open);
    const previous = last;
    const isLink = !Object.hasOwn(emphases, mark);
    const text = isLink
      ? joinPieces(inside, new Set([...open, mark]), "[", "]")
      : joinPieces(inside, new Set([...open, mark]), previous, following);
    const { start, inner, end: rest } = withoutEnds(text);
    const isAtStart = start === "";
    const isAtEnd = rest === "";
    const wrapped =
      inner === ""
        ? ""
        : isLink
          ? linkOf(mark.slice(linkMark("").length), inner)
          : emphasized(
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `isLink` is false: a key of `emphases`
              mark as Emphasis,
              inner,
              isAtStart ? previous : " ",
              isAtEnd ? following : " ",
            );
    add(`${start}${wrapped}${rest}`);
    at = end;
  }
  return out;
};

const linkOf = (href: string, text: string): string => {
  const address = addressOf(href);
  // An address written out, as most pasted links are.
  return /^https?:/i.test(address) && escapeText(href.trim()) === text && address === href.trim()
    ? `<${address}>`
    : `[${text}](${address})`;
};

/** The text of a paragraph, a heading or a cell's paragraph, its lines without spaces at their ends. */
const inlineOf = (node: ProseMirrorNode): string => {
  const pieces: Array<Piece> = [];
  node.forEach((child) => {
    pieces.push(pieceOf(child));
  });
  return withoutEnds(joinPieces(pieces, new Set(), undefined, undefined))
    .inner.split(lineBreak)
    .map((line) => line.trim())
    .join(lineBreak);
};

/** `text` with whatever would make one of its lines a heading, a list, a quote or a rule escaped. */
const escapeLineStarts = (text: string): string =>
  text
    .replace(/^(#{1,6})(?=\s|$)/gm, "\\$1")
    .replace(/^([-+])(?=\s|$|[-:| ]+$)/gm, "\\$1")
    .replace(/^(=+\s*$|>)/gm, "\\$1")
    .replace(/^(\d{1,9})([.)])(?=\s|$)/gm, "$1\\$2");

const stringOf = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** What stands in Markdown for the picture `node`. */
const pictureOf = (node: ProseMirrorNode): string => {
  const alt = stringOf(node.attrs["alt"]);
  const caption = stringOf(node.attrs["caption"]);
  const words = alt === "" || caption === "" || alt === caption ? alt || caption : undefined;
  const description = words ?? `${alt} (${caption})`;
  return description === "" ? "*Picture*" : `*Picture: ${escapeText(description)}*`;
};

const codeBlockOf = (node: ProseMirrorNode): string => {
  const text = node.textContent;
  const fence = "`".repeat(Math.max(3, longestFence(text) + 1));
  const language = stringOf(node.attrs["language"]).replace(/[`\s].*$/, "");
  return `${fence}${language}\n${text === "" ? "" : `${text}\n`}${fence}`;
};

const spanOf = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : 1;

const signOfAlignment: Readonly<Record<DocTableAlignment, string>> = {
  left: ":---",
  center: ":---:",
  right: "---:",
};

const rowOf = (cells: ReadonlyArray<string>) => `| ${cells.join(" | ")} |`;

/** A table's cells as they are written, and how its columns stand. */
export interface DocTableTexts {
  /** Every row, a heading row among them. A row may be shorter than the widest. */
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly alignments: ReadonlyArray<DocTableAlignment | null>;
  readonly hasHeading: boolean;
}

export const docTableTexts = (table: ProseMirrorNode): DocTableTexts => {
  const rows: Array<Array<string>> = [];
  const alignments: Array<DocTableAlignment | null> = [];
  /** The columns a cell above still covers, and for how many more rows. */
  const covered = new Map<number, number>();
  let hasHeading = false;
  table.forEach((row, _offset, index) => {
    const cells: Array<string> = [];
    const skipCovered = () => {
      let left = covered.get(cells.length);
      while (left !== undefined && left > 0) {
        covered.set(cells.length, left - 1);
        cells.push("");
        left = covered.get(cells.length);
      }
    };
    let isHeading = true;
    row.forEach((cell) => {
      skipCovered();
      if (cell.type.name !== "tableHeader") isHeading = false;
      const parts: Array<string> = [];
      cell.forEach((part) => {
        parts.push(inlineOf(part));
      });
      const text = parts
        .filter((part) => part !== "")
        .join("<br>")
        .replaceAll(lineBreak, "<br>")
        // A bar ends a cell, in a code span too.
        .replaceAll("|", "\\|");
      const rowspan = spanOf(cell.attrs["rowspan"]);
      for (let part = 0; part < spanOf(cell.attrs["colspan"]); part += 1) {
        const column = cells.length;
        alignments[column] ??= normalizeDocTableAlignment(cell.attrs["align"]);
        if (rowspan > 1) covered.set(column, rowspan - 1);
        cells.push(part === 0 ? text : "");
      }
    });
    skipCovered();
    if (index === 0) hasHeading = isHeading;
    rows.push(cells);
  });
  return { rows, alignments, hasHeading };
};

const tableOf = (table: ProseMirrorNode): string => {
  const { rows, alignments, hasHeading } = docTableTexts(table);
  const width = rows.reduce((widest, cells) => Math.max(widest, cells.length), 0);
  // A row may be shorter than the heading: one very wide row then does not widen them all.
  const rule = Array.from({ length: width }, (_, column) => {
    const alignment = alignments[column] ?? null;
    return alignment === null ? "---" : signOfAlignment[alignment];
  });
  const heading = Array.from({ length: width }, (_, column) =>
    hasHeading ? (rows[0]![column] ?? "") : "",
  );
  const body = hasHeading ? rows.slice(1) : rows;
  return [heading, rule, ...body].map(rowOf).join("\n");
};

/**
 * What to write in place of a block an agent may move or delete but not
 * rewrite, or `null` to write the block itself. Without one, as for a
 * download, every block is written as closely as Markdown can.
 */
export type DocStandIn = (node: ProseMirrorNode) => string | null;

const listNames: ReadonlySet<string> = new Set(["bulletList", "orderedList", "taskList"]);

/** `text` under `sign`, its other lines moved in to stand below the first one's text. */
const itemOf = (sign: string, width: number, text: string): string => {
  const room = " ".repeat(width);
  const lines = text.split("\n");
  return lines
    .map((line, index) => (index === 0 ? `${sign}${line}`.trimEnd() : line && `${room}${line}`))
    .join("\n");
};

/**
 * A list. `isSecond` when a list of the same signs stands just before it:
 * the other sign then keeps Markdown from reading the two as one.
 */
const listOf = (list: ProseMirrorNode, isSecond: boolean, standIn?: DocStandIn): string => {
  const isOrdered = list.type.name === "orderedList";
  const start: unknown = list.attrs["start"];
  const first = typeof start === "number" && Number.isSafeInteger(start) && start >= 0 ? start : 1;
  const items: Array<string> = [];
  let isTight = true;
  list.forEach((item, _offset, index) => {
    const number = Math.min(first + index, 999_999_999);
    const sign = isOrdered ? `${number}${isSecond ? ")" : "."} ` : isSecond ? "* " : "- ";
    const box = item.type.name === "taskItem" ? `[${item.attrs["checked"] ? "x" : " "}] ` : "";
    item.forEach((child, _childOffset, at) => {
      if (at > 0 && !listNames.has(child.type.name)) isTight = false;
    });
    items.push(itemOf(`${sign}${box}`, sign.length, blocksOf(item, true, standIn)));
  });
  return items.join(isTight ? "\n" : "\n\n");
};

const blockOf = (node: ProseMirrorNode, isSecond: boolean, standIn?: DocStandIn): string => {
  const instead = standIn?.(node) ?? null;
  if (instead !== null) return instead;
  switch (node.type.name) {
    case "paragraph":
      return escapeLineStarts(inlineOf(node));
    case "heading": {
      const level: unknown = node.attrs["level"];
      const signs = "#".repeat(level === 2 || level === 3 ? level : 1);
      const text = inlineOf(node)
        // An agent's text is read back (`parseAgentMarkdown`), which knows this tag.
        .replaceAll(lineBreak, standIn === undefined ? " " : "<br>")
        // Signs at a heading's end are taken for its closing.
        .replace(/(^|\s)(#+)$/, "$1\\$2");
      return `${signs} ${text}`.trimEnd();
    }
    case "bulletList":
    case "orderedList":
    case "taskList":
      return listOf(node, isSecond, standIn);
    case "blockquote":
      return blocksOf(node, false, standIn)
        .split("\n")
        .map((line) => (line === "" ? ">" : `> ${line}`))
        .join("\n");
    case "codeBlock":
      return codeBlockOf(node);
    case "horizontalRule":
      return "---";
    case "docImage":
      return pictureOf(node);
    case "docLinkPreview": {
      const url = stringOf(node.attrs["url"]);
      return isSafeDocLinkUrl(url) ? `<${addressOf(url)}>` : escapeText(url);
    }
    case "table":
      return tableOf(node);
    default:
      return blocksOf(node, false, standIn);
  }
};

/** The blocks of `parent`, an empty paragraph between them left out. */
const blocksOf = (parent: ProseMirrorNode, isItem = false, standIn?: DocStandIn): string => {
  let out = "";
  let previous: { readonly signs: string; readonly isSecond: boolean } | null = null;
  parent.forEach((node, _offset, index) => {
    const signs =
      node.type.name === "orderedList" ? "1." : listNames.has(node.type.name) ? "-" : "";
    const isSecond: boolean = signs !== "" && previous?.signs === signs && !previous.isSecond;
    const text = blockOf(node, isSecond, standIn);
    if (text === "") return;
    if (out === "") {
      // An item whose own line is empty: what follows starts under it.
      out = isItem && index > 0 ? `\n${text}` : text;
    } else {
      // A list stays right under its item's text, but for one Markdown only starts after an empty line.
      const isUnderText = isItem && index === 1 && /^(?:[-*]|1[.)]) \S/.test(text);
      out += `${isUnderText && signs !== "" ? "\n" : "\n\n"}${text}`;
    }
    previous = { signs, isSecond };
  });
  return out;
};

/** One block of a doc, or one item of a list, as an agent reads it. */
export const renderDocBlockMarkdown = (node: ProseMirrorNode, standIn: DocStandIn): string =>
  node.type.name === "listItem" || node.type.name === "taskItem"
    ? blocksOf(node, true, standIn)
    : blockOf(node, false, standIn);

/** `doc` as Markdown, under `title` as its first heading when one is given. */
export const renderDocMarkdown = (doc: ProseMirrorNode, title = ""): string => {
  const heading = escapeText(stringOf(title));
  const body = blocksOf(doc);
  const text = [heading === "" ? "" : `# ${heading}`, body].filter((part) => part !== "");
  return text.length === 0 ? "" : `${text.join("\n\n")}\n`;
};

/** {@link renderDocMarkdown} of a doc's whole state as one Yjs update. Throws on content the schema cannot read. */
export const renderDocMarkdownFromUpdate = (update: Uint8Array, title = ""): string => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return renderDocMarkdown(readProseMirrorDocFromYDoc(ydoc), title);
  } finally {
    ydoc.destroy();
  }
};
