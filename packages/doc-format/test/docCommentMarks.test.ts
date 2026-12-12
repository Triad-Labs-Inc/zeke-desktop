// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { absolutePositionToRelativePosition, ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyCommentMarkToYDoc,
  carriesBlockId,
  commentMarkAttrKey,
  createCollaborativeDocExtensions,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";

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

/** The room's copy of `ydoc`: a separate Y.Doc with the same state, as the room rebuilds it. */
const roomCopyOf = (ydoc: Y.Doc) => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
  return copy;
};

/** The anchor the app sends for the editor's text between `from` and `to`. */
const anchorOf = (editor: Editor, from: number, to: number) => {
  const binding = ySyncPluginKey.getState(editor.state)?.binding;
  if (binding === undefined) {
    throw new Error("The editor has no Yjs binding.");
  }
  const fragment = binding.type;
  const at = (pos: number) =>
    Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, fragment, binding.mapping));
  return { start: at(from), end: at(to) };
};

/** Each text run of `editor` with the comment ids it carries. */
const commentRuns = (editor: Editor) => {
  const runs: Array<{ text: string; commentIds: Array<string> }> = [];
  editor.state.doc.descendants((node) => {
    if (node.isText) {
      runs.push({
        text: node.text ?? "",
        commentIds: node.marks
          .filter((mark) => mark.type.name === "comment")
          .map((mark) => String(mark.attrs["commentId"])),
      });
    }
  });
  return runs;
};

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

/** One end of an anchor at `index` of `text`. */
const encode = (text: Y.XmlText, index: number) =>
  Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index));

/** Applies the room's mark update to the editor's doc and counts what the editor wrote back. */
const applyFromRoom = (ydoc: Y.Doc, update: Uint8Array) => {
  const echoes: Array<Uint8Array> = [];
  const listen = (written: Uint8Array, origin: unknown) => {
    if (origin !== "room") {
      echoes.push(written);
    }
  };
  ydoc.on("update", listen);
  Y.applyUpdate(ydoc, update, "room");
  ydoc.off("update", listen);
  return echoes;
};

describe("commentMarkAttrKey", () => {
  it("is the key the editor itself writes for a comment mark", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent("Launch plan");
    editor
      .chain()
      .setTextSelection({ from: 1, to: 7 })
      .setMark("comment", { commentId: "c-9" })
      .run();
    const paragraph = ydoc.getXmlFragment(docYjsFragmentName).get(0);
    const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(text instanceof Y.XmlText)) {
      throw new Error("The editor wrote no paragraph text.");
    }
    expect(text.toDelta()).toEqual([
      { insert: "Launch", attributes: { [commentMarkAttrKey("c-9")]: { commentId: "c-9" } } },
      { insert: " plan" },
    ]);
    expect(commentMarkAttrKey("c-9")).toMatch(/^comment--[a-zA-Z0-9+/=]{8}$/);
  });
});

