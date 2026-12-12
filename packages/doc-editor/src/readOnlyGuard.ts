import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";

const isRemoteChange = (transaction: Transaction): boolean => {
  const meta: unknown = transaction.getMeta(ySyncPluginKey);
  return (
    typeof meta === "object" &&
    meta !== null &&
    "isChangeOrigin" in meta &&
    meta.isChangeOrigin === true
  );
};

const clearUndoHistory = (state: EditorState): void => {
  const undoManager = yUndoPluginKey.getState(state)?.undoManager;
  if (undoManager === undefined) return;
  if (undoManager.undoStack.length > 0 || undoManager.redoStack.length > 0) undoManager.clear();
};

const readOnlyGuardPluginKey = new PluginKey("zekeDocReadOnlyGuard");

/**
 * Keeps a view or comment editor out of the `Y.Doc`. ProseMirror already
 * skips its DOM keymaps when the view is not editable, but commands run
 * from code (`insertContent`, `undo`) still dispatch. This refuses every
 * change but one Yjs applied, and drops the Yjs undo history on leaving
 * edit mode: Yjs undo writes to the `Y.Doc` directly, around any
 * transaction filter, so earlier edits must not stay undoable.
 */
export const ReadOnlyGuard = Extension.create({
  name: "zekeDocReadOnlyGuard",
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        key: readOnlyGuardPluginKey,
        filterTransaction: (transaction) =>
          !transaction.docChanged || editor.isEditable || isRemoteChange(transaction),
        view: () => ({
          // `setEditable` updates the view, so this runs on every mode change.
          update: (view) => {
            if (!editor.isEditable) clearUndoHistory(view.state);
          },
        }),
      }),
    ];
  },
});
