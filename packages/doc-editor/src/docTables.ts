import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  CellSelection,
  deleteColumn,
  deleteRow,
  deleteTable,
  findTable,
  goToNextCell,
  isInTable,
  tableEditing,
  TableMap,
} from "@tiptap/pm/tables";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import { blockIdOf, Table } from "@zeke/doc-format";

/**
 * Editable table view, commands, and keyboard navigation for `@zeke/doc-editor`.
 *
 * Extends `@zeke/doc-format`'s `Table` node with a scrollable wrapper NodeView
 * (keeping the schema identical to the server's), `prosemirror-tables`'s
 * `tableEditing` plugin for cell selection and copy/paste, and keyboard
 * ergonomics (`Tab`/`Shift-Tab`, adding a row at the last cell, `Mod-Enter`
 * and boundary `ArrowUp`/`ArrowDown` exits so a doc starting or ending with a
 * table is never a trap).
 */

export { isInTable };

export const defaultTableRows = 3;
export const defaultTableCols = 3;

/** Builds a rectangular `table` node with an optional header row. */
export const createTableNode = (
  schema: Schema,
  rows = defaultTableRows,
  cols = defaultTableCols,
  withHeaderRow = true,
): ProseMirrorNode | null => {
  const tableType = schema.nodes["table"];
  const rowType = schema.nodes["tableRow"];
  const headerType = schema.nodes["tableHeader"];
  const cellType = schema.nodes["tableCell"];
  const paragraphType = schema.nodes["paragraph"];
  if (
    tableType === undefined ||
    rowType === undefined ||
    headerType === undefined ||
    cellType === undefined ||
    paragraphType === undefined
  ) {
    return null;
  }
  const safeRows = Math.max(1, rows);
  const safeCols = Math.max(1, cols);
  const rowNodes: ProseMirrorNode[] = [];
  for (let r = 0; r < safeRows; r += 1) {
    const type = withHeaderRow && r === 0 ? headerType : cellType;
    const cells: ProseMirrorNode[] = [];
    for (let c = 0; c < safeCols; c += 1) {
      cells.push(type.create(null, paragraphType.create()));
    }
    rowNodes.push(rowType.create(null, cells));
  }
  return tableType.create(null, rowNodes);
};

/** Inserts a fresh editable table at the selection (or `replaceRange`) and places the caret in its first cell. */
export const insertTable = (
  editor: Editor,
  options: {
    readonly rows?: number;
    readonly cols?: number;
    readonly withHeaderRow?: boolean;
    readonly replaceRange?: { readonly from: number; readonly to: number };
  } = {},
): boolean => {
  const { state, view } = editor;
  if (!editor.isEditable || isInTable(state)) return false;
  const table = createTableNode(
    state.schema,
    options.rows ?? defaultTableRows,
    options.cols ?? defaultTableCols,
    options.withHeaderRow ?? true,
  );
  if (table === null) return false;
  const tr =
    options.replaceRange !== undefined
      ? state.tr.replaceRangeWith(options.replaceRange.from, options.replaceRange.to, table)
      : state.tr.replaceSelectionWith(table);
  // Compute the exact inserted range from ProseMirror's step maps so collapsed carets
  // at the start or end of a non-empty paragraph (where `replaceSelectionWith` steps
  // outside the paragraph) still locate the newly inserted table and never an earlier one.
  let searchFrom = tr.doc.content.size;
  let searchTo = 0;
  for (let i = 0; i < tr.mapping.maps.length; i += 1) {
    const map = tr.mapping.maps[i];
    if (map === undefined) continue;
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const mappedStart = rest.map(newStart, -1);
      const mappedEnd = rest.map(newEnd, 1);
      if (mappedStart < searchFrom) searchFrom = mappedStart;
      if (mappedEnd > searchTo) searchTo = mappedEnd;
    });
  }
  searchFrom = Math.max(0, Math.min(searchFrom, tr.doc.content.size));
  searchTo = Math.max(searchFrom, Math.min(searchTo, tr.doc.content.size));
  let insertedTablePos: number | null = null;
  let insertedTableSize = 0;
  let caretPos: number | null = null;
  tr.doc.nodesBetween(searchFrom, searchTo, (node, pos) => {
    if (caretPos !== null) return false;
    if (node.type.name === "table" && pos >= searchFrom) {
      insertedTablePos = pos;
      insertedTableSize = node.nodeSize;
    }
    if (
      insertedTablePos !== null &&
      (node.type.name === "tableHeader" || node.type.name === "tableCell")
    ) {
      caretPos = pos + 2;
      return false;
    }
    return true;
  });
  // Append a trailing paragraph when the table lands at the end of the doc so touch
  // users without Mod-Enter or ArrowDown can always tap below the table.
  const paragraphType = state.schema.nodes["paragraph"];
  if (
    insertedTablePos !== null &&
    paragraphType !== undefined &&
    tr.doc.resolve(insertedTablePos + insertedTableSize).nodeAfter === null
  ) {
    tr.insert(insertedTablePos + insertedTableSize, paragraphType.create());
  }
  if (caretPos !== null) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
  }
  view.dispatch(tr.scrollIntoView());
  editor.commands.focus();
  return true;
};

