import * as Y from "yjs";
import { writeRepair } from "./docMergeClients.ts";
import {
  deltaOf,
  dropTwinPictures,
  itemOf,
  type MergeLosses,
  plainTextOf,
  rescueLost,
} from "./docMergeRescue.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";

export { docUpdateReadingAs } from "./docRestore.ts";

/**
 * Merges two states of one prose doc that were edited apart, for a doc kept
 * in a file (Studio's) rather than in a doc room.
 *
 * Plain Yjs does most of it, but not all of what a file needs:
 * - What one side writes in a block the other deletes or replaces (a
 *   paragraph made a heading is a new element) disappears with that block,
 *   though nobody deleted it. Here it comes back (`docMergeRescue.ts`).
 * - Two valid edits can add up to a doc the schema refuses: a list both
 *   emptied from their own end. The editor deletes such a block with all it
 *   holds, and a reader that checks the schema refuses the whole doc.
 *
 * More than one copy of the doc may find the same damage, so every repair is
 * written the same way wherever it is made (`docMergeClients.ts`).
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
 * container left empty or without its first paragraph, or marks that exclude
 * each other. Two runs of text side by side, where both typed the first words
 * of a paragraph, are joined too: whoever writes in it next would.
 */
const tidy = (ydoc: Y.Doc, parent: Y.XmlFragment | Y.XmlElement): boolean => {
  let isTidied = false;
  let previous: Y.XmlText | null = null;
  let index = 0;
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      if (previous !== null) {
        const text: Y.XmlText = previous;
        const words = deltaOf(child);
        writeRepair(
          ydoc,
          ["join", itemOf(text)?.id, plainTextOf(text), itemOf(child)?.id, words],
          () => {
            text.applyDelta([{ retain: text.length }, ...words]);
          },
        );
        parent.delete(index, 1);
        isTidied = true;
        continue;
      }
      previous = child;
    } else {
      previous = null;
      if (child instanceof Y.XmlElement) {
        isTidied = tidy(ydoc, child) || isTidied;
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
    const place = parent instanceof Y.XmlElement ? (itemOf(parent)?.id ?? null) : null;
    const before = Y.getTypeChildren(parent)[0]?.id ?? null;
    writeRepair(ydoc, ["paragraph", place, before], () => {
      parent.insert(0, [new Y.XmlElement("paragraph")]);
    });
    isTidied = true;
  }
  return isTidied;
};

const noLosses: MergeLosses = { areAny: false, isLost: () => false };

/**
 * What `update` holds that `ydoc` does not, `null` for nothing: Yjs reads a
 * state several times faster than it applies one, and most of it is known.
 */
export const newsFor = (ydoc: Y.Doc, update: Uint8Array): Uint8Array | null => {
  const news = Y.diffUpdate(update, Y.encodeStateVector(ydoc));
  return Y.snapshotContainsUpdate(Y.snapshot(ydoc), news) ? null : news;
};

/**
 * Merges two whole states of the same doc. Merging the same again changes
 * nothing. Throws on bytes Yjs cannot apply, and on a part of a state that
 * builds on something `current` does not hold.
 */
export const mergeDocStates = (current: Uint8Array, update: Uint8Array): DocMerge => {
  const ydoc = decodeYDocFromUpdate(current);
  try {
    const news = newsFor(ydoc, update);
    if (news === null) {
      // It may still say that the person deleted words which were rescued here since.
      const isRepaired = rescueLost(ydoc, update, noLosses);
      return { state: isRepaired ? Y.encodeStateAsUpdate(ydoc) : current, repaired: isRepaired };
    }
    const deletedByEither = Y.mergeDeleteSets([
      Y.createDeleteSetFromStructStore(ydoc.store),
      Y.decodeUpdate(news).ds,
    ]);
    Y.applyUpdate(ydoc, news);
    if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) {
      throw new Error("The update builds on a state this doc does not hold.");
    }
    const deleted = Y.createDeleteSetFromStructStore(ydoc.store);
    const losses: MergeLosses = {
      areAny: !Y.equalDeleteSets(deleted, deletedByEither),
      isLost: (id) => Y.isDeleted(deleted, id) && !Y.isDeleted(deletedByEither, id),
    };
    let isRepaired = false;
    for (const side of [current, update]) {
      isRepaired = rescueLost(ydoc, side, losses) || isRepaired;
    }
    isRepaired = dropTwinPictures(ydoc) || isRepaired;
    isRepaired = tidy(ydoc, ydoc.getXmlFragment(docYjsFragmentName)) || isRepaired;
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
  if (newsFor(ydoc, update) === null) {
    return false;
  }
  const { state, repaired } = mergeDocStates(Y.encodeStateAsUpdate(ydoc), update);
  const news = newsFor(ydoc, state);
  if (news !== null) Y.applyUpdate(ydoc, news, origin);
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
