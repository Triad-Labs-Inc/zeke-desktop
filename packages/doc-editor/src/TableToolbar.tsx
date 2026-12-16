import type { Editor } from "@tiptap/core";
import { CellSelection, findTable, isInTable, selectedRect } from "@tiptap/pm/tables";
import { blockIdOf } from "@zeke/doc-format";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  addTableColumnAfter,
  addTableRowAfter,
  deleteCurrentTable,
  deleteTableColumn,
  deleteTableRow,
} from "./docTables.ts";
import type { KeyRouter } from "./keyRouter.ts";
import { keepSelection, useEditorSnapshot, usePlacement, type Anchor } from "./snapshot.ts";

type TableToolbarSnapshot =
  | { readonly open: false }
  | ({
      readonly open: true;
      readonly tableKey: string;
      readonly canDeleteRow: boolean;
      readonly canDeleteColumn: boolean;
    } & Anchor);

const closed: TableToolbarSnapshot = { open: false };

export type TableToolbarProps = {
  readonly editor: Editor;
  readonly container: RefObject<HTMLDivElement | null>;
  readonly keyRouter: KeyRouter;
};

/**
 * Quiet floating table actions (`+ Row`, `+ Column`, `Delete row`, `Delete column`,
 * `Delete table`) shown above the focused table while editing when no inline text
 * selection toolbar is open. Hidden on mobile where `showSelectionToolbar` is off.
 */
export function TableToolbar({ editor, container, keyRouter }: TableToolbarProps) {
  const dismissedKey = useRef<string | null>(null);
  const blurred = useRef(!editor.isFocused);

  const [snapshot, refresh] = useEditorSnapshot<TableToolbarSnapshot>(editor, () => {
    if (!editor.isEditable || blurred.current) {
      return closed;
    }
    const { selection } = editor.state;
    // Yield to `SelectionToolbar` when inline text is selected inside a cell.
    if (!selection.empty && !(selection instanceof CellSelection)) return closed;
    if (!isInTable(editor.state)) {
      dismissedKey.current = null;
      return closed;
    }
    const table = findTable(selection.$from);
    if (table === null) return closed;
    const tableKey = blockIdOf(table.node) ?? String(table.pos);
    if (dismissedKey.current === tableKey) return closed;
    const host = container.current;
    if (host === null) return closed;
    const domNode = editor.view.nodeDOM(table.pos);
    const element = domNode instanceof HTMLElement ? domNode : null;
    if (element === null) return closed;
    let canDeleteRow = false;
    let canDeleteColumn = false;
    try {
      const rect = selectedRect(editor.state);
      canDeleteRow = rect.map.height > 1 && rect.bottom - rect.top < rect.map.height;
      canDeleteColumn = rect.map.width > 1 && rect.right - rect.left < rect.map.width;
    } catch {
      return closed;
    }
    const hostRect = host.getBoundingClientRect();
    const tableRect = element.getBoundingClientRect();
    return {
      open: true,
      tableKey,
      canDeleteRow,
      canDeleteColumn,
      top: Math.round(tableRect.top - hostRect.top),
      bottom: Math.round(tableRect.bottom - hostRect.top),
      left: Math.round((tableRect.left + tableRect.right) / 2 - hostRect.left),
    };
  });

  const root = usePlacement<HTMLDivElement>(
    container,
    snapshot.open ? snapshot : null,
    "above",
    refresh,
  );

  const onFocusOut = useCallback(
    (next: EventTarget | null) => {
      if (
        next instanceof Node &&
        (editor.view.dom.contains(next) || root.current?.contains(next))
      ) {
        return;
      }
      blurred.current = true;
      refresh();
    },
    [editor, refresh, root],
  );

  useEffect(() => {
    const onBlur = ({ event }: { event: FocusEvent }) => onFocusOut(event.relatedTarget);
    const onFocus = () => {
      blurred.current = false;
      refresh();
    };
    editor.on("blur", onBlur);
    editor.on("focus", onFocus);
    return () => {
      editor.off("blur", onBlur);
      editor.off("focus", onFocus);
    };
  }, [editor, onFocusOut, refresh]);

  const openKey = snapshot.open ? snapshot.tableKey : null;
  useEffect(() => {
    if (openKey === null) return undefined;
    return keyRouter.add((event) => {
      if (event.key !== "Escape") return false;
      dismissedKey.current = openKey;
      refresh();
      return true;
    });
  }, [keyRouter, openKey, refresh]);

  if (!snapshot.open) return null;

  return (
    <div
      ref={root}
      className="zeke-doc-toolbar zeke-doc-table-toolbar"
      role="toolbar"
      aria-label="Table actions"
      onBlur={(event) => onFocusOut(event.relatedTarget)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          dismissedKey.current = snapshot.tableKey;
          refresh();
          editor.commands.focus();
        }
      }}
    >
      <button
        type="button"
        className="zeke-doc-table-toolbar__action"
        onMouseDown={keepSelection}
        onClick={() => {
          addTableRowAfter(editor);
          editor.commands.focus();
        }}
      >
        + Row
      </button>
      <button
        type="button"
        className="zeke-doc-table-toolbar__action"
        onMouseDown={keepSelection}
        onClick={() => {
          addTableColumnAfter(editor);
          editor.commands.focus();
        }}
      >
        + Column
      </button>
      <span className="zeke-doc-toolbar__divider" aria-hidden="true" />
      <button
        type="button"
        className="zeke-doc-table-toolbar__action"
        disabled={!snapshot.canDeleteRow}
        onMouseDown={keepSelection}
        onClick={() => {
          deleteTableRow(editor);
          editor.commands.focus();
        }}
      >
        Delete row
      </button>
      <button
        type="button"
        className="zeke-doc-table-toolbar__action"
        disabled={!snapshot.canDeleteColumn}
        onMouseDown={keepSelection}
        onClick={() => {
          deleteTableColumn(editor);
          editor.commands.focus();
        }}
      >
        Delete column
      </button>
      <span className="zeke-doc-toolbar__divider" aria-hidden="true" />
      <button
        type="button"
        className="zeke-doc-table-toolbar__action zeke-doc-table-toolbar__danger"
        onMouseDown={keepSelection}
        onClick={() => {
          deleteCurrentTable(editor);
          editor.commands.focus();
        }}
      >
        Delete table
      </button>
    </div>
  );
}