/** Whether `selection` is a `CellSelection` covering every cell in its table. */
export const isFullTableCellSelection = (state: EditorState): boolean => {
  const { selection } = state;
  if (!(selection instanceof CellSelection)) return false;
  const table = findTable(selection.$anchorCell);
  if (table === null) return false;
  const map = TableMap.get(table.node);
  const selected = new Set<number>();
  selection.forEachCell((_cell, pos) => {
    selected.add(pos - table.start);
  });
  return new Set(map.map).size === selected.size;
};

const runTableCommand = (
  editor: Editor,
  command: (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean,
): boolean => {
  if (!editor.isEditable) return false;
  try {
    return command(editor.state, (tr) => {
      editor.view.dispatch(tr.scrollIntoView());
    });
  } catch {
    return false;
  }
};

export const addTableRowAfter = (editor: Editor): boolean => runTableCommand(editor, addRowAfter);
export const addTableRowBefore = (editor: Editor): boolean => runTableCommand(editor, addRowBefore);
export const deleteTableRow = (editor: Editor): boolean => runTableCommand(editor, deleteRow);
export const addTableColumnAfter = (editor: Editor): boolean =>
  runTableCommand(editor, addColumnAfter);
export const addTableColumnBefore = (editor: Editor): boolean =>
  runTableCommand(editor, addColumnBefore);
export const deleteTableColumn = (editor: Editor): boolean => runTableCommand(editor, deleteColumn);
export const deleteCurrentTable = (editor: Editor): boolean => runTableCommand(editor, deleteTable);

/** Moves the caret to a paragraph immediately after the current table, creating one if needed. */
export const exitTableAfter = (editor: Editor): boolean => {
  const { state, view } = editor;
  if (!editor.isEditable || !isInTable(state)) return false;
  const table = findTable(state.selection.$from);
  if (table === null) return false;
  const afterPos = table.pos + table.node.nodeSize;
  const paragraphType = state.schema.nodes["paragraph"];
  if (paragraphType === undefined) return false;
  const tr = state.tr;
  const nextNode = state.doc.nodeAt(afterPos);
  if (nextNode === null || nextNode.type !== paragraphType) {
    tr.insert(afterPos, paragraphType.create());
  }
  tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos + 1)));
  view.dispatch(tr.scrollIntoView());
  return true;
};

const isAtVerticalTextblockEdge = (editor: Editor, direction: "up" | "down"): boolean => {
  const { $from } = editor.state.selection;
  try {
    return editor.view.endOfTextblock(direction);
  } catch {
    return direction === "up"
      ? $from.parentOffset === 0
      : $from.parentOffset === $from.parent.content.size;
  }
};

/** Inserts an empty paragraph before the current table when it sits at the very start of the doc. */
const insertParagraphBeforeLeadingTable = (editor: Editor): boolean => {
  const { state, view } = editor;
  if (!editor.isEditable || !isInTable(state)) return false;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if (!isAtVerticalTextblockEdge(editor, "up")) return false;
  const table = findTable($from);
  if (table === null || table.pos !== 0) return false;
  // Only trigger from the first row and first paragraph of its cell.
  let rowIndex = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > table.depth; d -= 1) {
    const name = $from.node(d).type.name;
    if (name === "tableCell" || name === "tableHeader") cellDepth = d;
    if (name === "tableRow") rowIndex = $from.index(d - 1);
  }
  if (rowIndex !== 0 || cellDepth === -1 || $from.index(cellDepth) !== 0) return false;
  const paragraphType = state.schema.nodes["paragraph"];
  if (paragraphType === undefined) return false;
  const tr = state.tr.insert(0, paragraphType.create());
  tr.setSelection(TextSelection.near(tr.doc.resolve(1)));
  view.dispatch(tr.scrollIntoView());
  return true;
};

