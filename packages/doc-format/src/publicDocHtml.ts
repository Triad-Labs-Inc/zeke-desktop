import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { DocBlockKind } from "@zeke/shared/docRules";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { isSafeDocLinkUrl } from "./docLinks.ts";

/**
 * A doc's text as read-only HTML, for its public page (`/p/<token>` on the
 * server). Everything a doc holds is shown except its comments: a
 * `comment` mark adds no element, attribute or id, so nothing on the page
 * tells a comment exists. Every text and attribute value is escaped; a
 * link is a link only when `isSafeDocLinkUrl` allows its address, else
 * its text alone. Nothing here reads a node's attributes into the HTML
 * except a heading's level, an ordered list's start and a task's checked
 * state, each checked first.
 */

const escapes: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** `text` safe in HTML text and in a quoted attribute value. */
const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => escapes[char] ?? char);

const textWithBreaks = (text: string) => escapeHtml(text).replaceAll("\n", "<br>");

/** The safe address of a `link` mark, or `null` when it is not one to follow. */
const linkHrefOf = (mark: Mark): string | null => {
  const href: unknown = mark.attrs["href"];
  if (typeof href !== "string") {
    return null;
  }
  const trimmed = href.trim();
  return isSafeDocLinkUrl(trimmed) ? trimmed : null;
};

const markTags: Readonly<Record<string, string>> = {
  bold: "strong",
  italic: "em",
  strike: "s",
  code: "code",
};

/** One text node with its marks; `comment` and any mark not listed add nothing. */
const renderText = (node: ProseMirrorNode): string => {
  let html = escapeHtml(node.text ?? "");
  let href: string | null = null;
  for (const mark of node.marks) {
    const tag = markTags[mark.type.name];
    if (tag !== undefined) {
      html = `<${tag}>${html}</${tag}>`;
    } else if (mark.type.name === "link") {
      href = linkHrefOf(mark);
    }
  }
  return href === null
    ? html
    : `<a href="${escapeHtml(href)}" rel="noopener noreferrer nofollow" target="_blank">${html}</a>`;
};

const headingLevelOf = (node: ProseMirrorNode): 1 | 2 | 3 => {
  const level: unknown = node.attrs["level"];
  return level === 2 ? 2 : level === 3 ? 3 : 1;
};

const orderedStartOf = (node: ProseMirrorNode): number => {
  const start: unknown = node.attrs["start"];
  return typeof start === "number" && Number.isSafeInteger(start) ? start : 1;
};

const taskBox = (checked: boolean) =>
  checked
    ? '<span class="task-box is-checked" role="img" aria-label="Done"></span>'
    : '<span class="task-box" role="img" aria-label="Not done"></span>';

const renderChildren = (node: ProseMirrorNode): string => {
  let html = "";
  node.forEach((child) => {
    html += renderNode(child);
  });
  return html;
};

const renderNode = (node: ProseMirrorNode): string => {
  switch (node.type.name) {
    case "text":
      return renderText(node);
    case "paragraph":
      return `<p>${renderChildren(node)}</p>`;
    case "heading": {
      const level = headingLevelOf(node);
      return `<h${level}>${renderChildren(node)}</h${level}>`;
    }
    case "bulletList":
      return `<ul>${renderChildren(node)}</ul>`;
    case "orderedList": {
      const start = orderedStartOf(node);
      return start === 1
        ? `<ol>${renderChildren(node)}</ol>`
        : `<ol start="${start}">${renderChildren(node)}</ol>`;
    }
    case "listItem":
      return `<li>${renderChildren(node)}</li>`;
    case "taskList":
      return `<ul class="task-list">${renderChildren(node)}</ul>`;
    case "taskItem": {
      const checked = node.attrs["checked"] === true;
      return `<li class="${checked ? "task-item is-checked" : "task-item"}">${taskBox(checked)}<div class="task-text">${renderChildren(node)}</div></li>`;
    }
    case "blockquote":
      return `<blockquote>${renderChildren(node)}</blockquote>`;
    case "codeBlock":
      return `<pre><code>${escapeHtml(node.textContent)}</code></pre>`;
    case "horizontalRule":
      return "<hr>";
    case "hardBreak":
      return "<br>";
    default:
      // A node this renderer does not name: its content, never its markup.
      return node.isText ? renderText(node) : renderChildren(node);
  }
};

/** The body of a doc's public page: its text as HTML, without its comments. */
export const renderPublicDocHtml = (doc: ProseMirrorNode): string => renderChildren(doc);

/** {@link renderPublicDocHtml} of a doc's whole state as one Yjs update. Throws on content the schema cannot read. */
export const renderPublicDocHtmlFromUpdate = (update: Uint8Array): string => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return renderPublicDocHtml(readProseMirrorDocFromYDoc(ydoc));
  } finally {
    ydoc.destroy();
  }
};

/** One row of a doc's readable copy, as the public page's fallback reads it. */
export interface PublicDocBlock {
  readonly kind: DocBlockKind;
  readonly text: string;
}

/** The list tag a block kind is an item of, or `null` for a block that stands alone. */
const listOf = (kind: DocBlockKind): string | null => {
  switch (kind) {
    case "bulletItem":
      return "<ul>";
    case "orderedItem":
      return "<ol>";
    case "taskItem":
      return '<ul class="task-list">';
    default:
      return null;
  }
};

const renderBlock = (block: PublicDocBlock): string => {
  const text = textWithBreaks(block.text);
  switch (block.kind) {
    case "heading1":
      return `<h1>${text}</h1>`;
    case "heading2":
      return `<h2>${text}</h2>`;
    case "heading3":
      return `<h3>${text}</h3>`;
    case "bulletItem":
    case "orderedItem":
      return `<li><p>${text}</p></li>`;
    case "taskItem":
      // The readable copy keeps no checked state, so no box either.
      return `<li class="task-item"><div class="task-text"><p>${text}</p></div></li>`;
    case "blockquote":
      return `<blockquote><p>${text}</p></blockquote>`;
    case "codeBlock":
      return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
    case "horizontalRule":
      return "<hr>";
    default:
      return `<p>${text}</p>`;
  }
};

const closingTagOf = (open: string) => (open.startsWith("<ol") ? "</ol>" : "</ul>");

/**
 * The public page's body from a doc's readable copy (`doc_blocks`), for a
 * doc whose room holds no editing copy yet. The copy is plain text per
 * block, so it shows no marks or links; neighbouring items of one kind
 * make one list.
 */
export const renderPublicDocHtmlFromBlocks = (blocks: ReadonlyArray<PublicDocBlock>): string => {
  let html = "";
  let openList: string | null = null;
  for (const block of blocks) {
    const list = listOf(block.kind);
    if (openList !== null && list !== openList) {
      html += closingTagOf(openList);
      openList = null;
    }
    if (list !== null && openList === null) {
      html += list;
      openList = list;
    }
    html += renderBlock(block);
  }
  if (openList !== null) {
    html += closingTagOf(openList);
  }
  return html;
};
