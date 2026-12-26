import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import * as Y from "yjs";
import { contentMark } from "./contentMark.ts";
import { type DocStandIn, renderDocBlockMarkdown } from "./docMarkdown.ts";
import { readProseMirrorDocFromYDoc } from "./docReading.ts";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";
import {
  docBlockAddress,
  maxTableCells,
  maxTableColumns,
  parseAgentMarkdown,
} from "./markdownParse.ts";
import { itemOf } from "./yjsItems.ts";

/**
 * A prose doc as a list of blocks an agent can name. A block's id is the
 * Yjs id of its element (`blockId` will not do: lists and quotes have none,
 * and the editor gives one to a block without on its next change). It stays
 * while the block is edited in place, and is another once the block is moved
 * or turned into another kind, which in Yjs is a new element.
 */

let sharedSchema: Schema | undefined;
export const agentDocSchema = (): Schema => (sharedSchema ??= buildDocSchema());

export type StudioDocPartKind = "picture" | "link preview" | "table" | "other";

/** What Markdown cannot say, which an agent moves or deletes whole and never rewrites. */
export interface DocPart {
  readonly id: string;
  readonly kind: StudioDocPartKind;
  /** What it says: a picture's words, a preview's address, a table as near as Markdown gets. */
  readonly text: string;
  /** The line that stands for it. */
  readonly line: string;
}

export interface DocModelBlock {
  readonly id: string;
  readonly node: ProseMirrorNode;
  readonly element: Y.XmlElement;
  /** How long it reads in full. */
  readonly length: number;
  /** How an agent reads it, worked out once asked for. */
  readonly shown: ShownBlock;
}

export interface ShownBlock {
  /** The parts in the block, or the block itself when it is one. */
  readonly parts: ReadonlyArray<DocPart>;
  /** Whether the block is itself such a part. */
  readonly isPart: boolean;
  readonly markdown: string;
}

export interface DocModel {
  readonly blocks: ReadonlyArray<DocModelBlock>;
  /** Of every block of the doc, nested ones too. */
  readonly elementOf: ReadonlyMap<ProseMirrorNode, Y.XmlElement>;
  readonly standIn: DocStandIn;
  /** The block or the part of a block with this id. */
  readonly find: (id: string) => { readonly node: ProseMirrorNode; readonly at: number } | null;
}

/** The id of `element`, which must be in a doc. */
export const elementId = (element: Y.XmlElement): string => {
  const item = itemOf(element);
  if (item === null) throw new Error("This element is in no doc.");
  return `${item.id.client.toString(36)}.${item.id.clock.toString(36)}`;
};

export const childrenOf = (node: ProseMirrorNode): Array<ProseMirrorNode> => {
  const children: Array<ProseMirrorNode> = [];
  node.forEach((child) => {
    children.push(child);
  });
  return children;
};

/** The elements right in `parent`, texts left out. */
export const elementsOf = (parent: Y.XmlFragment | Y.XmlElement): Array<Y.XmlElement> =>
  parent.toArray().filter((child) => child instanceof Y.XmlElement);

/**
 * What tells whether a block changed: all it holds but its `blockId`, which
 * the editor may give it at any time, and its comments, unless asked for.
 */
export const docBlockContent = (node: ProseMirrorNode, withComments: boolean): unknown => {
  const { blockId: _blockId, ...attrs } = node.attrs;
  const content: Array<unknown> = [];
  let run: { text: string; readonly marks: ReadonlyArray<unknown>; readonly key: string } | null =
    null;
  node.forEach((child) => {
    if (!child.isText) {
      run = null;
      content.push(docBlockContent(child, withComments));
      return;
    }
    const marks = child.marks
      .filter(({ type }) => withComments || type.name !== "comment")
      .map((mark): unknown => mark.toJSON());
    const key = JSON.stringify(marks);
    if (run?.key === key) {
      run.text += child.text ?? "";
    } else {
      run = { text: child.text ?? "", marks, key };
      content.push(run);
    }
  });
  return { type: node.type.name, attrs, content };
};

