import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { yXmlFragmentToProsemirrorJSON } from "@tiptap/y-tiptap";
import {
  type DocBlockKind,
  docMediaFormatVersion,
  docStartFormatVersion,
  docTableFormatVersion,
} from "@zeke/shared/docRules";
import * as Y from "yjs";
import { blockIdOf, carriesBlockId } from "./blockIds.ts";
import { buildDocSchema, docHeadingLevels, docYjsFragmentName } from "./docSchema.ts";
import { docTableNodeNames } from "./docTableNodes.ts";

const mediaNodeNames: ReadonlySet<string> = new Set(["docImage", "docLinkPreview"]);
const tableNodeNameSet: ReadonlySet<string> = new Set(docTableNodeNames);

/** The minimum stored doc format version required to read and edit `nodeName`. */
export const requiredDocFormatVersionOfNodeName = (nodeName: string): number => {
  if (tableNodeNameSet.has(nodeName)) {
    return docTableFormatVersion;
  }
  if (mediaNodeNames.has(nodeName)) {
    return docMediaFormatVersion;
  }
  return docStartFormatVersion;
};

/**
 * Inspects a raw Yjs update in a single `Y.decodeUpdate` pass without building
 * a `Y.Doc`: returns `null` if the bytes are not a valid Yjs update, otherwise
 * whether it is empty and the highest `docFormatVersion` required by any
 * `Y.XmlElement` it introduces.
 */
export const inspectYjsUpdateFormat = (
  update: Uint8Array,
): { readonly empty: boolean; readonly requiredFormatVersion: number } | null => {
  try {
    const decoded = Y.decodeUpdate(update);
    const empty = decoded.structs.length === 0 && decoded.ds.clients.size === 0;
    let requiredFormatVersion: number = docStartFormatVersion;
    for (const struct of decoded.structs) {
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentType) {
        const type = struct.content.type;
        if (type instanceof Y.XmlElement) {
          const needed = requiredDocFormatVersionOfNodeName(type.nodeName);
          if (needed > requiredFormatVersion) {
            requiredFormatVersion = needed;
          }
        }
      }
    }
    return { empty, requiredFormatVersion };
  } catch {
    return null;
  }
};

/**
 * Applies a stored Yjs update to a fresh local `Y.Doc` and returns it. The
 * caller owns it: read it, then `destroy()` it.
 */
export const decodeYDocFromUpdate = (update: Uint8Array): Y.Doc => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  return ydoc;
};

let sharedSchema: Schema | undefined;
const defaultSchema = (): Schema => (sharedSchema ??= buildDocSchema());

type JsonNode = Exclude<
  ReturnType<typeof yXmlFragmentToProsemirrorJSON>["content"][number],
  readonly unknown[]
>;

// Yjs can hold an empty text run (all of it deleted), which ProseMirror's
// JSON reader refuses; drop those runs, as y-tiptap's own reader does.
const withoutEmptyText = (node: JsonNode): JsonNode =>
  node.content === undefined
    ? node
    : {
        ...node,
        content: node.content
          .flat()
          .filter((child) => !(child.type === "text" && child.text === ""))
          .map(withoutEmptyText),
      };

/**
 * Reads a doc's text from `ydoc` as a ProseMirror node, without writing to
 * `ydoc`.
 *
 * y-tiptap's `yXmlFragmentToProseMirrorRootNode` is not used: on content
 * the schema does not know it deletes that content from the Y.Doc, and it
 * merges neighbouring text items. The server never rewrites a doc, so this
 * reads the fragment as JSON and lets `nodeFromJSON` throw instead.
 */
export const readProseMirrorDocFromYDoc = (
  ydoc: Y.Doc,
  schema: Schema = defaultSchema(),
): ProseMirrorNode => {
  // `getXmlFragment` only names a type locally; it adds nothing to the
  // update the doc encodes.
  const json = yXmlFragmentToProsemirrorJSON(ydoc.getXmlFragment(docYjsFragmentName));
  if (json.content.length === 0) {
    // A doc nobody has typed in yet: the empty doc the editor shows.
    const empty = schema.topNodeType.createAndFill();
    if (empty === null) {
      throw new Error("The doc schema has no empty document.");
    }
    return empty;
  }
  const node = schema.nodeFromJSON(withoutEmptyText(json));
  node.check();
  return node;
};

/**
 * One row of a doc's readable copy: one block that carries a `blockId`
 * (see `blockIdNodeTypes`), in document order.
 */
