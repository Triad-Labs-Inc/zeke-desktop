// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import {
  buildDocSchema,
  carriesBlockId,
  createCollaborativeDocExtensions,
  docYjsFragmentName,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import { describeSchema } from "./schemaDescriptions.ts";

const editors: Editor[] = [];

const mountEditor = (ydoc: Y.Doc) => {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = new Editor({ element, extensions: createCollaborativeDocExtensions(ydoc) });
  editors.push(editor);
  return editor;
};

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor.destroy();
  }
  document.body.replaceChildren();
});

const blockIdsOf = (editor: Editor) => {
  const ids: unknown[] = [];
  editor.state.doc.descendants((node) => {
    if (carriesBlockId(node)) {
      ids.push(node.attrs["blockId"]);
      return false;
    }
    return true;
  });
  return ids;
};

// Types as a keyboard does, so input rules such as `# ` run.
const typeKeys = (editor: Editor, text: string) => {
  const { view } = editor;
  for (const key of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(key, from, to);
    const handled = view.someProp("handleTextInput", (handle) =>
      handle(view, from, to, key, insert),
    );
    if (handled !== true) {
      view.dispatch(insert());
    }
  }
};

// Ends the current undo step, as a pause in typing does.
const endUndoStep = (editor: Editor) => {
  yUndoPluginKey.getState(editor.state)?.undoManager.stopCapturing();
};

const expectUniqueIds = (ids: unknown[]) => {
  expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
};

// Keeps two Y.Docs in step, as the doc room does between two windows.
const linkDocs = (left: Y.Doc, right: Y.Doc) => {
  left.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== right) {
      Y.applyUpdate(right, update, left);
    }
  });
  right.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== left) {
      Y.applyUpdate(left, update, right);
    }
  });
};