export const docBlockMark = (node: ProseMirrorNode): string =>
  contentMark(docBlockContent(node, false));

/** The comments `node`'s text carries. */
export const commentIdsIn = (node: ProseMirrorNode): ReadonlySet<string> => {
  const ids = new Set<string>();
  node.descendants((child) => {
    for (const { type, attrs } of child.marks) {
      const id: unknown = attrs["commentId"];
      if (type.name === "comment" && typeof id === "string") ids.add(id);
    }
  });
  return ids;
};

const wordsOf = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** Whether `table` is all Markdown can say: one cell for each place, and not too many. */
const isPlainTable = (table: ProseMirrorNode): boolean => {
  const columns = table.firstChild?.childCount ?? 0;
  let isPlain = columns <= maxTableColumns && columns * (table.childCount + 1) <= maxTableCells;
  table.forEach((row) => {
    isPlain &&= row.childCount === columns;
    row.forEach(({ attrs }) => {
      isPlain &&= attrs["colspan"] === 1 && attrs["rowspan"] === 1;
    });
  });
  return isPlain;
};

const asWritten: DocStandIn = () => null;
const maxLabel = 200;

const partOf = (id: string, kind: StudioDocPartKind, about: string, text: string): DocPart => {
  const label = wordsOf(
    `${kind[0]!.toUpperCase()}${kind.slice(1)}${about === "" ? "" : `: ${about}`}`,
  );
  const short = keepWholeCharacters(label, maxLabel).replace(/[\\[\]]/g, "\\$&");
  return { id, kind, text, line: `![${short}](${docBlockAddress(id)})` };
};

/** `node` as a part when Markdown has no words for its kind, or for what this one holds. */
const readPart = (node: ProseMirrorNode, element: Y.XmlElement): DocPart | null => {
  switch (node.type.name) {
    case "docImage": {
      const words = [
        ...new Set([wordsOf(node.attrs["alt"]), wordsOf(node.attrs["caption"])]),
      ].filter((text) => text !== "");
      const text = words.length === 2 ? `${words[0]} (${words[1]})` : (words[0] ?? "");
      return partOf(elementId(element), "picture", text, text);
    }
    case "docLinkPreview": {
      const url = wordsOf(node.attrs["url"]);
      return partOf(elementId(element), "link preview", url, url);
    }
    case "table": {
      if (isPlainTable(node)) return null;
      const about = `${node.childCount} rows, with merged or missing cells`;
      const text = renderDocBlockMarkdown(node, asWritten);
      return partOf(elementId(element), "table", about, text);
    }
    default:
      return null;
  }
};

const isEmptyLine = (paragraph: ProseMirrorNode) =>
  renderDocBlockMarkdown(paragraph, asWritten) === "";

/**
 * What Markdown says of `node`, the same for two ways to say it: a web
 * address is a link or not, an underscore beside another run of text is
 * escaped or not, and an empty line it leaves out stood there or not.
 */
const saidOf = (node: ProseMirrorNode, standIn: DocStandIn): string => {
  const plain = (child: ProseMirrorNode): ProseMirrorNode => {
    if (child.isText) {
      return child.mark(
        child.marks.filter(
          ({ type, attrs }) => type.name !== "link" || attrs["href"] !== child.text,
        ),
      );
    }
    if (child.isLeaf || standIn(child) !== null) return child;
    const said = childrenOf(child).filter(
      (each, at) => at === 0 || each.type.name !== "paragraph" || !isEmptyLine(each),
    );
    return child.type.create(child.attrs, said.map(plain));
  };
  return renderDocBlockMarkdown(plain(node), standIn).replaceAll("\\_", "_");
};

