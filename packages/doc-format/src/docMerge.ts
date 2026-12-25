import { updateYFragment } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { randomUuid } from "./randomUuid.ts";

/**
 * Merges two states of one prose doc that were edited apart, for a doc kept
 * in a file (Studio's) rather than in a doc room.
 *
 * Plain Yjs does most of it, but not all of what a file needs:
 * - What one side writes in a block the other deletes or replaces (a
 *   paragraph made a heading is a new element) disappears with that block,
 *   though nobody deleted it. Here it comes back as a block of its own,
 *   right after where it stood.
 * - Two valid edits can add up to a doc the schema refuses: a list both
 *   emptied from their own end. The editor deletes such a block with all it
 *   holds, and a reader that checks the schema refuses the whole doc.
 */

export interface DocMerge {
  /** The doc's whole state with both in it: the very bytes given when there was nothing to merge. */
  readonly state: Uint8Array;
  /** Whether it holds something neither side has, which has to be saved again. */
  readonly repaired: boolean;
}

/** Containers that hold nothing once empty. */
const goneWhenEmpty: ReadonlySet<string> = new Set([
  "bulletList",
  "orderedList",
  "taskList",
  "listItem",
  "taskItem",
  "blockquote",
  "tableRow",
  "table",
]);
const startsWithParagraph: ReadonlySet<string> = new Set([
  "listItem",
  "taskItem",
  "tableCell",
  "tableHeader",
]);

/** Whether a merge deleted the character or block of this id although neither side had. */
type IsLost = (id: Y.ID) => boolean;

/** The item that holds `block` in its doc: Yjs has no other name for it. */
// oxlint-disable-next-line eslint/no-underscore-dangle
const itemOf = (block: Y.XmlElement): Y.Item | null => block._item;

interface TextRun {
  readonly insert: string;
  readonly attributes: Record<string, unknown>;
}

/** The lost words of one text block, with their marks; a space keeps apart those that did not touch. */
const lostRunsOf = (block: Y.XmlElement, isLost: IsLost): ReadonlyArray<TextRun> => {
  const runs: Array<TextRun> = [];
  let isApart = false;
  for (const text of block.toArray()) {
    const marks = new Map<string, unknown>();
    for (const item of text instanceof Y.XmlText ? Y.getTypeChildren(text) : []) {
      if (item.deleted) {
        continue;
      }
      if (item.content instanceof Y.ContentFormat) {
        const { key, value } = item.content;
        if (value === null) marks.delete(key);
        else marks.set(key, value);
      } else if (item.content instanceof Y.ContentString) {
        const { str } = item.content;
        let words = "";
        for (let at = 0; at < str.length; at += 1) {
          if (isLost(Y.createID(item.id.client, item.id.clock + at))) words += str[at];
        }
        if (words === "") {
          isApart = true;
          continue;
        }
        const before = runs.at(-1)?.insert ?? " ";
        const needsSpace = isApart && !/\s$/.test(before) && !/^\s/.test(words);
        runs.push({
          insert: needsSpace ? ` ${words}` : words,
          attributes: Object.fromEntries(marks),
        });
        isApart = false;
      }
    }
    isApart = true;
  }
  return runs.some((run) => run.insert.trim() !== "") ? runs : [];
};

/** New blocks holding what was lost in `element`, in the order it stood there. */
const rescuedFrom = (element: Y.XmlElement, isLost: IsLost): ReadonlyArray<Y.XmlElement> => {
  if (element.nodeName === "docImage") {
    const item = itemOf(element);
    if (item === null || !isLost(item.id)) {
      return [];
    }
    const image = new Y.XmlElement(element.nodeName);
    for (const [name, value] of Object.entries(element.getAttributes())) {
      if (value !== undefined) image.setAttribute(name, value);
    }
    return [image];
  }
  const rescued: Array<Y.XmlElement> = [];
  const runs = lostRunsOf(element, isLost);
  if (runs.length > 0) {
    const block = new Y.XmlElement(element.nodeName === "codeBlock" ? "codeBlock" : "paragraph");
    block.setAttribute("blockId", randomUuid());
    const text = new Y.XmlText();
    text.applyDelta([...runs]);
    block.insert(0, [text]);
    rescued.push(block);
  }
  for (const child of element.toArray()) {
    if (child instanceof Y.XmlElement) rescued.push(...rescuedFrom(child, isLost));
  }
  return rescued;
};

/** Puts back in `ydoc` what was lost of `side`, a state merged into it, where it stood. */
const rescueLost = (ydoc: Y.Doc, side: Uint8Array, isLost: IsLost): boolean => {
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  const source = decodeYDocFromUpdate(side);
  let isRescued = false;
  try {
    for (const top of source.getXmlFragment(docYjsFragmentName).toArray()) {
      const item = top instanceof Y.XmlElement ? itemOf(top) : null;
      const blocks = top instanceof Y.XmlElement ? rescuedFrom(top, isLost) : [];
      if (item !== null && blocks.length > 0) {
        // A deleted block still marks its place in the doc.
        const place: unknown = Y.getItem(ydoc.store, item.id);
        if (place instanceof Y.Item && place.parent === fragment) {
          fragment.insertAfter(place, [...blocks]);
        } else {
          fragment.push([...blocks]);
        }
        isRescued = true;
      }
    }
  } finally {
    source.destroy();
  }
  return isRescued;
};

