import { updateYFragment } from "@tiptap/y-tiptap";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { writeAsRestore } from "./docMergeClients.ts";
import { charactersOf } from "./docMergeRuns.ts";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";

/**
 * Going back to an earlier state of a doc as an edit on top of the current
 * one. An editor may hold words it has not saved, so each block changes in
 * place, found by what it is and not by where it stands: matched by position
 * alone, a block deleted since would shift all others, and unsaved words
 * would end up in another paragraph.
 */

type Parent = Y.XmlFragment | Y.XmlElement;

const textOf = (element: Y.XmlElement): string =>
  element
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlElement) return textOf(child);
      return child instanceof Y.XmlText
        ? charactersOf(child)
            .map(({ char }) => char)
            .join("")
        : "";
    })
    .join("");

/** The ids of `element` and the blocks in it: a list has none of its own. */
const idsOfElement = (element: Y.XmlElement): ReadonlyArray<string> => {
  const id: unknown = element.getAttribute("blockId");
  return [
    ...(typeof id === "string" && id !== "" ? [id] : []),
    ...element
      .toArray()
      .flatMap((child) => (child instanceof Y.XmlElement ? idsOfElement(child) : [])),
  ];
};

const idsOfNode = (node: ProseMirrorNode): ReadonlyArray<string> => {
  const ids: Array<string> = [];
  const visit = (child: ProseMirrorNode) => {
    const id: unknown = child.attrs["blockId"];
    if (typeof id === "string" && id !== "") ids.push(id);
    return true;
  };
  visit(node);
  node.descendants(visit);
  return ids;
};

/** What a block is matched by. */
interface Block {
  readonly name: string;
  readonly ids: ReadonlyArray<string>;
  readonly text: string;
}

/** The longest run of `pairs` (in order of `to`) that is in order of `from` as well. */
const inOrder = (
  pairs: ReadonlyArray<{ readonly from: number; readonly to: number }>,
): ReadonlyArray<{ readonly from: number; readonly to: number }> => {
  const tails: Array<number> = [];
  const previous: Array<number> = [];
  pairs.forEach(({ from }, index) => {
    let at = 0;
    for (let end = tails.length; at < end;) {
      const middle = (at + end) >> 1;
      if (pairs[tails[middle]!]!.from < from) at = middle + 1;
      else end = middle;
    }
    previous[index] = at === 0 ? -1 : tails[at - 1]!;
    tails[at] = index;
  });
  const run: Array<{ readonly from: number; readonly to: number }> = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) {
    run.push(pairs[index]!);
  }
  return run.reverse();
};

/** For each of `wanted` the one of `current` it is, by index, in order; `undefined` for a new one. */
const matchBlocks = (
  current: ReadonlyArray<Block>,
  wanted: ReadonlyArray<Block>,
): ReadonlyArray<number | undefined> => {
  const matches: Array<number | undefined> = wanted.map(() => undefined);
  type KeysOf = (block: Block) => ReadonlyArray<string>;

  const match = (from: number, fromEnd: number, to: number, toEnd: number, by: number) => {
    if (from >= fromEnd || to >= toEnd) {
      return;
    }
    const keysOf = keys[by];
    if (keysOf === undefined) {
      // What is left between two known blocks: the same kind in the same
      // place, unless their ids say they are not the same block.
      let at = from;
      for (let index = to; index < toEnd; index += 1) {
        const block = wanted[index]!;
        const other = current
          .slice(at, fromEnd)
          .findIndex(
            ({ name, ids }) => name === block.name && (ids.length === 0 || block.ids.length === 0),
          );
        if (other >= 0) {
          matches[index] = at + other;
          at += other + 1;
        }
      }
      return;
    }
    const places = new Map<string, number>();
    for (let index = fromEnd - 1; index >= from; index -= 1) {
      for (const key of keysOf(current[index]!)) places.set(key, index);
    }
    const pairs = wanted.slice(to, toEnd).flatMap((block, index) => {
      const place = keysOf(block)
        .map((key) => places.get(key))
        .find((found) => found !== undefined && current[found]!.name === block.name);
      return place === undefined ? [] : [{ from: place, to: to + index }];
    });
    let nextFrom = from;
    let nextTo = to;
    for (const pair of inOrder(pairs)) {
      match(nextFrom, pair.from, nextTo, pair.to, by + 1);
      matches[pair.to] = pair.from;
      nextFrom = pair.from + 1;
      nextTo = pair.to + 1;
    }
    match(nextFrom, fromEnd, nextTo, toEnd, by + 1);
  };
  const keys: ReadonlyArray<KeysOf> = [({ ids }) => ids, ({ text }) => (text === "" ? [] : [text])];
  match(0, current.length, 0, wanted.length, 0);
  return matches;
};