/** Whether what an agent is shown of `node` reads back as the same. */
const readsBack = (
  node: ProseMirrorNode,
  markdown: string,
  standIn: DocStandIn,
  partNodes: ReadonlyMap<string, ProseMirrorNode>,
): boolean => {
  if (markdown === "") return node.type.name === "paragraph";
  const { blocks, misplaced } = parseAgentMarkdown(
    markdown,
    agentDocSchema(),
    (id) => partNodes.get(id) ?? null,
  );
  const [block] = blocks;
  return (
    block !== undefined &&
    blocks.length === 1 &&
    misplaced.length === 0 &&
    block.type === node.type &&
    (renderDocBlockMarkdown(block, standIn) === markdown ||
      saidOf(block, standIn) === saidOf(node, standIn))
  );
};

/** Calls `seen` with every block in `parent`, nested ones too, and the element of `yParent` it was read from. */
export const pairElements = (
  parent: ProseMirrorNode,
  yParent: Y.XmlFragment | Y.XmlElement,
  seen: (node: ProseMirrorNode, element: Y.XmlElement) => void,
) => {
  if (parent.isTextblock) return;
  const elements = elementsOf(yParent);
  parent.forEach((node, _offset, at) => {
    const element = elements[at];
    if (element === undefined) throw new Error("A doc reads differently from its Yjs state.");
    seen(node, element);
    pairElements(node, element, seen);
  });
};

/** Reads `ydoc` as blocks. Throws on content the schema cannot read. */
export const readDocModel = (ydoc: Y.Doc): DocModel => {
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  const elementOf = new Map<ProseMirrorNode, Y.XmlElement>();
  const parts = new Map<ProseMirrorNode, DocPart>();
  const standIn: DocStandIn = (node) => parts.get(node)?.line ?? null;
  const found = new Map<string, { readonly node: ProseMirrorNode; readonly at: number }>();

  // A doc nobody has typed in holds no element, and reads as one empty paragraph.
  if (fragment.length === 0) return { blocks: [], elementOf, standIn, find: () => null };

  const doc = readProseMirrorDocFromYDoc(ydoc, agentDocSchema());
  pairElements(doc, fragment, (node, element) => {
    elementOf.set(node, element);
    const part = readPart(node, element);
    if (part !== null) parts.set(node, part);
  });

  const blocks = childrenOf(doc).map((node, at): DocModelBlock => {
    const element = elementOf.get(node)!;
    const id = elementId(element);
    const inside: Array<DocPart> = [];
    const partNodes = new Map<string, ProseMirrorNode>();
    const own = parts.get(node);
    if (own === undefined) {
      node.descendants((child) => {
        const part = parts.get(child);
        if (part !== undefined) {
          inside.push(part);
          partNodes.set(part.id, child);
        }
        return part === undefined && !child.isTextblock;
      });
    }
    found.set(id, { node, at });
    for (const [partId, part] of partNodes) found.set(partId, { node: part, at });

    let written: string | null = null;
    const write = () => (written ??= renderDocBlockMarkdown(node, standIn));
    let shown: ShownBlock | null = null;
    const show = (): ShownBlock => {
      if (own === undefined && readsBack(node, write(), standIn, partNodes)) {
        return { parts: inside, isPart: false, markdown: write() };
      }
      const part = own ?? partOf(id, "other", "", renderDocBlockMarkdown(node, asWritten));
      parts.set(node, part);
      return { parts: [part], isPart: true, markdown: part.line };
    };
    return {
      id,
      node,
      element,
      get length() {
        const texts = own === undefined ? inside : [own];
        return texts.reduce((sum, { text }) => sum + text.length, write().length);
      },
      get shown() {
        return (shown ??= show());
      },
    };
  });
  const find = (id: string) => {
    const place = found.get(id);
    if (place === undefined) return null;
    // Of a block that is one part as a whole, the parts in it cannot be named.
    const block = blocks[place.at]!;
    return place.node !== block.node && block.shown.isPart ? null : place;
  };
  return { blocks, elementOf, standIn, find };
};