/** `text`'s runs: `toDelta` is typed `any`, each op is `{ insert, attributes? }`. */
const deltaOf = (text: Y.XmlText): ReadonlyArray<object> => {
  const delta: unknown = text.toDelta();
  const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
  return ops.filter((op) => typeof op === "object" && op !== null);
};

/** Leaves inline code without the other marks, which the schema refuses beside it. */
const tidyMarks = (text: Y.XmlText): boolean => {
  let isTidied = false;
  let at = 0;
  for (const op of deltaOf(text)) {
    const insert: unknown = Reflect.get(op, "insert");
    const attributes: unknown = Reflect.get(op, "attributes");
    const length = typeof insert === "string" ? insert.length : 1;
    if (typeof attributes === "object" && attributes !== null && "code" in attributes) {
      const others = Object.keys(attributes).filter((key) => key !== "code");
      if (others.length > 0) {
        text.format(at, length, Object.fromEntries(others.map((key) => [key, null])));
        isTidied = true;
      }
    }
    at += length;
  }
  return isTidied;
};

/**
 * Makes what two sides left together fit the schema again. Each only ever
 * puts in a block what may stand there, so all that can be wrong is a
 * container left empty or without its first paragraph, two text runs side
 * by side, or marks that exclude each other.
 */
const tidy = (parent: Y.XmlFragment | Y.XmlElement): boolean => {
  let isTidied = false;
  let previous: Y.XmlText | null = null;
  let index = 0;
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      if (previous !== null) {
        previous.applyDelta([{ retain: previous.length }, ...deltaOf(child)]);
        parent.delete(index, 1);
        isTidied = true;
        continue;
      }
      previous = child;
    } else {
      previous = null;
      if (child instanceof Y.XmlElement) {
        isTidied = tidy(child) || isTidied;
        if (child.length === 0 && goneWhenEmpty.has(child.nodeName)) {
          parent.delete(index, 1);
          isTidied = true;
          continue;
        }
      }
    }
    index += 1;
  }
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) isTidied = tidyMarks(child) || isTidied;
  }
  const first = parent.length === 0 ? undefined : parent.get(0);
  const lacksParagraph =
    parent instanceof Y.XmlElement
      ? startsWithParagraph.has(parent.nodeName) &&
        !(first instanceof Y.XmlElement && first.nodeName === "paragraph") &&
        // One left empty is taken away by its own parent.
        !(first === undefined && goneWhenEmpty.has(parent.nodeName))
      : first === undefined;
  if (lacksParagraph) {
    parent.insert(0, [new Y.XmlElement("paragraph")]);
    isTidied = true;
  }
  return isTidied;
};

/**
 * Merges two whole states of the same doc. Merging the same again changes
 * nothing. Throws on bytes Yjs cannot apply, and on a part of a state that
 * builds on something `current` does not hold.
 */
export const mergeDocStates = (current: Uint8Array, update: Uint8Array): DocMerge => {
  const ydoc = decodeYDocFromUpdate(current);
  try {
    const seen = Y.snapshot(ydoc);
    if (Y.snapshotContainsUpdate(seen, update)) {
      return { state: current, repaired: false };
    }
    const deletedByEither = Y.mergeDeleteSets([seen.ds, Y.decodeUpdate(update).ds]);
    Y.applyUpdate(ydoc, update);
    if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) {
      throw new Error("The update builds on a state this doc does not hold.");
    }
    const deleted = Y.createDeleteSetFromStructStore(ydoc.store);
    const isLost: IsLost = (id) => Y.isDeleted(deleted, id) && !Y.isDeleted(deletedByEither, id);
    let isRepaired = false;
    if (!Y.equalDeleteSets(deleted, deletedByEither)) {
      isRepaired = [current, update].map((side) => rescueLost(ydoc, side, isLost)).includes(true);
    }
    isRepaired = tidy(ydoc.getXmlFragment(docYjsFragmentName)) || isRepaired;
    return { state: Y.encodeStateAsUpdate(ydoc), repaired: isRepaired };
  } finally {
    ydoc.destroy();
  }
};

/**
 * {@link mergeDocStates} into an open doc, as one change of `origin`: an
 * editor on `ydoc` keeps its caret, selection and undo history, and never
 * sees the doc before it is repaired, which it would mend by deleting.
 * Answers whether it was repaired.
 */
export const mergeIntoOpenDoc = (ydoc: Y.Doc, update: Uint8Array, origin: unknown): boolean => {
  if (Y.snapshotContainsUpdate(Y.snapshot(ydoc), update)) {
    return false;
  }
  const { state, repaired } = mergeDocStates(Y.encodeStateAsUpdate(ydoc), update);
  Y.applyUpdate(ydoc, state, origin);
  return repaired;
};

/** Whether the state `whole` holds everything `part` does, so it was written on top of it. */
export const docUpdateContains = (whole: Uint8Array, part: Uint8Array): boolean => {
  const ydoc = decodeYDocFromUpdate(whole);
  try {
    return Y.snapshotContainsUpdate(Y.snapshot(ydoc), part);
  } finally {
    ydoc.destroy();
  }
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
    updateYFragment(
      ydoc,
      ydoc.getXmlFragment(docYjsFragmentName),
      readProseMirrorDocFromYDoc(source),
      { mapping: new Map(), isOMark: new Map() },
    );
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    source.destroy();
    ydoc.destroy();
  }
};
