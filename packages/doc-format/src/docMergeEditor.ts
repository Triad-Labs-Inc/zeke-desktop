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
import { rescuedPlaceOf } from "./docMergeRescue.ts";
import { charactersOf, itemOf, placeBeside, textsIn } from "./docMergeRuns.ts";

/**
 * `mergeIntoOpenDoc` for the doc of a mounted `editor`, which has more to
 * keep than its text:
 * - A caret in a block that is gone goes to the words rescued from it. The
 *   person is typing there, and would go on in the paragraph after it.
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
    const place = Y.createAbsolutePositionFromRelativePosition(
      absolutePositionToRelativePosition(position, fragment, binding.mapping),
      ydoc,
    );
    const text = place?.type instanceof Y.XmlText ? place.type : null;
    const item = text === null ? null : itemOf(text);
    return place === null || text === null || item === null
      ? null
      : {
          text: item.id,
          index: place.index,
          block: text.parent,
          ids: charactersOf(text).map(({ source }) => source),
        };
  });
  const earlier = Y.encodeStateAsUpdate(ydoc);

  const isRepaired = mergeIntoOpenDoc(ydoc, update, origin);

  if (isRestored) {
    yUndoPluginKey.getState(editor.state)?.undoManager.clear();
  }
  const [newAnchor, newHead] = places.map((place) => {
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
  const to = newHead ?? newAnchor;
  if (to !== null && to !== undefined) {
    const { tr } = editor.state;
    tr.setSelection(TextSelection.between(tr.doc.resolve(newAnchor ?? to), tr.doc.resolve(to)));
    editor.view.dispatch(tr.setMeta("addToHistory", false));
  }
  return isRepaired;
};