describe("the doc editor", () => {
  it("uses exactly the schema the server reads with", () => {
    const editor = mountEditor(new Y.Doc());
    expect(describeSchema(editor.schema)).toEqual(describeSchema(buildDocSchema()));
  });

  it("gives each block a permanent id, a fresh one after Enter, and keeps the original's", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("Where we are");
    const [firstId] = blockIdsOf(editor);
    expectUniqueIds([firstId]);

    // Split in the middle: the first half keeps the id.
    editor.commands.setTextSelection(6);
    editor.commands.splitBlock();
    expect(blockIdsOf(editor)[0]).toBe(firstId);
    expectUniqueIds(blockIdsOf(editor));

    // Enter at the end: a new empty block with its own id.
    editor.commands.focus("end");
    editor.commands.splitBlock();
    editor.commands.insertContent("Pricing");
    const ids = blockIdsOf(editor);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(firstId);
    expectUniqueIds(ids);
    expect(editor.state.doc.textContent).toBe("Where we arePricing");
  });

  it("gives a pasted copy of a block a new id, even above the original", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("Original");
    const [originalId] = blockIdsOf(editor);
    const html = editor.getHTML();
    expect(html).toContain(`data-block-id="${String(originalId)}"`);

    editor.commands.insertContentAt(0, html);
    const ids = blockIdsOf(editor);
    expect(ids).toHaveLength(2);
    expectUniqueIds(ids);
    expect(ids[1]).toBe(originalId);
  });

  it("syncs ids and text to a second editor without either renaming a block", () => {
    const leftDoc = new Y.Doc();
    const rightDoc = new Y.Doc();
    linkDocs(leftDoc, rightDoc);
    const left = mountEditor(leftDoc);
    const right = mountEditor(rightDoc);

    left.commands.insertContent("<p>Beta activation</p><ul><li><p>Approve</p></li></ul>");
    left.commands.focus("end");
    left.commands.splitListItem("listItem");
    left.commands.insertContent("Two partners");
    const leftIds = blockIdsOf(left);
    expectUniqueIds(leftIds);

    expect(blockIdsOf(right)).toEqual(leftIds);
    expect(right.state.doc.textContent).toBe(left.state.doc.textContent);

    // An edit on the right keeps every id the left gave.
    right.commands.focus("end");
    right.commands.insertContent(" soon");
    expect(blockIdsOf(right)).toEqual(leftIds);
    expect(blockIdsOf(left)).toEqual(leftIds);

    // The server's reader sees the same rows from either copy.
    const before = Y.encodeStateAsUpdate(rightDoc);
    expect(extractDocBlocks(readProseMirrorDocFromYDoc(rightDoc))).toEqual(
      extractDocBlocks(readProseMirrorDocFromYDoc(leftDoc)),
    );
    expect(Y.encodeStateAsUpdate(rightDoc)).toEqual(before);
    expect(
      extractDocBlocks(readProseMirrorDocFromYDoc(leftDoc)).map(({ kind, text }) => [kind, text]),
    ).toEqual([
      ["paragraph", "Beta activation"],
      ["bulletItem", "Approve"],
      ["bulletItem", "Two partners soon"],
    ]);
  });

  it("leaves a block that arrives from Yjs without an id alone until a local edit", () => {
    const leftDoc = new Y.Doc();
    const rightDoc = new Y.Doc();
    linkDocs(leftDoc, rightDoc);
    const left = mountEditor(leftDoc);
    const right = mountEditor(rightDoc);

    const legacy = new Y.XmlElement("paragraph");
    legacy.insert(0, [new Y.XmlText("Written before block ids")]);
    const fragment = leftDoc.getXmlFragment(docYjsFragmentName);
    leftDoc.transact(() => {
      fragment.delete(0, fragment.length);
      fragment.insert(0, [legacy]);
    });
    const afterRemote = Y.encodeStateAsUpdate(leftDoc);

    expect(blockIdsOf(left)).toEqual([null]);
    expect(blockIdsOf(right)).toEqual([null]);
    expect(Y.encodeStateAsUpdate(leftDoc)).toEqual(afterRemote);

    left.commands.focus("end");
    left.commands.insertContent(".");
    const [assigned] = blockIdsOf(left);
    expectUniqueIds([assigned]);
    expect(blockIdsOf(right)).toEqual([assigned]);
  });

  it("keeps a block's id when `# ` turns it into a heading", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("<p>Intro</p><p>Pricing</p>");
    const ids = blockIdsOf(editor);
    expectUniqueIds(ids);

    // Position 8 is the start of "Pricing", the second paragraph.
    editor.commands.setTextSelection(8);
    typeKeys(editor, "# ");
    expect(editor.getJSON().content?.[1]).toMatchObject({
      type: "heading",
      attrs: { level: 1 },
      content: [{ text: "Pricing" }],
    });
    expect(blockIdsOf(editor)).toEqual(ids);
  });

  it("keeps every block's id when several turn into headings at once", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("<p>One</p><p>Two</p><p>Three</p>");
    const ids = blockIdsOf(editor);
    expectUniqueIds(ids);

    editor.commands.selectAll();
    editor.commands.setNode("heading", { level: 2 });
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual([
      "heading",
      "heading",
      "heading",
    ]);
    expect(blockIdsOf(editor)).toEqual(ids);
  });

  it("undoes Enter and `# ` together with the ids they assign", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("Where we are");
    const [firstId] = blockIdsOf(editor);
    expectUniqueIds([firstId]);
    endUndoStep(editor);

    editor.commands.setTextSelection(6);
    editor.commands.splitBlock();
    expect(blockIdsOf(editor)).toHaveLength(2);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON().content).toHaveLength(1);
    expect(editor.state.doc.textContent).toBe("Where we are");
    expect(blockIdsOf(editor)).toEqual([firstId]);
    endUndoStep(editor);

    editor.commands.setTextSelection(1);
    typeKeys(editor, "# ");
    expect(editor.getJSON().content?.[0]).toMatchObject({ type: "heading" });
    expect(blockIdsOf(editor)).toEqual([firstId]);
    // The first undo reverts the conversion and leaves the typed `# `,
    // as undoing an input rule does; the next removes the typing.
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON().content?.[0]).toMatchObject({
      type: "paragraph",
      content: [{ text: "# Where we are" }],
    });
    expect(blockIdsOf(editor)).toEqual([firstId]);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON().content).toEqual([
      {
        type: "paragraph",
        attrs: { blockId: firstId },
        content: [{ type: "text", text: "Where we are" }],
      },
    ]);
  });

  it("keeps ids through typing without walking the doc, and names an inserted block", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("<p>Where we are</p><p>Pricing</p>");
    const ids = blockIdsOf(editor);
    expectUniqueIds(ids);

    const walk = vi.spyOn(editor.state.doc, "descendants");
    editor.commands.insertContentAt(3, "x");
    editor.commands.setTextSelection({ from: 1, to: 4 });
    editor.commands.setMark("bold");
    expect(walk).not.toHaveBeenCalled();
    expect(editor.state.doc.firstChild?.textContent).toBe("Whxere we are");
    expect(blockIdsOf(editor)).toEqual(ids);

    const { state } = editor;
    const paragraph = state.schema.nodes["paragraph"]?.create(null, state.schema.text("New"));
    if (paragraph === undefined) {
      throw new Error("The schema has no paragraph.");
    }
    editor.view.dispatch(state.tr.insert(state.doc.content.size, paragraph));
    const after = blockIdsOf(editor);
    expect(after.slice(0, 2)).toEqual(ids);
    expect(after).toHaveLength(3);
    expectUniqueIds(after);
  });

  it("keeps a typed comment narrow and refuses an unsafe link", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent("Pricing");
    editor.commands.setTextSelection({ from: 1, to: 8 });
    editor.commands.setMark("comment", { commentId: "c-1" });
    editor.commands.focus("end");
    editor.commands.insertContent(" page");
    expect(editor.getHTML()).toContain('<span data-comment-id="c-1">Pricing</span> page');

    editor.commands.setTextSelection({ from: 1, to: 8 });
    expect(editor.commands.setLink({ href: "javascript:alert(1)" })).toBe(false);
    expect(editor.commands.setLink({ href: "https://fernhill.example" })).toBe(true);
    expect(editor.getHTML()).toContain('href="https://fernhill.example"');
  });
});
