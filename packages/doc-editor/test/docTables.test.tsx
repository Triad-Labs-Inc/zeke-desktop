import { act, fireEvent, screen } from "@testing-library/react";
import {
  blockIdOf,
  carriesBlockId,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import { CellSelection, findTable, TableMap } from "@tiptap/pm/tables";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addTableColumnAfter,
  addTableRowAfter,
  deleteCurrentTable,
  insertTable,
} from "../src/docTables.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

const pasteText = (target: Element, plainText: string, html = "") => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) =>
        type === "text/plain" ? plainText : type === "text/html" ? html : "",
      files: [],
      items: [],
      types: html === "" ? ["text/plain"] : ["text/plain", "text/html"],
    },
  });
  act(() => {
    target.dispatchEvent(event);
  });
};

const pressKey = (target: Element, init: KeyboardEventInit) => {
  act(() => {
    fireEvent.keyDown(target, init);
  });
};

describe("editable tables in DocEditor", () => {
  it("supports editing cells, inline formatting, Tab row creation, Shift-Tab, Mod-Enter and boundary arrow exits", () => {
    const ydoc = new Y.Doc();
    const { body, editor } = renderDocEditor(ydoc, { mode: "edit" });

    act(() => {
      editor().commands.focus("start");
      expect(insertTable(editor(), { rows: 2, cols: 2, withHeaderRow: true })).toBe(true);
    });

    // Type header 1, Tab to header 2, Tab to cell (1,0), Tab to cell (1,1).
    act(() => {
      editor().commands.insertContent("Check");
    });
    pressKey(body(), { key: "Tab" });
    act(() => {
      editor().commands.insertContent("Status");
    });
    pressKey(body(), { key: "Tab" });
    act(() => {
      editor().commands.insertContent("Build");
      editor().commands.setTextSelection({
        from: editor().state.selection.from - 5,
        to: editor().state.selection.from,
      });
      editor().commands.toggleBold();
      editor().commands.setTextSelection(editor().state.selection.to);
    });
    pressKey(body(), { key: "Tab" });
    act(() => {
      editor().commands.insertContent("Green");
    });

    // Tab on the bottom-right cell appends a new row and focuses its first cell.
    pressKey(body(), { key: "Tab" });
    act(() => {
      editor().commands.insertContent("CI");
    });
    expect(body().querySelectorAll("tr")).toHaveLength(3);
    expect(body().querySelectorAll("th")).toHaveLength(2);
    expect(body().querySelector("td strong")?.textContent).toBe("Build");

    // Shift-Tab moves back to "Green".
    pressKey(body(), { key: "Tab", shiftKey: true });
    expect(editor().state.selection.$from.parent.textContent).toBe("Green");

    // Mod-Enter (Ctrl-Enter in jsdom) exits the table into a paragraph after it.
    pressKey(body(), { key: "Enter", ctrlKey: true });
    act(() => {
      editor().commands.insertContent("Below table");
    });
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["table", "paragraph"]);
    expect(docOf(ydoc).content?.[1]).toEqual(paragraph(text("Below table")));

    // ArrowUp from the first header cell of a leading table inserts a paragraph above it.
    act(() => {
      const firstHeaderPos = 3;
      editor().commands.setTextSelection(firstHeaderPos);
    });
    pressKey(body(), { key: "ArrowUp" });
    act(() => {
      editor().commands.insertContent("Above table");
    });
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual([
      "paragraph",
      "table",
      "paragraph",
    ]);
    expect(docOf(ydoc).content?.[0]).toEqual(paragraph(text("Above table")));
  });

  it("inserts a table via /table slash command and suppresses slash menu inside table cells", () => {
    const ydoc = new Y.Doc();
    const { body, editor } = renderDocEditor(ydoc, { mode: "edit" });

    act(() => {
      editor().commands.focus("end");
      editor().commands.insertContent("/tab");
    });
    const option = screen.getByRole("option", { name: /Table/i });
    act(() => {
      fireEvent.click(option);
    });

    expect(body().querySelector("table")).not.toBeNull();
    expect(body().querySelectorAll("tr")).toHaveLength(3);
    expect(body().querySelectorAll("th")).toHaveLength(3);

    // Typing `/heading` inside a table cell does not open the slash menu.
    act(() => {
      editor().commands.insertContent("/heading");
    });
    expect(screen.queryByRole("listbox", { name: "Blocks" })).toBeNull();
  });

  it("shows TableToolbar while editing a table, yields to SelectionToolbar on cell text selection, and hides on mobile or read-only", () => {
    const ydoc = new Y.Doc();
    const { body, editor, rerender } = renderDocEditor(ydoc, { mode: "edit" });
    pasteText(body(), "| A | B |\n|---|---|\n| 1 | 2 |");

    act(() => {
      body().focus();
      editor().commands.focus("start");
    });
    expect(screen.getByRole("toolbar", { name: "Table actions" })).toBeTruthy();

    // Add a row and column via toolbar actions.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "+ Row" }));
      fireEvent.click(screen.getByRole("button", { name: "+ Column" }));
    });
    expect(body().querySelectorAll("tr")).toHaveLength(3);
    expect(body().querySelectorAll("th")).toHaveLength(3);

    // Move to a body row, then delete a body row and column via toolbar buttons.
    pressKey(body(), { key: "Tab" });
    pressKey(body(), { key: "Tab" });
    pressKey(body(), { key: "Tab" });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Delete row" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete column" }));
    });
    expect(body().querySelectorAll("tr")).toHaveLength(2);
    expect(body().querySelectorAll("th")).toHaveLength(2);

    // Selecting real text inside a populated cell hides TableToolbar and shows SelectionToolbar without block switcher.
    act(() => {
      editor().commands.insertContent("Hi");
      const to = editor().state.selection.from;
      editor().commands.setTextSelection({ from: to - 2, to });
    });
    expect(screen.queryByRole("toolbar", { name: "Table actions" })).toBeNull();
    expect(screen.getByRole("toolbar", { name: "Formatting" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Text" })).toBeNull();

    // Turning off showSelectionToolbar (mobile) or leaving edit mode hides TableToolbar.
    act(() => {
      editor().commands.focus("start");
    });
    rerender({ mode: "edit", showSelectionToolbar: false });
    expect(screen.queryByRole("toolbar", { name: "Table actions" })).toBeNull();

    rerender({ mode: "view", showSelectionToolbar: true });
    expect(screen.queryByRole("toolbar", { name: "Table actions" })).toBeNull();
  });

  it("deletes a table when all cells are selected and Backspace is pressed, and supports undo/redo", () => {
    const ydoc = seededDoc([paragraph(text("Keep"))]);
    const { body, editor } = renderDocEditor(ydoc, { mode: "edit" });

    act(() => {
      editor().commands.focus("end");
    });
    pasteText(body(), "| Check | Status |\n|---|---|\n| CI | Pending |");
    expect(body().querySelector("table")).not.toBeNull();

    // Single undo removes the pasted table.
    act(() => {
      editor().commands.undo();
    });
    expect(body().querySelector("table")).toBeNull();

    // Redo restores the table.
    act(() => {
      editor().commands.redo();
    });
    expect(body().querySelector("table")).not.toBeNull();

    // Select every cell in the table with CellSelection and press Backspace.
    act(() => {
      let tablePos = -1;
      editor().state.doc.descendants((node, pos) => {
        if (node.type.name === "table") {
          tablePos = pos;
          return false;
        }
        return true;
      });
      const table = findTable(editor().state.doc.resolve(tablePos + 3));
      expect(table).not.toBeNull();
      const map = TableMap.get(table!.node);
      const firstCellPos = table!.start + map.map[0]!;
      const lastCellPos = table!.start + map.map[map.map.length - 1]!;
      const tr = editor().state.tr.setSelection(
        CellSelection.create(editor().state.doc, firstCellPos, lastCellPos),
      );
      editor().view.dispatch(tr);
    });
    pressKey(body(), { key: "Backspace" });
    expect(body().querySelector("table")).toBeNull();

    // Direct helper commands also work when editing.
    act(() => {
      editor().commands.undo();
      expect(body().querySelector("table")).not.toBeNull();
      let firstCellPos = -1;
      editor().state.doc.descendants((node, pos) => {
        if (firstCellPos === -1 && node.type.name === "tableHeader") {
          firstCellPos = pos + 2;
          return false;
        }
        return true;
      });
      editor().commands.focus(firstCellPos);
      expect(addTableRowAfter(editor())).toBe(true);
      expect(addTableColumnAfter(editor())).toBe(true);
      expect(deleteCurrentTable(editor())).toBe(true);
    });
    expect(body().querySelector("table")).toBeNull();
  });

  it("persists tables across Yjs sync, reload, blockId assignment, and HTML copy/paste round-trip", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    docA.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== docB) Y.applyUpdate(docB, u, docA);
    });
    docB.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== docA) Y.applyUpdate(docA, u, docB);
    });

    const viewA = renderDocEditor(docA, { mode: "edit" });
    const viewB = renderDocEditor(docB, { mode: "edit" });

    act(() => {
      viewA.editor().commands.focus("end");
    });
    pasteText(viewA.body(), "| Check | Status |\n|:---|---:|\n| Full `pnpm check` | ✅ |");

    // Table carries a permanent blockId and syncs identically to peer B.
    const tableIdsA: Array<string | null> = [];
    viewA.editor().state.doc.descendants((node) => {
      if (node.type.name === "table" && carriesBlockId(node)) {
        tableIdsA.push(blockIdOf(node));
        return false;
      }
      return true;
    });
    expect(tableIdsA).toHaveLength(1);
    expect(tableIdsA[0]).not.toBeNull();
    expect(viewA.body().querySelector("table")?.getAttribute("data-block-id")).toBe(tableIdsA[0]);
    expect(viewB.body().querySelector("table")?.getAttribute("data-block-id")).toBe(tableIdsA[0]);
    expect(viewB.body().querySelector("td code")?.textContent).toBe("pnpm check");

    // Reload from persisted Yjs snapshot into a fresh editor preserves everything.
    const persisted = Y.encodeStateAsUpdate(docA);
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, persisted);
    const reloadedDoc = readProseMirrorDocFromYDoc(reloaded);
    expect(extractDocBlocks(reloadedDoc).filter((b) => b.kind === "table")).toEqual([
      {
        blockId: tableIdsA[0],
        kind: "table",
        position: 0,
        text: "Check\tStatus\nFull pnpm check\t✅",
      },
    ]);

    // Copy/paste HTML round-trip into a fresh doc keeps headers, alignments, inline code, and assigns a new blockId.
    const html = viewA.editor().getHTML();
    const copiedDoc = new Y.Doc();
    const copiedView = renderDocEditor(copiedDoc, { mode: "edit" });
    act(() => {
      copiedView.editor().commands.focus("start");
    });
    pasteText(copiedView.body(), "Check\tStatus\nFull pnpm check\t✅", html);
    expect(copiedView.body().querySelectorAll("th")).toHaveLength(2);
    expect(copiedView.body().querySelector("th")?.getAttribute("data-align")).toBe("left");
    expect(copiedView.body().querySelector("td code")?.textContent).toBe("pnpm check");
    expect(copiedView.body().querySelector("table")?.getAttribute("data-block-id")).not.toBeNull();

    reloaded.destroy();
    copiedDoc.destroy();
    docA.destroy();
    docB.destroy();
  });

  it("handles second table insertion, trailing paragraph, ArrowDown exit, Shift-Enter, --- inside cells, partial CellSelection, and TableToolbar focus/Escape/disabled states", () => {
    const ydoc = new Y.Doc();
    const { body, editor } = renderDocEditor(ydoc, { mode: "edit" });

    // Inserting a table at the end of a doc appends a trailing paragraph so touch users are never trapped.
    act(() => {
      body().focus();
      editor().commands.focus("start");
      expect(insertTable(editor(), { rows: 1, cols: 1, withHeaderRow: true })).toBe(true);
    });
    expect(docOf(ydoc).content?.map((n) => n.type)).toEqual(["table", "paragraph"]);

    // On a 1x1 table, Delete row and Delete column are disabled; Escape on toolbar dismisses & refocuses.
    const toolbar = screen.getByRole("toolbar", { name: "Table actions" });
    expect(screen.getByRole("button", { name: "Delete row" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Delete column" }).hasAttribute("disabled")).toBe(
      true,
    );
    act(() => {
      fireEvent.keyDown(toolbar, { key: "Escape" });
    });
    expect(screen.queryByRole("toolbar", { name: "Table actions" })).toBeNull();

    // Typing `---` (input rule) or calling `setHorizontalRule()` inside a cell does NOT split the table.
    act(() => {
      editor().commands.insertContent("--");
      const pos = editor().state.selection.from;
      editor().view.someProp("handleTextInput", (fn) =>
        fn(editor().view, pos, pos, "-", () => editor().state.tr.insertText("-", pos, pos)),
      );
      editor().commands.insertContent("Header");
      editor().chain().focus().setHorizontalRule().run();
    });
    expect(body().querySelector("hr")).toBeNull();
    expect(body().querySelectorAll("table")).toHaveLength(1);

    // Shift-Enter inserts a hardBreak inside the cell.
    pressKey(body(), { key: "Enter", shiftKey: true });
    expect(body().querySelector("th br")).not.toBeNull();

    // Move into the trailing paragraph and insert a second table: caret must land in the SECOND table, not the first.
    act(() => {
      editor().commands.focus("end");
      expect(insertTable(editor(), { rows: 2, cols: 2, withHeaderRow: true })).toBe(true);
      editor().commands.insertContent("Second");
    });
    const tables = [...body().querySelectorAll("table")];
    expect(tables).toHaveLength(2);
    expect(tables[0]?.textContent).not.toContain("Second");
    expect(tables[1]?.textContent).toContain("Second");

    // On a 2x2 table with a full-row CellSelection (both cols), Delete column is disabled while Delete row stays enabled.
    act(() => {
      const table = findTable(editor().state.selection.$from);
      expect(table).not.toBeNull();
      const map = TableMap.get(table!.node);
      const cell0 = table!.start + map.map[0]!;
      const cell1 = table!.start + map.map[1]!;
      editor().view.dispatch(
        editor().state.tr.setSelection(CellSelection.create(editor().state.doc, cell0, cell1)),
      );
    });
    expect(screen.getByRole("button", { name: "Delete column" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Delete row" }).hasAttribute("disabled")).toBe(false);

    // Partial CellSelection + Backspace keeps the table; full CellSelection + Delete removes it.
    pressKey(body(), { key: "Backspace" });
    expect(body().querySelectorAll("table")).toHaveLength(2);

    act(() => {
      const table = findTable(editor().state.selection.$from);
      expect(table).not.toBeNull();
      const map = TableMap.get(table!.node);
      const firstCell = table!.start + map.map[0]!;
      const lastCell = table!.start + map.map[map.map.length - 1]!;
      editor().view.dispatch(
        editor().state.tr.setSelection(
          CellSelection.create(editor().state.doc, firstCell, lastCell),
        ),
      );
    });
    pressKey(body(), { key: "Delete" });
    expect(body().querySelectorAll("table")).toHaveLength(1);

    // Clicking Delete table in TableToolbar deletes the remaining table.
    act(() => {
      editor().commands.focus("start");
    });
    const deleteTableBtn = screen.getByRole("button", { name: "Delete table" });
    act(() => {
      fireEvent.click(deleteTableBtn);
    });
    expect(body().querySelector("table")).toBeNull();

    // Inserting a table at the start and end of a non-empty paragraph places the caret in the new table
    // and appends a trailing paragraph when the table lands at doc end.
    const startParaDoc = seededDoc([paragraph(text("Intro"))]);
    const startParaView = renderDocEditor(startParaDoc, { mode: "edit" });
    act(() => {
      startParaView.editor().commands.setTextSelection(1);
      expect(insertTable(startParaView.editor(), { rows: 2, cols: 2 })).toBe(true);
      startParaView.editor().commands.insertContent("Top");
    });
    expect(docOf(startParaDoc).content?.map((n) => n.type)).toEqual(["table", "paragraph"]);
    expect(startParaView.body().querySelector("th")?.textContent).toBe("Top");
    expect(docOf(startParaDoc).content?.[1]).toEqual(paragraph(text("Intro")));

    const endParaDoc = seededDoc([paragraph(text("Intro"))]);
    const endParaView = renderDocEditor(endParaDoc, { mode: "edit" });
    act(() => {
      endParaView.editor().commands.setTextSelection(6);
      expect(insertTable(endParaView.editor(), { rows: 2, cols: 2 })).toBe(true);
      endParaView.editor().commands.insertContent("Bottom");
    });
    expect(docOf(endParaDoc).content?.map((n) => n.type)).toEqual([
      "paragraph",
      "table",
      "paragraph",
    ]);
    expect(endParaView.body().querySelector("th")?.textContent).toBe("Bottom");

    // ArrowDown from the last row of a seeded doc ending with a table appends a paragraph below it.
    const trailingYdoc = new Y.Doc();
    const rawTable = new Y.XmlElement("table");
    const row1 = new Y.XmlElement("tableRow");
    const th1 = new Y.XmlElement("tableHeader");
    const thP = new Y.XmlElement("paragraph");
    thP.insert(0, [new Y.XmlText("A")]);
    th1.insert(0, [thP]);
    row1.insert(0, [th1]);
    const row2 = new Y.XmlElement("tableRow");
    const td1 = new Y.XmlElement("tableCell");
    const tdP = new Y.XmlElement("paragraph");
    tdP.insert(0, [new Y.XmlText("1")]);
    td1.insert(0, [tdP]);
    row2.insert(0, [td1]);
    rawTable.insert(0, [row1, row2]);
    trailingYdoc.getXmlFragment("default").insert(0, [rawTable]);
    const trailing = renderDocEditor(trailingYdoc, { mode: "edit" });
    expect(docOf(trailingYdoc).content?.map((n) => n.type)).toEqual(["table"]);
    act(() => {
      let lastCellPos = -1;
      trailing.editor().state.doc.descendants((node, pos) => {
        if (node.type.name === "tableCell") lastCellPos = pos + 2;
        return true;
      });
      trailing.editor().commands.focus(lastCellPos);
    });
    pressKey(trailing.body(), { key: "ArrowDown" });
    act(() => {
      trailing.editor().commands.insertContent("After");
    });
    expect(docOf(trailingYdoc).content?.map((n) => n.type)).toEqual(["table", "paragraph"]);
    expect(docOf(trailingYdoc).content?.[1]).toEqual(paragraph(text("After")));

    // Mounting an unfocused doc that begins with a table must NOT open TableToolbar.
    const leadingSnap = Y.encodeStateAsUpdate(trailingYdoc);
    const unfocusedDoc = new Y.Doc();
    Y.applyUpdate(unfocusedDoc, leadingSnap);
    renderDocEditor(unfocusedDoc, { mode: "edit" });
    expect(screen.queryByRole("toolbar", { name: "Table actions" })).toBeNull();

    // CommentButton stays closed on a multi-cell CellSelection in comment mode.
    const commentDoc = new Y.Doc();
    Y.applyUpdate(commentDoc, Y.encodeStateAsUpdate(startParaDoc));
    const commentView = renderDocEditor(commentDoc, {
      mode: "comment",
      onRequestComment: () => undefined,
    });
    act(() => {
      const table = findTable(commentView.editor().state.doc.resolve(3));
      expect(table).not.toBeNull();
      const map = TableMap.get(table!.node);
      commentView
        .editor()
        .view.dispatch(
          commentView
            .editor()
            .state.tr.setSelection(
              CellSelection.create(
                commentView.editor().state.doc,
                table!.start + map.map[0]!,
                table!.start + map.map[map.map.length - 1]!,
              ),
            ),
        );
    });
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();

    // Pasting multiple paragraphs with blockIds into a table cell clears nested paragraph blockIds.
    act(() => {
      trailing.editor().commands.focus("start");
    });
    pasteText(
      trailing.body(),
      "First\nSecond",
      '<p data-block-id="copied-1">First</p><p data-block-id="copied-2">Second</p>',
    );
    const nestedIds: Array<string | null> = [];
    trailing.editor().state.doc.descendants((node) => {
      if (node.type.name === "table") {
        node.descendants((child) => {
          if (child.type.name === "paragraph" && blockIdOf(child) !== null) {
            nestedIds.push(blockIdOf(child));
          }
          return true;
        });
        return false;
      }
      return true;
    });
    expect(nestedIds).toEqual([]);

    // Pasting inline Markdown over a multi-cell CellSelection fills every selected cell cleanly.
    const multiCellDoc = new Y.Doc();
    const multiCellView = renderDocEditor(multiCellDoc, { mode: "edit" });
    pasteText(multiCellView.body(), "| A | B |\n|---|---|\n| 1 | 2 |");
    act(() => {
      const table = findTable(multiCellView.editor().state.doc.resolve(3));
      expect(table).not.toBeNull();
      const map = TableMap.get(table!.node);
      multiCellView
        .editor()
        .view.dispatch(
          multiCellView
            .editor()
            .state.tr.setSelection(
              CellSelection.create(
                multiCellView.editor().state.doc,
                table!.start + map.map[2]!,
                table!.start + map.map[3]!,
              ),
            ),
        );
    });
    pasteText(multiCellView.body(), "**Done**");
    expect(
      [...multiCellView.body().querySelectorAll("td strong")].map((el) => el.textContent),
    ).toEqual(["Done", "Done"]);

    multiCellDoc.destroy();
    commentDoc.destroy();
    startParaDoc.destroy();
    endParaDoc.destroy();
    unfocusedDoc.destroy();
    trailingYdoc.destroy();
    ydoc.destroy();
  });
});
