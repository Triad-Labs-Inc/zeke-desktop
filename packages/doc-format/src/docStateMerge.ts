import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { readProseMirrorNodeOf } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { randomUuid } from "./randomUuid.ts";
import { agentDocSchema, elementsOf } from "./studioDocModel.ts";
import { DocWriter } from "./studioDocWriter.ts";
import { itemOf, itemsIn } from "./yjsItems.ts";

/**
 * Merging two states of one doc without losing words. Yjs keeps what two
 * people wrote in the same text, but when one deletes a block (or turns it
 * into another kind, or rewrites the list around it) while the other types
 * in it, the block goes and so does what was typed. That block is put back.
 */

type Known = ReadonlyMap<number, number>;

const isNewTo = (known: Known, { id, length }: Y.Item) =>
  id.clock + length > (known.get(id.client) ?? 0);

/** Whether someone wrote words in `text` that the state `known` never had. */
const holdsNews = (text: Y.XmlText, known: Known): boolean =>
  itemsIn(text).some(
    (item) =>
      !item.deleted &&
      item.content instanceof Y.ContentString &&
      isNewTo(known, item) &&
      /\S/.test(item.content.str),
  );

/** A text block, picture or link preview one side wrote and the other has not seen. */
interface News {
  readonly node: ProseMirrorNode;
  /** The block itself, and the texts in it that hold the new words: gone when any of them is. */
  readonly ids: ReadonlyArray<Y.ID>;
  /** The doc's own blocks from the one it is in up, the nearest first. */
  readonly above: ReadonlyArray<Y.ID>;
}

const newsIn = (ydoc: Y.Doc, known: Known): ReadonlyArray<News> => {
  const { nodes } = agentDocSchema();
  const news: Array<News> = [];
  const blocks = elementsOf(ydoc.getXmlFragment(docYjsFragmentName));
  const visit = (element: Y.XmlElement, at: number) => {
    const own = itemOf(element);
    if (own === null) return;
    const isMedia = element.nodeName === "docImage" || element.nodeName === "docLinkPreview";
    if (nodes[element.nodeName]?.isTextblock !== true && !isMedia) {
      for (const child of elementsOf(element)) visit(child, at);
      return;
    }
    const texts = element.toArray().flatMap((child) => {
      const item = child instanceof Y.XmlText && holdsNews(child, known) ? itemOf(child) : null;
      return item === null ? [] : [item.id];
    });
    if (texts.length === 0 && !(isMedia && isNewTo(known, own))) return;
    const above = blocks
      .slice(0, at + 1)
      .reverse()
      .flatMap((block) => itemOf(block)?.id ?? []);
    news.push({ node: readProseMirrorNodeOf(element), ids: [own.id, ...texts], above });
  };
  for (const [at, block] of blocks.entries()) visit(block, at);
  return news;
};

const isGone = (ydoc: Y.Doc, id: Y.ID) => Y.getItem(ydoc.store, id).deleted;
const knownTo = (ydoc: Y.Doc): Known => Y.decodeStateVector(Y.encodeStateVector(ydoc));

/**
 * Merges `other`, the whole state of the same doc from elsewhere, into
 * `ydoc`. A block that one side deleted while the other wrote in it is put
 * back near where it was, whichever side did which; what the other side kept
 * of it may then be there twice. Answers how many were put back. The other
 * side must get the merged state in turn. Throws, with `ydoc` as it was, on
 * content the schema cannot read.
 */
export const mergeDocState = (ydoc: Y.Doc, other: Uint8Array, origin?: unknown): number => {
  const theirs = new Y.Doc();
  let news: ReadonlyArray<News>;
  try {
    Y.applyUpdate(theirs, other);
    news = [...newsIn(ydoc, knownTo(theirs)), ...newsIn(theirs, knownTo(ydoc))];
  } finally {
    theirs.destroy();
  }
  Y.applyUpdate(ydoc, other, origin);
  const lost = news.filter(({ ids }) => ids.some((id) => isGone(ydoc, id)));
  if (lost.length === 0) return 0;
  // Its own transaction: Yjs takes all that is written while it applies an update for the other side's.
  ydoc.transact(() => {
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    const writer = new DocWriter(ydoc, new Map());
    /** How many were put back below each block, so that the next goes below those. */
    const below = new Map<unknown, number>();
    for (const { node, above } of lost) {
      const id = above.find((each) => !isGone(ydoc, each));
      const item = id === undefined ? null : Y.getItem(ydoc.store, id);
      const count = below.get(item) ?? 0;
      const at = elementsOf(fragment).findIndex((block) => itemOf(block) === item) + 1 + count;
      // A new id: a block that was turned into another, or stayed, has the old one.
      const attrs = "blockId" in node.attrs ? { ...node.attrs, blockId: randomUuid() } : node.attrs;
      writer.insert(fragment, at, node.type.create(attrs, node.content));
      below.set(item, count + 1);
    }
  }, origin);
  return lost.length;
};
