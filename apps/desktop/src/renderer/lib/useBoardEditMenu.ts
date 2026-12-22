import type { BoardEditorHandle } from "@zeke/board-editor";
import { type RefObject, useEffect } from "react";
import type { EditCommand } from "../../editMenuIpc.ts";
import { isEditableTarget } from "./editableTarget.ts";

const none: ReadonlyArray<EditCommand> = [];
/** In the board's own text field: its undo also takes back the board's edits, the rest is the field's. */
const inText: ReadonlyArray<EditCommand> = ["undo", "redo"];
const onCanvas: ReadonlyArray<EditCommand> = ["undo", "redo", "delete", "selectAll"];

/**
 * Has the Edit menu's Undo, Redo, Delete and Select All act on the board in
 * `area` while it has the focus (`editMenuIpc.ts`), and leaves them to the
 * system everywhere else: another field, a dialog, another window.
 */
export function useBoardEditMenu(
  area: RefObject<HTMLElement | null>,
  board: RefObject<BoardEditorHandle | null>,
) {
  useEffect(() => {
    let taken = none;
    const take = (commands: ReadonlyArray<EditCommand>) => {
      if (commands === taken) return;
      taken = commands;
      window.zeke.takeEditCommands(commands);
    };
    const wanted = () => {
      const focused = document.activeElement;
      if (focused === null || area.current?.contains(focused) !== true) return none;
      // A comment being written over the board is no part of it.
      if (focused.closest(".zeke-board-comment") !== null) return none;
      return isEditableTarget(focused) ? inText : onCanvas;
    };
    const follow = () => take(document.hasFocus() ? wanted() : none);
    // The focus is nowhere for a moment while it moves: `focusin` follows at once.
    const left = (event: FocusEvent) => {
      if (event.relatedTarget === null) follow();
    };
    const release = () => take(none);
    const stop = window.zeke.onEditCommand((command) => {
      // The focus may have moved since the menu was told, or left without an
      // event, with a control taken away while it had it.
      if (!wanted().includes(command)) {
        follow();
        return;
      }
      const handle = board.current;
      if (handle === null) return;
      if (command === "undo") handle.undo();
      else if (command === "redo") handle.redo();
      else if (command === "delete") handle.deleteSelected();
      else handle.selectAll();
    });
    follow();
    document.addEventListener("focusin", follow);
    document.addEventListener("focusout", left);
    window.addEventListener("focus", follow);
    window.addEventListener("blur", release);
    return () => {
      document.removeEventListener("focusin", follow);
      document.removeEventListener("focusout", left);
      window.removeEventListener("focus", follow);
      window.removeEventListener("blur", release);
      stop();
      release();
    };
  }, [area, board]);
}
