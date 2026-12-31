import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import * as Y from "yjs";
import { contentMark } from "./contentMark.ts";
import { elementId } from "./docElementIds.ts";
import { type DocStandIn, renderDocBlockMarkdown } from "./docMarkdown.ts";
import { readProseMirrorNodeOf } from "./docReading.ts";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";
import {
  docBlockAddress,
  maxTableCells,
  maxTableColumns,
  parseAgentMarkdown,
} from "./markdownParse.ts";

export { elementId };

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

/**
 * One block. Its `node` and `shown` are read once asked for: a call is about
 * a page or a few blocks, and reading all of a large doc holds up Main.
 */
export interface DocModelBlock {
  readonly id: string;
  readonly element: Y.XmlElement;
  readonly node: ProseMirrorNode;
  /** How an agent reads it. */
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
  /** Of every block read so far, nested ones too. */
  readonly elementOf: Map<ProseMirrorNode, Y.XmlElement>;
  readonly standIn: DocStandIn;
  /** The block or the part of a block with this id. */
  readonly find: (id: string) => { readonly node: ProseMirrorNode; readonly at: number } | null;
}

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

/**
 * What a block says, as a mark to compare. The apps in use send theirs to the
 * server, which compares its own: were this to change for a block that did
 * not, their agents' edits would be refused until they update.
 */
export const docBlockMark = (node: ProseMirrorNode): string =>
  contentMark(docBlockContent(node, false));

/** What tells whether a block of a doc came, went or moved since: which ones there are, in their order. */
export const docOutlineMark = (blockIds: ReadonlyArray<string>): string => contentMark(blockIds);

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
  const short = keepWholeCharacters(label, maxLabel).replace(/[\\[\]|]/g, "\\$&");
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

/** About how long `parent` reads, told without reading it: its words, addresses and signs. */
export const roughLength = (parent: Y.XmlElement): number => {
  let length = 2;
  for (const name of ["alt", "caption", "url"]) {
    const text: unknown = parent.getAttribute(name);
    // Given in full, and as the label of the line that stands for it.
    if (typeof text === "string") length += text.length + Math.min(text.length, maxLabel);
  }
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlElement) length += roughLength(child) + 2;
    if (!(child instanceof Y.XmlText)) continue;
    for (const { deleted, content } of Y.getTypeChildren(child)) {
      if (deleted) continue;
      if (content instanceof Y.ContentString) length += content.str.length;
      else if (content instanceof Y.ContentFormat) {
        // A link has an address to write out, any other mark a sign.
        const mark: unknown = content.value;
        const href: unknown =
          typeof mark === "object" && mark !== null ? Reflect.get(mark, "href") : undefined;
        length += typeof href === "string" ? href.length + 4 : 2;
      }
    }
  }
  return length;
};

/** `make`'s answer, made at the first call. */
const once = <T>(make: () => T): (() => T) => {
  let made: { readonly value: T } | null = null;
  return () => (made ??= { value: make() }).value;
};

/** Reads `ydoc` as blocks. Reading one the schema does not know throws. */
export const readDocModel = (ydoc: Y.Doc): DocModel => {
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  const elements = elementsOf(fragment);
  if (elements.length !== fragment.length) throw new Error("This doc holds text outside a block.");
  const elementOf = new Map<ProseMirrorNode, Y.XmlElement>();
  const parts = new Map<ProseMirrorNode, DocPart>();
  const standIn: DocStandIn = (node) => parts.get(node)?.line ?? null;
  /** The nodes of the parts in each block read so far, by their ids. */
  const partNodesOf = new Map<DocModelBlock, ReadonlyMap<string, ProseMirrorNode>>();

  const blockOf = (element: Y.XmlElement): DocModelBlock => {
    const id = elementId(element);
    const nodeOf = once(() => {
      const node = readProseMirrorNodeOf(element, agentDocSchema());
      const partNodes = new Map<string, ProseMirrorNode>();
      const see = (child: ProseMirrorNode, own: Y.XmlElement) => {
        elementOf.set(child, own);
        const part = readPart(child, own);
        if (part === null) return;
        parts.set(child, part);
        if (child !== node) partNodes.set(part.id, child);
      };
      see(node, element);
      pairElements(node, element, see);
      partNodesOf.set(block, partNodes);
      return node;
    });
    const shownOf = once((): ShownBlock => {
      const node = nodeOf();
      const partNodes = partNodesOf.get(block)!;
      if (!parts.has(node)) {
        const markdown = renderDocBlockMarkdown(node, standIn);
        if (readsBack(node, markdown, standIn, partNodes)) {
          const inside = [...partNodes.values()].map((child) => parts.get(child)!);
          return { parts: inside, isPart: false, markdown };
        }
        parts.set(node, partOf(id, "other", "", renderDocBlockMarkdown(node, asWritten)));
      }
      const part = parts.get(node)!;
      return { parts: [part], isPart: true, markdown: part.line };
    });
    const block: DocModelBlock = {
      id,
      element,
      get node() {
        return nodeOf();
      },
      get shown() {
        return shownOf();
      },
    };
    return block;
  };
  const blocks = elements.map(blockOf);
  const places = new Map(blocks.map(({ id }, at) => [id, at]));
  /** Which block each element in one is in: a block is only read for an id that is in it. */
  const placesInside = once(() => {
    const inside = new Map<string, number>();
    for (const [at, { element }] of blocks.entries()) {
      const waiting = elementsOf(element);
      for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
        inside.set(elementId(next), at);
        for (const child of elementsOf(next)) waiting.push(child);
      }
    }
    return inside;
  });

  const find = (id: string) => {
    const place = places.get(id);
    if (place !== undefined) return { node: blocks[place]!.node, at: place };
    const at = placesInside().get(id);
    const block = at === undefined ? undefined : blocks[at];
    // Of a block that is one part as a whole, the parts in it cannot be named.
    if (at === undefined || block === undefined || block.shown.isPart) return null;
    const node = partNodesOf.get(block)?.get(id);
    return node === undefined ? null : { node, at };
  };
  return { blocks, elementOf, standIn, find };
};