describe("applyCommentMarkToYDoc", () => {
  it("marks the text in a real editor without the editor writing anything back", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent("Where we are on pricing");
    const room = roomCopyOf(ydoc);

    const update = applyCommentMarkToYDoc(room, anchorOf(editor, 1, 6), "c-1");
    expect(update).not.toBeNull();
    const echoes = applyFromRoom(ydoc, update ?? new Uint8Array());

    expect(echoes).toEqual([]);
    expect(editor.getHTML()).toContain('<span data-comment-id="c-1">Where</span>');
    expect(commentRuns(editor)).toEqual([
      { text: "Where", commentIds: ["c-1"] },
      { text: " we are on pricing", commentIds: [] },
    ]);
  });

  it("keeps overlapping comments apart", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent("abcdefghij");
    const room = roomCopyOf(ydoc);

    const first = applyCommentMarkToYDoc(room, anchorOf(editor, 1, 7), "c-1");
    const second = applyCommentMarkToYDoc(room, anchorOf(editor, 4, 10), "c-2");
    expect(applyFromRoom(ydoc, first ?? new Uint8Array())).toEqual([]);
    expect(applyFromRoom(ydoc, second ?? new Uint8Array())).toEqual([]);

    expect(commentRuns(editor)).toEqual([
      { text: "abc", commentIds: ["c-1"] },
      { text: "def", commentIds: ["c-1", "c-2"] },
      { text: "ghi", commentIds: ["c-2"] },
      { text: "j", commentIds: [] },
    ]);
  });

  it("marks a selection across paragraphs without touching block ids, bold or links", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent(
      '<p>First <strong>bold</strong> line</p><p>See <a href="https://example.com">the site</a> now</p>',
    );
    const idsBefore = blockIdsOf(editor);
    const room = roomCopyOf(ydoc);
    // From inside "bold" in the first paragraph to inside "the site" in the second.
    const firstText = "First bold line";
    const from = 1 + "First b".length;
    const to = 1 + firstText.length + 2 + "See the".length;

    const update = applyCommentMarkToYDoc(room, anchorOf(editor, from, to), "c-1");
    expect(applyFromRoom(ydoc, update ?? new Uint8Array())).toEqual([]);

    expect(blockIdsOf(editor)).toEqual(idsBefore);
    const html = editor.getHTML();
    expect(html).toContain(
      'First <strong>b<span data-comment-id="c-1">old</span></strong><span data-comment-id="c-1"> line</span></p>',
    );
    expect(html).toMatch(
      /<span data-comment-id="c-1">See <\/span><a [^>]*href="https:\/\/example.com"[^>]*><span data-comment-id="c-1">the<\/span> site<\/a> now/,
    );
  });

  it("does not stretch the comment over text typed at its edge", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent("Hello world");
    const room = roomCopyOf(ydoc);
    const update = applyCommentMarkToYDoc(room, anchorOf(editor, 1, 6), "c-1");
    applyFromRoom(ydoc, update ?? new Uint8Array());

    editor.chain().setTextSelection(6).insertContent("!").run();

    expect(commentRuns(editor)).toEqual([
      { text: "Hello", commentIds: ["c-1"] },
      { text: "! world", commentIds: [] },
    ]);
  });

  it("leaves content the schema does not know exactly as it was", () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    const mystery = new Y.XmlElement("mysteryWidget");
    const mysteryText = new Y.XmlText();
    ydoc.transact(() => {
      fragment.insert(0, [paragraph, mystery]);
      paragraph.setAttribute("blockId", "b-1");
      paragraph.insert(0, [text]);
      text.insert(0, "Known text");
      mystery.setAttribute("payload", "keep me");
      mystery.insert(0, [mysteryText]);
      mysteryText.insert(0, "Unknown inside");
    });
    const mysteryBefore = mystery.toJSON();
    const update = applyCommentMarkToYDoc(
      ydoc,
      { start: encode(text, 0), end: encode(text, 5) },
      "c-1",
    );

    expect(update).not.toBeNull();
    expect(mystery.toJSON()).toBe(mysteryBefore);
    expect(fragment.length).toBe(2);
    expect(paragraph.getAttribute("blockId")).toBe("b-1");
    expect(text.toDelta()).toEqual([
      { insert: "Known", attributes: { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } } },
      { insert: " text" },
    ]);
  });

  it("refuses anchors it cannot use, and changes nothing", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent("Some text here");
    const room = roomCopyOf(ydoc);
    const stateBefore = Y.encodeStateVector(room);
    const good = anchorOf(editor, 1, 5);
    const other = room.getText("elsewhere");
    other.insert(0, "outside");
    const stateWithOther = Y.encodeStateVector(room);
    const outside = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(other, 1));

    const refused = [
      { start: new Uint8Array(), end: good.end },
      { start: good.start, end: new Uint8Array() },
      { start: new Uint8Array([255, 1, 2, 3]), end: good.end },
      { start: good.end, end: good.start },
      { start: good.start, end: good.start },
      { start: outside, end: good.end },
      { start: good.start, end: outside },
    ];
    for (const anchor of refused) {
      expect(applyCommentMarkToYDoc(room, anchor, "c-1")).toBeNull();
    }
    expect(Y.encodeStateVector(room)).toEqual(stateWithOther);
    expect(stateWithOther).not.toEqual(stateBefore);
  });

  it("leaves a code block between two paragraphs untouched", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.setContent("<p>Before</p><pre><code>let x = 1</code></pre><p>After</p>");
    const room = roomCopyOf(ydoc);
    // From inside "Before" to inside "After": "Before" is 1..7, the code 9..18, "After" 20..25.
    const update = applyCommentMarkToYDoc(room, anchorOf(editor, 3, 23), "c-1");
    expect(update).not.toBeNull();
    expect(applyFromRoom(ydoc, update ?? new Uint8Array())).toEqual([]);

    expect(editor.getJSON().content?.map((node) => node.type)).toEqual([
      "paragraph",
      "codeBlock",
      "paragraph",
    ]);
    expect(commentRuns(editor)).toEqual([
      { text: "Be", commentIds: [] },
      { text: "fore", commentIds: ["c-1"] },
      { text: "let x = 1", commentIds: [] },
      { text: "Aft", commentIds: ["c-1"] },
      { text: "er", commentIds: [] },
    ]);
    for (const doc of [ydoc, room]) {
      const read = readProseMirrorDocFromYDoc(doc);
      expect(() => read.check()).not.toThrow();
      expect(read.child(1).type.name).toBe("codeBlock");
      expect(read.child(1).textContent).toBe("let x = 1");
    }
  });

  it("leaves inline code inside the selection unmarked", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.setContent("<p>Run <code>pnpm check</code> first</p>");
    const room = roomCopyOf(ydoc);
    // "Run " is 1..5, "pnpm check" 5..15, " first" 15..21.
    const update = applyCommentMarkToYDoc(room, anchorOf(editor, 2, 18), "c-1");
    expect(update).not.toBeNull();
    expect(applyFromRoom(ydoc, update ?? new Uint8Array())).toEqual([]);

    expect(editor.getHTML()).toContain("<code>pnpm check</code>");
    expect(commentRuns(editor)).toEqual([
      { text: "R", commentIds: [] },
      { text: "un ", commentIds: ["c-1"] },
      { text: "pnpm check", commentIds: [] },
      { text: " fi", commentIds: ["c-1"] },
      { text: "rst", commentIds: [] },
    ]);
    for (const doc of [ydoc, room]) {
      const read = readProseMirrorDocFromYDoc(doc);
      expect(() => read.check()).not.toThrow();
    }
  });

  it("refuses a selection wholly inside a code block or inline code, and changes nothing", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.setContent(
      "<pre><code>let x = 1</code></pre><p>Run <code>pnpm check</code></p>",
    );
    const room = roomCopyOf(ydoc);
    const stateBefore = Y.encodeStateVector(room);
    const updates: Array<Uint8Array> = [];
    room.on("update", (update: Uint8Array) => updates.push(update));

    // The code block is 1..10; the paragraph's inline code is 16..26.
    expect(applyCommentMarkToYDoc(room, anchorOf(editor, 2, 8), "c-1")).toBeNull();
    expect(applyCommentMarkToYDoc(room, anchorOf(editor, 17, 24), "c-2")).toBeNull();

    expect(updates).toEqual([]);
    expect(Y.encodeStateVector(room)).toEqual(stateBefore);
  });
});
