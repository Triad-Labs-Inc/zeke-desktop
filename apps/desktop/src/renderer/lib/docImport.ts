import {
  DOMParser as ProseMirrorDOMParser,
  Fragment,
  type Mark,
  type Node as ProseMirrorNode,
  type Schema,
} from "@tiptap/pm/model";
import { maxMarkdownPasteChars, parseMarkdownToSlice } from "@zeke/doc-editor";
import { buildDocSchema, isSafeDocLinkUrl, prosemirrorDocToYjsUpdate } from "@zeke/doc-format";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import type { DocSeedEncoded, PickedImportFile } from "../../docsIpc.ts";
import type { DocTemplate } from "./docTemplates.ts";

let cachedSchema: Schema | undefined;
export const importDocSchema = (): Schema => (cachedSchema ??= buildDocSchema());

/**
 * Strips the file extension, collapses whitespace, and trims to
 * `docTitleMaxLength` to form a clean document title from a filename.
 */
export const docTitleFromFilename = (fileName: string): string => {
  const withoutExt = fileName.trim().replace(/\.(md|markdown|html|htm|txt)$/i, "");
  const normalized = withoutExt.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return "Untitled";
  return normalized.length > docTitleMaxLength
    ? normalized.slice(0, docTitleMaxLength).trim()
    : normalized;
};

const forbiddenDomSelectors = [
  "script",
  "style",
  "iframe",
  "noscript",
  "object",
  "embed",
  "svg",
  "template",
  "head",
  "img",
  "figure[data-doc-image]",
  "[data-doc-link-preview]",
].join(",");

const sanitizeMarks = (marks: readonly Mark[]): readonly Mark[] =>
  marks.filter((mark) => {
    if (mark.type.name === "comment") return false;
    if (mark.type.name === "link") {
      const href = typeof mark.attrs["href"] === "string" ? mark.attrs["href"] : "";
      return isSafeDocLinkUrl(href);
    }
    return true;
  });

/**
 * Sanitizes a ProseMirror node tree so imported seeds never contain
 * unstaged media nodes (`docImage`, `docLinkPreview`), comment marks,
 * or unsafe link schemes.
 */
export const sanitizeImportedDoc = (doc: ProseMirrorNode, schema: Schema): ProseMirrorNode => {
  const sanitizeNode = (node: ProseMirrorNode): ProseMirrorNode | null => {
    if (node.type.name === "docImage" || node.type.name === "docLinkPreview") {
      return null;
    }
    if (node.isText) {
      const marks = sanitizeMarks(node.marks);
      return marks.length === node.marks.length ? node : node.mark(marks);
    }
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => {
      const cleaned = sanitizeNode(child);
      if (cleaned !== null) {
        children.push(cleaned);
      }
    });
    const marks = sanitizeMarks(node.marks);
    const fragment = Fragment.from(children);
    if (node.type.validContent(fragment)) {
      return node.type.create(node.attrs, fragment, marks);
    }
    return node.type.createAndFill(node.attrs, fragment, marks);
  };

  const cleaned = sanitizeNode(doc);
  if (cleaned !== null && cleaned.childCount > 0) {
    return cleaned;
  }
  const empty = schema.topNodeType.createAndFill();
  if (empty === null) {
    throw new Error("The doc schema has no empty document.");
  }
  return empty;
};

/**
 * Converts plain text into a ProseMirror doc by splitting on blank lines into
 * paragraphs and turning single line breaks into hard breaks.
 */
export const parsePlainTextToDoc = (
  text: string,
  schema: Schema = importDocSchema(),
): ProseMirrorNode => {
  const paragraphType = schema.nodes["paragraph"];
  const hardBreakType = schema.nodes["hardBreak"];
  if (paragraphType === undefined) {
    throw new Error("The doc schema has no paragraph node.");
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.trim() === "") {
    return schema.topNodeType.create(null, [paragraphType.create()]);
  }
  const rawParagraphs = normalized.split(/\n{2,}/);
  const blocks: ProseMirrorNode[] = [];
  for (const chunk of rawParagraphs) {
    const trimmed = chunk.replace(/^\n+|\n+$/g, "");
    if (trimmed === "") continue;
    const lines = trimmed.split("\n");
    const inlineNodes: ProseMirrorNode[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (line.length > 0) {
        inlineNodes.push(schema.text(line));
      }
      if (i < lines.length - 1 && hardBreakType !== undefined) {
        inlineNodes.push(hardBreakType.create());
      }
    }
    blocks.push(
      inlineNodes.length === 0 ? paragraphType.create() : paragraphType.create(null, inlineNodes),
    );
  }
  if (blocks.length === 0) {
    blocks.push(paragraphType.create());
  }
  return schema.topNodeType.create(null, blocks);
};

/**
 * Converts Markdown into a sanitized ProseMirror doc using `@zeke/doc-editor`'s
 * CommonMark/GFM parser, falling back to plain-text paragraphs when no Markdown
 * constructs are present.
 */