const emptyMeta = () => ({ mapping: new Map(), isOMark: new Map() });

const writeAttributes = (element: Y.XmlElement, node: ProseMirrorNode) => {
  const held: Record<string, unknown> = element.getAttributes();
  for (const [name, value] of Object.entries(node.attrs)) {
    if (value === null || value === undefined) {
      if (name in held) element.removeAttribute(name);
    } else if (JSON.stringify(held[name]) !== JSON.stringify(value)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- typed for text only, but it holds any plain value
      element.setAttribute(name, value as string);
    }
  }
};

/** Whether `node` holds blocks and `element` too, to be matched one by one. */
const holdBlocks = (element: Y.XmlElement, node: ProseMirrorNode): boolean =>
  !node.isTextblock &&
  node.childCount > 0 &&
  element.toArray().every((child) => child instanceof Y.XmlElement);

const writeBlocks = (ydoc: Y.Doc, parent: Parent, node: ProseMirrorNode): void => {
  const elements = parent.toArray().filter((child) => child instanceof Y.XmlElement);
  const nodes = node.children;
  const matches = matchBlocks(
    elements.map((element) => ({
      name: element.nodeName,
      ids: idsOfElement(element),
      text: textOf(element),
    })),
    nodes.map((child) => ({
      name: child.type.name,
      ids: idsOfNode(child),
      text: child.textContent,
    })),
  );
  const kept = new Set(matches);
  for (let index = elements.length - 1; index >= 0; index -= 1) {
    if (!kept.has(index)) parent.delete(index, 1);
  }
  nodes.forEach((child, index) => {
    const at = matches[index];
    const element = at === undefined ? undefined : elements[at];
    if (element === undefined) {
      const added = new Y.XmlElement(child.type.name);
      parent.insert(index, [added]);
      updateYFragment(ydoc, added, child, emptyMeta());
    } else if (holdBlocks(element, child)) {
      writeAttributes(element, child);
      writeBlocks(ydoc, element, child);
    } else {
      updateYFragment(ydoc, element, child, emptyMeta());
    }
  });
};

/**
 * `current` changed to read as `wanted` does, as an edit on top of it. A
 * doc goes back to an earlier state this way: the earlier bytes themselves
 * say nothing new to an editor that has seen them, and its next save would
 * bring back all that came after. Throws when either does not read.
 */
export const docUpdateReadingAs = (current: Uint8Array, wanted: Uint8Array): Uint8Array => {
  const source = decodeYDocFromUpdate(wanted);
  const ydoc = decodeYDocFromUpdate(current);
  try {
    writeAsRestore(ydoc);
    const node = readProseMirrorDocFromYDoc(source);
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    ydoc.transact(({ deleteSet }) => {
      writeBlocks(ydoc, fragment, node);
      if (deleteSet.clients.size > 0 && Y.getState(ydoc.store, ydoc.clientID) === 0) {
        // It only took words away, which says nothing of who did. An editor has
        // to see that this was a restore, so it writes something nobody sees.
        fragment.insert(0, [new Y.XmlText()]);
        fragment.delete(0, 1);
      }
    });
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    source.destroy();
    ydoc.destroy();
  }
};
