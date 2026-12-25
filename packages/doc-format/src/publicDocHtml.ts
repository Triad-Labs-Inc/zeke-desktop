import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { docImageAlignmentClass, docImageWidthClass } from "@zeke/shared/docImageRules";
import type { DocBlockKind } from "@zeke/shared/docRules";
import { uuidPattern } from "@zeke/shared/uuids";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { isSafeDocLinkUrl } from "./docLinks.ts";
import { docTableMaxSpan, normalizeDocTableAlignment } from "./docTableNodes.ts";

/**
 * A doc's text as read-only HTML, for its public page (`/p/<token>` on the
 * server). Everything a doc holds is shown except its comments: a
 * `comment` mark adds no element, attribute or id, so nothing on the page
 * tells a comment exists. Every text and attribute value is escaped; a
 * link is a link only when `isSafeDocLinkUrl` allows its address, else
 * its text alone. Nothing here reads a node's attributes into the HTML
 * except a heading's level, an ordered list's start, a task's checked
 * state and a media block's own (below), each checked first.
 *
 * A media block draws only what the server hands in as {@link PublicDocMedia}:
 * an image's address comes from its id through `imageUrl` (never from the
 * doc, which holds no address), a link preview's card from `linkPreviewOf`,
 * the server's cached read of the page. Without them an image draws only
 * its caption and a preview a plain link. Sizes and places are classes of
 * the page's style sheet (`docImageWidthClass`, `docImageAlignmentClass`),
 * never an inline style: the page's policy is `style-src 'self'`. Nothing
 * of the editor is drawn: no handle, toolbar, dismiss button or comment.
 */

/**
 * What the server read of a link preview's page, for its card. The
 * pictures' addresses are the public page's own (`imageUrl`, `iconUrl`),
 * never the other site's.
 */
