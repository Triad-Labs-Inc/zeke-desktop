import { Editor, type JSONContent } from "@tiptap/core";
import { act, render } from "@testing-library/react";
import { createCollaborativeDocExtensions, readProseMirrorDocFromYDoc } from "@zeke/doc-format";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { createRef } from "react";
import * as Y from "yjs";
import { DocEditor, type DocEditorHandle, type DocEditorProps } from "../src/index.ts";

/** A Y.Doc holding `content`, written by a separate editor as another window would. */
export const seededDoc = (content: JSONContent["content"]): Y.Doc => {
  const source = new Y.Doc();
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: createCollaborativeDocExtensions(source),
  });
  editor.commands.setContent({ type: "doc", content: content ?? [] });
  editor.destroy();
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(source));
  return ydoc;
};

export const paragraph = (...content: JSONContent[]): JSONContent => ({
  type: "paragraph",
  content,
});
export const text = (value: string, marks?: JSONContent["marks"]): JSONContent =>
  marks === undefined ? { type: "text", text: value } : { type: "text", text: value, marks };

/** What `ydoc` itself holds, read without the editor, with block ids left out. */
export const docOf = (ydoc: Y.Doc): JSONContent => toJson(readProseMirrorDocFromYDoc(ydoc));

const attrsOf = (attrs: Readonly<Record<string, unknown>>) => {
  const kept = Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== "blockId"));
  return Object.keys(kept).length === 0 ? {} : { attrs: kept };
};

// `Node.toJSON`, typed, without the random block ids.
const toJson = (node: ProseMirrorNode): JSONContent => {
  const content: JSONContent[] = [];
  node.forEach((child) => {
    content.push(toJson(child));
  });
  return {
    type: node.type.name,
    ...attrsOf(node.attrs),
    ...(node.marks.length === 0
      ? {}
      : { marks: node.marks.map((mark) => ({ type: mark.type.name, ...attrsOf(mark.attrs) })) }),
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(content.length === 0 ? {} : { content }),
  };
};

export const firstBlock = (ydoc: Y.Doc): JSONContent => docOf(ydoc).content?.[0] ?? {};

type Props = Omit<DocEditorProps, "ydoc" | "editorRef">;

export const renderDocEditor = (ydoc: Y.Doc, props: Props) => {
  const handle = createRef<DocEditorHandle>();
  const view = render(<DocEditor ydoc={ydoc} editorRef={handle} {...props} />);
  const editor = () => {
    if (handle.current === null) throw new Error("The editor did not mount.");
    return handle.current.getEditor();
  };
  const body = () => {
    const element = view.container.querySelector(".ProseMirror");
    if (!(element instanceof HTMLElement)) throw new Error("The editor body did not render.");
    return element;
  };
  const rerender = (next: Props) =>
    view.rerender(<DocEditor ydoc={ydoc} editorRef={handle} {...next} />);
  const select = (from: number, to: number) =>
    act(() => {
      editor().chain().focus().setTextSelection({ from, to }).run();
    });
  return { ...view, editor, body, rerender, select, handle };
};
