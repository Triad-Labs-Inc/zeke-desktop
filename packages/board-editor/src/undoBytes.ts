import * as Y from "yjs";

type Step = Y.UndoManager["undoStack"][number];

/** A restored struct may name one neighbour more than the one it is made from. */
const restoredStructBytes = 12;
/** What stays in the document of a struct that is deleted. */
const deletedStructBytes = 16;

/** Whether `item`, or what an earlier undo or redo put in its place, is on the board. */
const isLive = (ydoc: Y.Doc, item: Y.Item): boolean => {
  let latest: Y.Item | Y.GC = item;
  while (latest instanceof Y.Item && latest.redone !== null) {
    latest = Y.getItem(ydoc.store, latest.redone);
  }
  return latest instanceof Y.Item && !latest.deleted;
};

/**
 * The most the document grows when the last step of `stack` is run
 * backwards, in bytes; 0 or less when that takes away as much as it brings
 * back, or brings back nothing.
 *
 * It is worked out from the step, as trying it on a copy of the document
 * goes wrong: a copy does not know which items an earlier undo restored
 * (`Item.redone`), so there the same step does something else.
 */
export const bytesToRestore = (ydoc: Y.Doc, stack: ReadonlyArray<Step>): number => {
  let most = Number.NEGATIVE_INFINITY;
  ydoc.transact((transaction) => {
    for (const { insertions, deletions } of stack.toReversed()) {
      const restored = new Y.UpdateEncoderV1();
      const removed = new Y.UpdateEncoderV1();
      let growth = 0;
      let changesSomething = false;
      let restoresSomething = false;
      Y.iterateDeletedStructs(transaction, insertions, (struct) => {
        if (!(struct instanceof Y.Item) || !isLive(ydoc, struct)) return;
        changesSomething = true;
        if (struct.deleted) return;
        struct.write(removed, 0);
        growth += deletedStructBytes;
      });
      Y.iterateDeletedStructs(transaction, deletions, (struct) => {
        // Yjs restores nothing twice, nor what the step itself had put in.
        if (!(struct instanceof Y.Item) || struct.redone !== null) return;
        if (Y.isDeleted(insertions, struct.id)) return;
        struct.write(restored, 0);
        growth += restoredStructBytes;
        restoresSomething = true;
      });
      growth += restored.toUint8Array().byteLength - removed.toUint8Array().byteLength;
      most = Math.max(most, restoresSomething ? growth : 0);
      // Yjs passes over a step that changes nothing by now and goes on to the one before it.
      if (changesSomething) break;
    }
  });
  return most;
};