export interface PublicDocLinkPreview {
  readonly url: string;
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly imageUrl?: string;
  readonly iconUrl?: string;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

/** What the page's media blocks may draw, from the server. */
export interface PublicDocMedia {
  /** The page's address of the doc's image `imageId`, or `null` when it is not one to show. */
  readonly imageUrl?: (imageId: string) => string | null;
  /**
   * Whether an id may be asked of {@link imageUrl}. Left out, only a UUID, as
   * the server's are; a private doc's file knows its pictures by other ids too.
   */
  readonly isImageId?: (imageId: string) => boolean;
  /** The cached read of the page a preview block names by `url`, if there is one. */
  readonly linkPreviewOf?: (url: string) => PublicDocLinkPreview | undefined;
}

const noMedia: PublicDocMedia = {};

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

/** A whole number of pixels from 1 up, or `null`. */
const sideOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 100_000
    ? value
    : null;

const stringOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The `<img>` of an image at `src`, its size and alternative text escaped. */
const imageTag = (
  src: string,
  input: { readonly width: unknown; readonly height: unknown; readonly alt: string },
  className?: string,
) => {
  const width = sideOf(input.width);
  const height = sideOf(input.height);
  const size = width !== null && height !== null ? ` width="${width}" height="${height}"` : "";
  const classAttribute = className === undefined ? "" : ` class="${className}"`;
  return `<img${classAttribute} src="${escapeHtml(src)}"${size} alt="${escapeHtml(input.alt)}" loading="lazy" decoding="async">`;
};

const figcaption = (caption: string) =>
  caption === "" ? "" : `<figcaption class="doc-image-caption">${escapeHtml(caption)}</figcaption>`;

/**
 * An image block: a `<figure>` with the picture the server's `imageUrl`
 * gives its id, sized and placed by the style sheet's classes, and its
 * caption. With no address (no media, an id that is not one) only the
 * caption shows, or nothing.
 */
const renderImage = (node: ProseMirrorNode, media: PublicDocMedia): string => {
  const imageId = stringOf(node.attrs["imageId"]);
  const isImageId = media.isImageId?.(imageId) ?? uuidPattern.test(imageId);
  const src = isImageId ? (media.imageUrl?.(imageId) ?? null) : null;
  const caption = stringOf(node.attrs["caption"]);
  if (src === null && caption === "") {
    return "";
  }
  const widthPercent: unknown = node.attrs["widthPercent"];
  const classes = [
    "doc-image",
    docImageAlignmentClass(node.attrs["align"]),
    ...(typeof widthPercent === "number" ? [docImageWidthClass(widthPercent)] : []),
  ].join(" ");
  const image =
    src === null
      ? ""
      : imageTag(src, {
          width: node.attrs["width"],
          height: node.attrs["height"],
          alt: stringOf(node.attrs["alt"]),
        });
  return `<figure class="${classes}">${image}${figcaption(caption)}</figure>`;
};

/** The host of `url` for a card with no site name, or the address itself. */
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/**
 * A link preview block of `url`: a quiet read-only card from the cached
 * read `linkPreviewOf` gives (its site, title, description and picture),
 * or a plain link when there is none or it holds no text. A `url` that is
 * not one to follow (`isSafeDocLinkUrl`) is its text alone.
 */
const renderLinkPreview = (rawUrl: unknown, media: PublicDocMedia): string => {
  const url = stringOf(rawUrl);
  if (url === "") {
    return "";
  }
  if (!isSafeDocLinkUrl(url)) {
    return `<p>${escapeHtml(url)}</p>`;
  }
  const href = escapeHtml(url);
  const preview = media.linkPreviewOf?.(url);
  const title = preview?.title?.trim() ?? "";
  const description = preview?.description?.trim() ?? "";
  if (preview === undefined || (title === "" && description === "")) {
    return `<p class="doc-link-preview-plain"><a href="${href}" rel="noopener noreferrer nofollow" target="_blank">${href}</a></p>`;
  }
  const siteName = preview.siteName?.trim() || hostOf(url);
  const icon =
    preview.iconUrl === undefined
      ? ""
      : imageTag(preview.iconUrl, { width: 16, height: 16, alt: "" }, "doc-link-preview-icon");
  const picture =
    preview.imageUrl === undefined
      ? ""
      : imageTag(
          preview.imageUrl,
          { width: preview.imageWidth, height: preview.imageHeight, alt: "" },
          "doc-link-preview-image",
        );
  return (
    `<a class="doc-link-preview" href="${href}" rel="noopener noreferrer nofollow" target="_blank">` +
    `<span class="doc-link-preview-text">` +
    `<span class="doc-link-preview-site">${icon}<span>${escapeHtml(siteName)}</span></span>` +
    (title === "" ? "" : `<span class="doc-link-preview-title">${escapeHtml(title)}</span>`) +
    (description === ""
      ? ""
      : `<span class="doc-link-preview-description">${escapeHtml(description)}</span>`) +
    `</span>${picture}</a>`
  );
};

const spanAttrOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 2 && value <= docTableMaxSpan
    ? value
    : null;

const renderTableCell = (node: ProseMirrorNode, media: PublicDocMedia): string => {
  const tag = node.type.name === "tableHeader" ? "th" : "td";
  const align = normalizeDocTableAlignment(node.attrs["align"]);
  const colspan = spanAttrOf(node.attrs["colspan"]);
  const rowspan = spanAttrOf(node.attrs["rowspan"]);
  const attrs =
    (align === null ? "" : ` class="doc-cell-align-${align}"`) +
    (colspan === null ? "" : ` colspan="${colspan}"`) +
    (rowspan === null ? "" : ` rowspan="${rowspan}"`);
  return `<${tag}${attrs}>${renderChildren(node, media)}</${tag}>`;
};

const renderTableRow = (row: ProseMirrorNode, media: PublicDocMedia): string => {
  let cells = "";
  row.forEach((cell) => {
    cells += renderTableCell(cell, media);
  });
  return `<tr>${cells}</tr>`;
};

const isHeaderRow = (row: ProseMirrorNode): boolean => {
  if (row.childCount === 0) return false;
  let allHeaders = true;
  row.forEach((cell) => {
    // HTML5 forbids rowspans from crossing `<thead>` into `<tbody>`.
    if (cell.type.name !== "tableHeader" || spanAttrOf(cell.attrs["rowspan"]) !== null) {
      allHeaders = false;
    }
  });
  return allHeaders;
};

const renderTable = (table: ProseMirrorNode, media: PublicDocMedia): string => {
  const rows: ProseMirrorNode[] = [];
  table.forEach((row) => {
    rows.push(row);
  });
  if (rows.length === 0) return "";
  const first = rows[0]!;
  if (isHeaderRow(first)) {
    const head = `<thead>${renderTableRow(first, media)}</thead>`;
    const bodyRows = rows
      .slice(1)
      .map((row) => renderTableRow(row, media))
      .join("");
    const body = bodyRows === "" ? "" : `<tbody>${bodyRows}</tbody>`;
    return `<div class="doc-table-wrap"><table>${head}${body}</table></div>`;
  }
  const bodyRows = rows.map((row) => renderTableRow(row, media)).join("");
  return `<div class="doc-table-wrap"><table><tbody>${bodyRows}</tbody></table></div>`;
};

const renderTableBlock = (rawText: string): string => {
  if (rawText === "") return "";
  const lines = rawText.split("\n");
  const rows = lines.map((line) => line.split("\t"));
  if (rows.length > 1) {
    const headCells = rows[0]!.map((cell) => `<th><p>${escapeHtml(cell)}</p></th>`).join("");
    const bodyRows = rows
      .slice(1)
      .map(
        (cells) =>
          `<tr>${cells.map((cell) => `<td><p>${escapeHtml(cell)}</p></td>`).join("")}</tr>`,
      )
      .join("");
    return `<div class="doc-table-wrap"><table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
  }
  const bodyCells = rows[0]!.map((cell) => `<td><p>${escapeHtml(cell)}</p></td>`).join("");
  return `<div class="doc-table-wrap"><table><tbody><tr>${bodyCells}</tr></tbody></table></div>`;
};

const renderChildren = (node: ProseMirrorNode, media: PublicDocMedia): string => {
  let html = "";
  node.forEach((child) => {
    html += renderNode(child, media);
  });
  return html;
};

const renderNode = (node: ProseMirrorNode, media: PublicDocMedia): string => {
  switch (node.type.name) {
    case "text":
      return renderText(node);
    case "paragraph":
      return `<p>${renderChildren(node, media)}</p>`;
    case "heading": {
      const level = headingLevelOf(node);
      return `<h${level}>${renderChildren(node, media)}</h${level}>`;
    }
    case "bulletList":
      return `<ul>${renderChildren(node, media)}</ul>`;
    case "orderedList": {
      const start = orderedStartOf(node);
      return start === 1
        ? `<ol>${renderChildren(node, media)}</ol>`
        : `<ol start="${start}">${renderChildren(node, media)}</ol>`;
    }
    case "listItem":
      return `<li>${renderChildren(node, media)}</li>`;
    case "taskList":
      return `<ul class="task-list">${renderChildren(node, media)}</ul>`;
    case "taskItem": {
      const checked = node.attrs["checked"] === true;
      return `<li class="${checked ? "task-item is-checked" : "task-item"}">${taskBox(checked)}<div class="task-text">${renderChildren(node, media)}</div></li>`;
    }
    case "blockquote":
      return `<blockquote>${renderChildren(node, media)}</blockquote>`;
    case "codeBlock":
      return `<pre><code>${escapeHtml(node.textContent)}</code></pre>`;
    case "horizontalRule":
      return "<hr>";
    case "hardBreak":
      return "<br>";
    case "docImage":
      return renderImage(node, media);
    case "docLinkPreview":
      return renderLinkPreview(node.attrs["url"], media);
    case "table":
      return renderTable(node, media);
    case "tableRow":
      return renderTableRow(node, media);
    case "tableHeader":
    case "tableCell":
      return renderTableCell(node, media);
    default:
      // A node this renderer does not name: its content, never its markup.
      return node.isText ? renderText(node) : renderChildren(node, media);
  }
};

/** The body of a doc's public page: its text as HTML, without its comments. */
export const renderPublicDocHtml = (
  doc: ProseMirrorNode,
  media: PublicDocMedia = noMedia,
): string => renderChildren(doc, media);

/** {@link renderPublicDocHtml} of a doc's whole state as one Yjs update. Throws on content the schema cannot read. */
export const renderPublicDocHtmlFromUpdate = (
  update: Uint8Array,
  media: PublicDocMedia = noMedia,
): string => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return renderPublicDocHtml(readProseMirrorDocFromYDoc(ydoc), media);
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

const renderBlock = (block: PublicDocBlock, media: PublicDocMedia): string => {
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
    case "image":
      // The readable copy keeps an image's caption and alternative text,
      // not its id: the words alone, as a caption.
      return block.text.trim() === ""
        ? ""
        : `<figure class="doc-image ${docImageAlignmentClass(undefined)}">${figcaption(block.text.trim())}</figure>`;
    case "linkPreview":
      return renderLinkPreview(block.text, media);
    case "table":
      return renderTableBlock(block.text);
    default:
      return `<p>${text}</p>`;
  }
};

const closingTagOf = (open: string) => (open.startsWith("<ol") ? "</ol>" : "</ul>");

/**
 * The public page's body from a doc's readable copy (`doc_blocks`), for a
 * doc whose room holds no editing copy yet. The copy is plain text per
 * block, so it shows no marks or links (a link preview, whose text is its
 * address, still draws its card from `media`); neighbouring items of one
 * kind make one list.
 */
export const renderPublicDocHtmlFromBlocks = (
  blocks: ReadonlyArray<PublicDocBlock>,
  media: PublicDocMedia = noMedia,
): string => {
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
    html += renderBlock(block, media);
  }
  if (openList !== null) {
    html += closingTagOf(openList);
  }
  return html;
};