export const parseMarkdownToDoc = (
  text: string,
  schema: Schema = importDocSchema(),
): ProseMirrorNode => {
  const slice = parseMarkdownToSlice(text, schema);
  if (slice === null || slice.content.childCount === 0) {
    return sanitizeImportedDoc(parsePlainTextToDoc(text, schema), schema);
  }
  const doc = schema.topNodeType.createAndFill(null, slice.content);
  if (doc === null) {
    return sanitizeImportedDoc(parsePlainTextToDoc(text, schema), schema);
  }
  return sanitizeImportedDoc(doc, schema);
};

/**
 * Converts HTML into a sanitized ProseMirror doc via browser `DOMParser` and
 * ProseMirror's `DOMParser.fromSchema(schema)`. Strips scripts, styles,
 * iframes, media elements, and unsafe link schemes.
 */
export const parseHtmlToDoc = (
  html: string,
  schema: Schema = importDocSchema(),
): ProseMirrorNode => {
  const parsed = new globalThis.DOMParser().parseFromString(html, "text/html");
  for (const element of parsed.body.querySelectorAll(forbiddenDomSelectors)) {
    element.remove();
  }
  for (const anchor of parsed.body.querySelectorAll("a[href]")) {
    const href = (anchor.getAttribute("href") ?? "").trim();
    if (!isSafeDocLinkUrl(href)) {
      anchor.removeAttribute("href");
    }
  }
  // Normalize h4-h6 to h3 so they preserve heading structure within levels 1-3.
  for (const heading of parsed.body.querySelectorAll("h4, h5, h6")) {
    const h3 = parsed.createElement("h3");
    while (heading.firstChild !== null) {
      h3.appendChild(heading.firstChild);
    }
    heading.replaceWith(h3);
  }
  const doc = ProseMirrorDOMParser.fromSchema(schema).parse(parsed.body);
  return sanitizeImportedDoc(doc, schema);
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return globalThis.btoa(chunks.join(""));
};

export type DocSeedResult =
  | { readonly ok: true; readonly doc: ProseMirrorNode; readonly seed: DocSeedEncoded }
  | { readonly ok: false; readonly error: string };

/**
 * Encodes a sanitized ProseMirror doc into a base64 Yjs seed, enforcing
 * `docMaxEncodedBytes`.
 */
export const encodeDocToSeed = (doc: ProseMirrorNode, fileName?: string): DocSeedResult => {
  const update = prosemirrorDocToYjsUpdate(doc);
  if (update.byteLength === 0) {
    return {
      ok: false,
      error: fileName
        ? `Could not import "${fileName}": document content is empty.`
        : "Document content is empty.",
    };
  }
  if (update.byteLength > docMaxEncodedBytes) {
    const limitMb = docMaxEncodedBytes / 1_000_000;
    return {
      ok: false,
      error: fileName
        ? `Could not import "${fileName}": converted document exceeds the ${limitMb} MB limit.`
        : `Converted document exceeds the ${limitMb} MB limit.`,
    };
  }
  return {
    ok: true,
    doc,
    seed: { snapshot: bytesToBase64(update) },
  };
};

/**
 * Converts a picked `.md`, `.markdown`, `.html`, `.htm`, or `.txt` file into a
 * ProseMirror doc and validated Yjs seed.
 */
export const convertImportFile = (
  file: PickedImportFile,
  schema: Schema = importDocSchema(),
): DocSeedResult => {
  if (file.content.length > maxMarkdownPasteChars) {
    return {
      ok: false,
      error: `Could not import "${file.name}": file exceeds the ${maxMarkdownPasteChars.toLocaleString("en-US")}-character limit.`,
    };
  }
  try {
    let doc: ProseMirrorNode;
    if (file.extension === ".md" || file.extension === ".markdown") {
      doc = parseMarkdownToDoc(file.content, schema);
    } else if (file.extension === ".html" || file.extension === ".htm") {
      doc = parseHtmlToDoc(file.content, schema);
    } else {
      doc = sanitizeImportedDoc(parsePlainTextToDoc(file.content, schema), schema);
    }
    return encodeDocToSeed(doc, file.name);
  } catch {
    return {
      ok: false,
      error: `Could not import "${file.name}": file could not be parsed.`,
    };
  }
};

/**
 * Converts a built-in starter template into a ProseMirror doc and Yjs seed.
 */
export const convertTemplateToSeed = (template: DocTemplate): DocSeedResult => {
  const schema = importDocSchema();
  const doc = parseMarkdownToDoc(template.markdown, schema);
  return encodeDocToSeed(doc, template.title);
};

/**
 * Formats per-file import failures into one clear, actionable inline notice.
 */
export const formatImportErrors = (
  errors: ReadonlyArray<{ readonly name: string; readonly reason: string }>,
): string | null => {
  if (errors.length === 0) return null;
  if (errors.length === 1) {
    const first = errors[0]!;
    return `Could not import "${first.name}": ${first.reason}`;
  }
  const summary = errors
    .slice(0, 3)
    .map((each) => `"${each.name}" (${each.reason})`)
    .join("; ");
  const extra = errors.length > 3 ? ` and ${errors.length - 3} more` : "";
  return `Some files could not be imported: ${summary}${extra}.`;
};
