// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  createCollaborativeDocExtensions,
  docYjsFragmentName,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";

const imageId = "0b9d3c7e-6a43-4f6e-9a55-1f0c6f2f0a01";

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor.destroy();
  }
  document.body.replaceChildren();
});

const mountEditor = (ydoc: Y.Doc) => {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = new Editor({ element, extensions: createCollaborativeDocExtensions(ydoc) });
  editors.push(editor);
  return editor;
};

describe("media blocks in the editor", () => {
  it("get a permanent block id and reach Yjs with ids only", () => {
    const ydoc = new Y.Doc();
    const editor = mountEditor(ydoc);
    editor.commands.insertContent([
      { type: "docImage", attrs: { imageId, width: 800, height: 600, caption: "Board" } },
      { type: "docLinkPreview", attrs: { url: "https://news.example.com/story" } },
    ]);
    const blocks = extractDocBlocks(readProseMirrorDocFromYDoc(ydoc));
    const media = blocks.filter((block) => block.kind === "image" || block.kind === "linkPreview");
    expect(media.map((block) => block.kind)).toEqual(["image", "linkPreview"]);
    expect(media.every((block) => typeof block.blockId === "string")).toBe(true);
    const elements = ydoc
      .getXmlFragment(docYjsFragmentName)
      .toArray()
      .filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);
    const imageElement = elements.find((element) => element.nodeName === "docImage");
    expect(imageElement?.getAttribute("imageId")).toBe(imageId);
    expect(JSON.stringify(imageElement?.getAttributes())).not.toMatch(/https?:|zeke-file:/);
  });

  it("round-trips through the clipboard's HTML", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.setContent(
      `<figure data-doc-image="" data-image-id="${imageId}" data-width="10" data-height="20" data-width-percent="999" data-align="sideways" data-caption="Hi"></figure>` +
        `<div data-doc-link-preview="" data-url="javascript:alert(1)"></div>`,
    );
    const json = editor.getJSON().content ?? [];
    expect(json[0]).toMatchObject({
      type: "docImage",
      attrs: { imageId, width: 10, height: 20, widthPercent: 100, align: "center", caption: "Hi" },
    });
    expect(json[1]).toMatchObject({ type: "docLinkPreview", attrs: { url: null } });
  });
});
