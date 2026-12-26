import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildDocSchema, decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "../src/index.ts";
import {
  docToYjsUpdate,
  docWithoutImages,
  insertDocImages,
  plainTextToDoc,
} from "../src/docSeed.ts";
import { docYjsFragmentName } from "../src/docSchema.ts";

const schema = buildDocSchema();
const paragraph = (text: string) => ({
  type: "paragraph",
  ...(text === "" ? {} : { content: [{ type: "text", text }] }),
});
const image = (imageId: string) => ({
  type: "docImage",
  attrs: { imageId, caption: "Bars", widthPercent: 50 },
});
const docOf = (...content: ReadonlyArray<object>) => schema.nodeFromJSON({ type: "doc", content });

/** Each block in order: its text, or its image's id, indented by how deep it lies. */
const outline = (update: Uint8Array) => {
  const rows: Array<string> = [];
  readProseMirrorDocFromYDoc(decodeYDocFromUpdate(update)).descendants((node) => {
    if (node.type.name === "docImage") rows.push(`[${String(node.attrs["imageId"])}]`);
    if (node.isTextblock) rows.push(node.textContent);
  });
  return rows;
};

const lines = (text: string) =>
  plainTextToDoc(text).children.map((node) =>
    node.children.map((each) => (each.isText ? each.text : "\n")).join(""),
  );

const own = (imageId: string) =>
  imageId === "c" ? undefined : { imageId: `own-${imageId}`, width: 300, height: 200 };

describe("plain text as a doc", () => {
  it("keeps lines as they are, parts paragraphs at blank ones, and reads no Markdown", () => {
    expect(lines("\uFEFF# Not a heading\r\n\tindented  twice\n\n \n\n- not a list\n")).toEqual([
      "# Not a heading\n\tindented  twice",
      "- not a list",
    ]);
    expect(lines("  \n\n")).toEqual([""]);
  });
});

describe("a doc's own images", () => {
  const doc = docOf(
    image("a"),
    paragraph("One"),
    { type: "blockquote", content: [paragraph("Quoted"), image("b"), paragraph("Still")] },
    {
      type: "bulletList",
      content: [{ type: "listItem", content: [paragraph("Item"), image("c")] }],
    },
    image("a"),
  );

  it("are out of the doc it starts as, and go back in where they were", () => {
    const start = docToYjsUpdate(docWithoutImages(doc));
    expect(outline(start)).toEqual(["One", "Quoted", "Still", "Item"]);
    const whole = insertDocImages(start, doc, own);
    expect(outline(whole)).toEqual([
      "[own-a]",
      "One",
      "Quoted",
      "[own-b]",
      "Still",
      "Item",
      "[own-a]",
    ]);
    const first = readProseMirrorDocFromYDoc(decodeYDocFromUpdate(whole)).firstChild;
    expect(first?.attrs).toMatchObject({ width: 300, caption: "Bars", widthPercent: 50 });
  });

  it("leave a paragraph in a doc of nothing else", () => {
    const start = docToYjsUpdate(docWithoutImages(docOf(image("a"))));
    expect(outline(start)).toEqual([""]);
    expect(outline(insertDocImages(start, docOf(image("a")), own))).toEqual(["[own-a]", ""]);
  });

  it("keep what someone wrote before they came", () => {
    const start = docToYjsUpdate(docWithoutImages(doc));
    const room = new Y.Doc();
    Y.applyUpdate(room, start);
    const written = room.getXmlFragment(docYjsFragmentName).get(0);
    const text = written instanceof Y.XmlElement ? written.get(0) : undefined;
    if (text instanceof Y.XmlText) text.insert(3, " more");
    Y.applyUpdate(room, insertDocImages(start, doc, own));
    expect(outline(Y.encodeStateAsUpdate(room)).slice(0, 3)).toEqual([
      "[own-a]",
      "One more",
      "Quoted",
    ]);
  });
});