/** Inserts an empty paragraph after the current table when it sits at the very end of the doc. */
const insertParagraphAfterTrailingTable = (editor: Editor): boolean => {
  const { state } = editor;
  if (!editor.isEditable || !isInTable(state)) return false;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if (!isAtVerticalTextblockEdge(editor, "down")) return false;
  const table = findTable($from);
  if (table === null || table.pos + table.node.nodeSize !== state.doc.content.size) {
    return false;
  }
  let rowIndex = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > table.depth; d -= 1) {
    const name = $from.node(d).type.name;
    if (name === "tableCell" || name === "tableHeader") cellDepth = d;
    if (name === "tableRow") rowIndex = $from.index(d - 1);
  }
  if (
    rowIndex !== table.node.childCount - 1 ||
    cellDepth === -1 ||
    $from.index(cellDepth) !== $from.node(cellDepth).childCount - 1
  ) {
    return false;
  }
  return exitTableAfter(editor);
};

/**
 * Scrollable DOM NodeView for `table` keeping `data-block-id` on the `<table>`
 * element so `scrollToBlock` and block queries find it while narrow screens
 * scroll horizontally inside `.zeke-doc-table-wrap`.
 */
const createTableNodeView = (initialNode: ProseMirrorNode) => {
  const wrapper = document.createElement("div");
  wrapper.className = "zeke-doc-table-wrap";
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  table.appendChild(tbody);
  wrapper.appendChild(table);

  const syncAttrs = (node: ProseMirrorNode) => {
    const blockId = blockIdOf(node);
    if (blockId !== null) {
      table.setAttribute("data-block-id", blockId);
    } else {
      table.removeAttribute("data-block-id");
    }
  };
  syncAttrs(initialNode);

  return {
    dom: wrapper,
    contentDOM: tbody,
    update: (updatedNode: ProseMirrorNode) => {
      if (updatedNode.type !== initialNode.type) return false;
      syncAttrs(updatedNode);
      return true;
    },
  };
};

const trailingTableParagraphKey = new PluginKey("zekeDocTrailingTableParagraph");

/**
 * Ensures any local paste (plain Markdown or rich HTML from browsers/other docs)
 * that leaves a `table` as the final block appends a trailing empty paragraph so
 * touch-only mobile users without keyboard shortcuts can always tap below it.
 */
const trailingTableParagraphPlugin = (isEditable: () => boolean): Plugin =>
  new Plugin({
    key: trailingTableParagraphKey,
    appendTransaction(transactions, _oldState, newState) {
      if (!isEditable()) return null;
      if (newState.doc.lastChild?.type.name !== "table") return null;
      const hasLocalPaste = transactions.some(
        (tr) =>
          tr.docChanged &&
          (tr.getMeta("paste") !== undefined || tr.getMeta("uiEvent") === "paste") &&
          tr.getMeta(ySyncPluginKey) === undefined &&
          tr.getMeta(yUndoPluginKey) === undefined,
      );
      if (!hasLocalPaste) return null;
      const paragraphType = newState.schema.nodes["paragraph"];
      if (paragraphType === undefined) return null;
      return newState.tr.insert(newState.doc.content.size, paragraphType.create());
    },
  });

export const DocTableWithView = Table.extend({
  priority: 120,

  addNodeView() {
    return ({ node }) => createTableNodeView(node);
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (!isInTable(this.editor.state)) return false;
        if (runTableCommand(this.editor, goToNextCell(1))) return true;
        if (!this.editor.isEditable) return false;
        if (!runTableCommand(this.editor, addRowAfter)) return false;
        return runTableCommand(this.editor, goToNextCell(1));
      },
      "Shift-Tab": () => {
        if (!isInTable(this.editor.state)) return false;
        return runTableCommand(this.editor, goToNextCell(-1));
      },
      "Mod-Enter": () => exitTableAfter(this.editor),
      ArrowUp: () => insertParagraphBeforeLeadingTable(this.editor),
      ArrowDown: () => insertParagraphAfterTrailingTable(this.editor),
      Backspace: () =>
        isFullTableCellSelection(this.editor.state) ? deleteCurrentTable(this.editor) : false,
      Delete: () =>
        isFullTableCellSelection(this.editor.state) ? deleteCurrentTable(this.editor) : false,
    };
  },

  addProseMirrorPlugins() {
    return [tableEditing(), trailingTableParagraphPlugin(() => this.editor.isEditable)];
  },
});
