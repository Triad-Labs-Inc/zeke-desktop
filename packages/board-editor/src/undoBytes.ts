import * as Y from "yjs";

type Step = Y.UndoManager["undoStack"][number];

/** A restored struct may name one neighbour more than the one it is made from. */
const restoredStructBytes = 12;
/** What stays in the document of a struct that is deleted. */
const deletedStructBytes = 16;

/**
 * Whether `item`, or what an earlier undo or redo put in its place, is on
 * the board. Someone may have split what took its place, so its position in
 * each is followed along, as Yjs does.
 */
const isLive = (ydoc: Y.Doc, item: Y.Item): boolean => {
  let latest: Y.Item | Y.GC = item;
  let offset = 0;
  while (latest instanceof Y.Item && latest.redone !== null) {
    const { client, clock }: Y.ID = latest.redone;
    latest = Y.getItem(ydoc.store, Y.createID(client, clock + offset));
    offset += clock - latest.id.clock;
  }
  return latest instanceof Y.Item && !latest.deleted;
};

/**
 * Whether Yjs is certain to bring `item`, which `step` deleted, back. It
 * leaves one out whose parent stays deleted, or whose entry someone wrote
 * since; where that takes more to tell, the answer is no.
 */
const isSurelyRestored = (item: Y.Item, step: Step): boolean => {
  if (item.redone !== null) return true;
  const { parent, parentSub } = item;
  if (!(parent instanceof Y.AbstractType)) return false;
  if (parentSub !== null && item.right !== null) return false;
  // oxlint-disable-next-line no-underscore-dangle -- the name is Yjs's
  const holder = parent._item;
  if (holder === null || !holder.deleted || holder.redone !== null) return true;
  return (
    Y.isDeleted(step.deletions, holder.id) &&
    !Y.isDeleted(step.insertions, holder.id) &&
    isSurelyRestored(holder, step)
  );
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
    for (const step of stack.toReversed()) {
      const { insertions, deletions } = step;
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
        if (!(struct instanceof Y.Item) || Y.isDeleted(insertions, struct.id)) return;
        changesSomething ||= isSurelyRestored(struct, step);
        if (struct.redone !== null) return;
        struct.write(restored, 0);
        growth += restoredStructBytes;
        restoresSomething = true;
      });
      growth += restored.toUint8Array().byteLength - removed.toUint8Array().byteLength;
      most = Math.max(most, restoresSomething ? growth : 0);
      // Yjs passes over a step that changes nothing by now and goes on to the one before it.
      // Where that is not certain here, the most any of them takes is what counts.
      if (changesSomething) break;
    }
  });
  return most;
};