export type ExtractedDocBlock = {
  /**
   * The block's permanent id, or `null` when it has none yet or repeats an
   * earlier block's (possible only for content written outside the editor
   * or merged from two peers at once). The editor gives it one on its next
   * own change; the reader never writes one.
   */
  readonly blockId: string | null;
  readonly kind: DocBlockKind;
  /** 0 for the first block, counting up without gaps. */
  readonly position: number;
  /**
   * The block's plain text; a hard break is a newline. An image's is its
   * caption and its alternative text, a link preview's its address.
   */
  readonly text: string;
};

const headingKinds: Readonly<Record<(typeof docHeadingLevels)[number], DocBlockKind>> = {
  1: "heading1",
  2: "heading2",
  3: "heading3",
};

const isDocHeadingLevel = (level: unknown): level is (typeof docHeadingLevels)[number] =>
  docHeadingLevels.some((known) => known === level);

const headingKind = (level: unknown): DocBlockKind => {
  if (!isDocHeadingLevel(level)) {
    throw new Error(`A heading has level ${String(level)}, which the doc format does not offer.`);
  }
  return headingKinds[level];
};

// The nearest container decides what a text block is: a paragraph in a
// list item is that item, in a quote it is the quote.
const containerKind = (
  container: ProseMirrorNode,
  parentList: string | null,
): DocBlockKind | null => {
  switch (container.type.name) {
    case "taskItem":
      return "taskItem";
    case "listItem":
      return parentList === "orderedList" ? "orderedItem" : "bulletItem";
    case "blockquote":
      return "blockquote";
    default:
      return null;
  }
};

const ownKind = (node: ProseMirrorNode): DocBlockKind => {
  switch (node.type.name) {
    case "heading":
      return headingKind(node.attrs["level"]);
    case "codeBlock":
      return "codeBlock";
    case "horizontalRule":
      return "horizontalRule";
    case "docImage":
      return "image";
    case "docLinkPreview":
      return "linkPreview";
    case "table":
      return "table";
    default:
      return "paragraph";
  }
};

const trimmedText = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * Plain text for a table block: one line per row, cells separated by tabs,
 * with any inner newlines/tabs collapsed to spaces so each line is one row
 * and Postgres full-text search indexes every cell cleanly.
 */
const tableBlockText = (table: ProseMirrorNode): string => {
  const rows: string[] = [];
  table.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      const text = cell.textBetween(0, cell.content.size, " ", " ").replace(/[\t\r\n]+/g, " ");
      cells.push(text.trim());
    });
    rows.push(cells.join("\t"));
  });
  return rows.join("\n");
};

/**
 * A block's plain text for its row: a text block's text (a hard break is
 * a newline); an image's caption and alternative text, each once, so a
 * search finds an image by either; a link preview's address; a table's
 * rows separated by newlines and cells by tabs.
 */
const blockText = (node: ProseMirrorNode): string => {
  switch (node.type.name) {
    case "docImage": {
      const caption = trimmedText(node.attrs["caption"]);
      const alt = trimmedText(node.attrs["alt"]);
      return [...new Set([caption, alt])].filter((part) => part !== "").join("\n");
    }
    case "docLinkPreview":
      return trimmedText(node.attrs["url"]);
    case "table":
      return tableBlockText(node);
    default:
      return node.textBetween(0, node.content.size, undefined, "\n");
  }
};

/**
 * The rows of a doc's readable copy, in document order. Read a `Y.Doc`
 * with `extractDocBlocks(readProseMirrorDocFromYDoc(ydoc))`.
 */
export const extractDocBlocks = (doc: ProseMirrorNode): ExtractedDocBlock[] => {
  const blocks: ExtractedDocBlock[] = [];
  const seen = new Set<string>();

  const visit = (
    node: ProseMirrorNode,
    context: DocBlockKind | null,
    parentList: string | null,
  ) => {
    if (carriesBlockId(node)) {
      const ownId = blockIdOf(node);
      const blockId = ownId !== null && !seen.has(ownId) ? ownId : null;
      if (blockId !== null) {
        seen.add(blockId);
      }
      const kind = node.type.name === "paragraph" && context !== null ? context : ownKind(node);
      blocks.push({
        blockId,
        kind,
        position: blocks.length,
        text: blockText(node),
      });
      return;
    }
    const nextContext = containerKind(node, parentList) ?? context;
    node.forEach((child) => visit(child, nextContext, node.type.name));
  };

  doc.forEach((child) => visit(child, null, null));
  return blocks;
};
