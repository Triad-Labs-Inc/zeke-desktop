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

/** A paste with no clipboard data: jsdom has no `ClipboardEvent`. */
class PasteEvent extends Event {
  readonly clipboardData = null;
}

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

  it("never takes a media block from pasted or loaded HTML", () => {
    const editor = mountEditor(new Y.Doc());
    const html =
      `<p>Before</p>` +
      `<figure data-doc-image="" data-image-id="${imageId}" data-width="10" data-height="20" data-caption="Hi"><figcaption>Hi</figcaption></figure>` +
      `<div data-doc-link-preview="" data-url="https://news.example.com/story"><a href="https://news.example.com/story">https://news.example.com/story</a></div>` +
      `<p>After</p>`;
    editor.commands.setContent(html);
    expect(editor.view.pasteHTML(html, new PasteEvent("paste"))).toBe(true);
    const types = new Set<string>();
    editor.state.doc.descendants((node) => {
      types.add(node.type.name);
    });
    expect(types.has("docImage")).toBe(false);
    expect(types.has("docLinkPreview")).toBe(false);
    expect(editor.getText()).toContain("Before");
  });

  it("draws a visible fallback without the app's node views", () => {
    const editor = mountEditor(new Y.Doc());
    editor.commands.insertContent([
      { type: "docImage", attrs: { imageId, caption: "  Board  ", alt: "A board" } },
      { type: "docImage", attrs: { imageId, alt: " A board " } },
      { type: "docImage", attrs: { imageId } },
      { type: "docLinkPreview", attrs: { url: "https://news.example.com/story" } },
      { type: "docLinkPreview", attrs: { url: "javascript:alert(1)" } },
      { type: "docLinkPreview", attrs: { url: null } },
    ]);
    const root = editor.view.dom;
    const captions = [...root.querySelectorAll("figure[data-doc-image] figcaption")].map(
      (caption) => caption.textContent,
    );
    expect(captions).toEqual(["Board", "A board", "Image"]);
    const previews = [...root.querySelectorAll("div[data-doc-link-preview]")];
    expect(previews).toHaveLength(3);
    const link = previews[0]?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://news.example.com/story");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.textContent).toBe("https://news.example.com/story");
    for (const unsafe of previews.slice(1)) {
      expect(unsafe.querySelector("a")).toBeNull();
      expect(unsafe.textContent).toBe("Link preview");
    }
    expect(editor.getHTML()).not.toMatch(/href="javascript:/);
  });

  it("syncs media blocks inserted in one editor to another through Yjs", () => {
    const first = new Y.Doc();
    const second = new Y.Doc();
    first.on("update", (update: Uint8Array) => Y.applyUpdate(second, update));
    const writer = mountEditor(first);
    const reader = mountEditor(second);
    writer.commands.insertContent([
      { type: "docImage", attrs: { imageId, width: 800, height: 600, caption: "Board" } },
      { type: "docLinkPreview", attrs: { url: "https://news.example.com/story" } },
    ]);
    const media = (reader.getJSON().content ?? []).filter(
      (node) => node.type === "docImage" || node.type === "docLinkPreview",
    );
    expect(media).toMatchObject([
      { type: "docImage", attrs: { imageId, width: 800, height: 600, caption: "Board" } },
      { type: "docLinkPreview", attrs: { url: "https://news.example.com/story" } },
    ]);
  });
});
