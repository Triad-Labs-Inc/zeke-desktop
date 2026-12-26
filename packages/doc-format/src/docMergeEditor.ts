import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
  yUndoPluginKey,
} from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { bringsRestoredWords } from "./docMergeClients.ts";
import { mergeIntoOpenDoc, newsFor } from "./docMerge.ts";
import { rescuedPlaceOf, rewrittenSince } from "./docMergeRescue.ts";
import { charactersOf, itemOf, placeBeside, textsIn } from "./docMergeRuns.ts";

/** A set of characters, as an undo step keeps what it wrote. */
type Characters = ReturnType<typeof Y.createDeleteSet>;

const setOf = (ids: ReadonlyArray<Y.ID>): Characters => {
  const set = Y.createDeleteSet();
  for (const { client, clock } of ids) {
    const ranges = set.clients.get(client) ?? [];
    // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- Yjs reads only these two, and keeps the class to itself
    ranges.push({ clock, len: 1 });
    set.clients.set(client, ranges);
  }
  return Y.mergeDeleteSets([set]);
};

/** What an undo step wrote, with what it is now where an undo or redo wrote it again. */
const writtenBy = (ydoc: Y.Doc, insertions: Characters): Characters => {
  const again: Array<Y.ID> = [];
  const follow = (client: number, from: number, to: number) => {
    let clock = from;
    while (clock < to) {
      const item: unknown = Y.getItem(ydoc.store, Y.createID(client, clock));
      if (!(item instanceof Y.Item) && !(item instanceof Y.GC)) return;
      const end = Math.min(to, item.id.clock + item.length);
      if (item instanceof Y.Item && item.redone !== null) {
        const { client: next, clock: start } = item.redone;
        const shift = start - item.id.clock;
        for (let at = clock; at < end; at += 1) again.push(Y.createID(next, at + shift));
        follow(next, clock + shift, end + shift);
      }
      clock = end;
    }
  };
  for (const [client, ranges] of insertions.clients) {
    for (const { clock, len } of ranges) follow(client, clock, clock + len);
  }
  return Y.mergeDeleteSets([insertions, setOf(again)]);
};

/**
 * `mergeIntoOpenDoc` for the doc of a mounted `editor`, which has more to
 * keep than its text:
 * - A caret in a block that is gone goes to the words rescued from it. The
 *   person is typing there, and would go on in the paragraph after it.
 * - Undo takes back words the person typed where they stand now, not only
 *   where they were typed.
 * - The undo history ends at a restore. It holds the words the person deleted
 *   before, and a restore wrote those back: undoing would put them in twice.
 */
export const mergeIntoEditor = (editor: Editor, update: Uint8Array, origin: unknown): boolean => {
  const binding = ySyncPluginKey.getState(editor.state)?.binding;
  if (!binding) {
    throw new Error("The editor is not on a Yjs doc.");
  }
  const { doc: ydoc, type: fragment } = binding;
  if (newsFor(ydoc, update) === null) {
    // As it is for most of an editor's own saves.
    return false;
  }
  const positionIn = (text: Y.XmlText, index: number): number | null =>
    relativePositionToAbsolutePosition(
      ydoc,
      fragment,
      Y.createRelativePositionFromTypeIndex(text, index, -1),
      binding.mapping,
    );
  const isRestored = bringsRestoredWords(ydoc, update);
  const { anchor, head } = editor.state.selection;
  const places = [anchor, head].map((position) => {
    const relative = absolutePositionToRelativePosition(position, fragment, binding.mapping);
    const place = Y.createAbsolutePositionFromRelativePosition(relative, ydoc);
    const text = place?.type instanceof Y.XmlText ? place.type : null;
    const item = text === null ? null : itemOf(text);
    const inText =
      place === null || text === null || item === null
        ? null
        : {
            text: item.id,
            index: place.index,
            block: text.parent,
            ids: charactersOf(text).map(({ source }) => source),
          };
    return { relative, inText };
  });
  const undoManager = yUndoPluginKey.getState(editor.state)?.undoManager;
  const steps = [...(undoManager?.undoStack ?? []), ...(undoManager?.redoStack ?? [])].map(
    (step) => ({ step, written: writtenBy(ydoc, step.insertions) }),
  );
  const earlier = Y.encodeStateAsUpdate(ydoc);

  const isRepaired = mergeIntoOpenDoc(ydoc, update, origin);

  if (isRestored) {
    undoManager?.clear();
  } else if (steps.length > 0) {
    const rewritten = rewrittenSince(ydoc, earlier);
    for (const { step, written } of steps) {
      const moved = rewritten.flatMap(({ copies, holders }) => {
        const own = copies.filter(({ of }) => Y.isDeleted(written, of)).map(({ id }) => id);
        return own.length === 0 ? [] : [...own, ...holders];
      });
      if (moved.length > 0) {
        step.insertions = Y.mergeDeleteSets([step.insertions, setOf(moved)]);
      }
    }
  }
  const [newAnchor, newHead] = places.map(({ inText: place }) => {
    if (place === null || !Y.getItem(ydoc.store, place.text).deleted) {
      return null;
    }
    const rescued = rescuedPlaceOf(ydoc, earlier, place);
    if (rescued !== null) {
      return positionIn(rescued.text, rescued.index);
    }
    // Both sides typed the first words of a paragraph, and the person's run
    // was joined to the other's.
    const { block, ids, index } = place;
    const beside =
      block instanceof Y.XmlElement
        ? placeBeside(textsIn(block), ids.slice(0, index), ids.slice(index))
        : null;
    return beside === null ? null : positionIn(beside.text, beside.index);
  });
  const moved = newHead ?? newAnchor;
  if (moved !== null && moved !== undefined) {
    /** Where the other end is, when what it stands in is still there. */
    const stayed = ({ relative }: (typeof places)[number]): number | null => {
      const type = Y.createAbsolutePositionFromRelativePosition(relative, ydoc)?.type;
      const isThere =
        type === fragment ||
        ((type instanceof Y.XmlText || type instanceof Y.XmlElement) &&
          itemOf(type)?.deleted === false);
      return isThere
        ? relativePositionToAbsolutePosition(ydoc, fragment, relative, binding.mapping)
        : null;
    };
    const { tr } = editor.state;
    tr.setSelection(
      TextSelection.between(
        tr.doc.resolve(newAnchor ?? stayed(places[0]!) ?? moved),
        tr.doc.resolve(newHead ?? stayed(places[1]!) ?? moved),
      ),
    );
    editor.view.dispatch(tr.setMeta("addToHistory", false));
  }
  return isRepaired;
};
