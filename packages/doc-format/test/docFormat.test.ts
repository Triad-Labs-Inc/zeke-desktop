import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  buildDocSchema,
  decodeYDocFromUpdate,
  docFormatVersion,
  docYjsFragmentName,
  extractDocBlocks,
  inspectYjsUpdateFormat,
  isSafeDocLinkUrl,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import {
  docMediaFormatVersion,
  docStartFormatVersion,
  docTableFormatVersion,
} from "@zeke/shared/docRules";

const schema = buildDocSchema();

const text = (value: string, marks?: unknown[]) =>
  marks ? { type: "text", text: value, marks } : { type: "text", text: value };

const block = (
  type: string,
  blockId: string,
  content: unknown[] = [],
  attrs: Record<string, unknown> = {},
) => ({
  type,
  attrs: { ...attrs, blockId },
  content,
});

const sampleJson = {
  type: "doc",
  content: [
    block("heading", "b-h1", [text("January board update")], { level: 1 }),
    block("heading", "b-h2", [text("Where we are")], { level: 2 }),
    block("heading", "b-h3", [text("Detail")], { level: 3 }),
    block("paragraph", "b-p1", [
      text("Beta activation is "),
      text("62%", [{ type: "bold" }]),
      text(", "),
      text("up", [{ type: "italic" }]),
      text(" from "),
      text("54%", [{ type: "strike" }]),
      text(" in "),
      text("December", [{ type: "code" }]),
      text(". See "),
      text("the notes", [{ type: "link", attrs: { href: "https://fernhill.example" } }]),
      text(" and "),
      text("this part", [
        { type: "comment", attrs: { commentId: "c-1" } },
        { type: "comment", attrs: { commentId: "c-2" } },
        { type: "bold" },
      ]),
      text("."),
    ]),
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [block("paragraph", "b-bullet", [text("Approve the hosted computer")])],
        },
      ],
    },
    {
      type: "orderedList",
      content: [
        {
          type: "listItem",
          content: [block("paragraph", "b-ordered", [text("Two design partners")])],
        },
      ],
    },
    {
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: true },
          content: [block("paragraph", "b-task", [text("Pick a launch date")])],
        },
      ],
    },
    { type: "blockquote", content: [block("paragraph", "b-quote", [text("Ship it.")])] },
    block("codeBlock", "b-code", [text("pnpm check")], { language: "sh" }),
    { type: "horizontalRule", attrs: { blockId: "b-rule" } },
    block("paragraph", "b-break", [text("one"), { type: "hardBreak" }, text("two")]),
  ],
};

const sampleYDoc = () => {
  const ydoc = new Y.Doc();
  prosemirrorToYXmlFragment(
    schema.nodeFromJSON(sampleJson),
    ydoc.getXmlFragment(docYjsFragmentName),
  );
  return ydoc;
};

describe("doc format", () => {
  it("builds the schema with no DOM", () => {
    expect(typeof document).toBe("undefined");
    expect(Object.keys(schema.nodes).toSorted()).toEqual(
      [
        "blockquote",
        "bulletList",
        "codeBlock",
        "doc",
        "docImage",
        "docLinkPreview",
        "hardBreak",
        "heading",
        "horizontalRule",
        "listItem",
        "orderedList",
        "paragraph",
        "table",
        "tableCell",
        "tableHeader",
        "tableRow",
        "taskItem",
        "taskList",
        "text",
      ].toSorted(),
    );
    expect(Object.keys(schema.marks).toSorted()).toEqual([
      "bold",
      "code",
      "comment",
      "italic",
      "link",
      "strike",
    ]);
    expect(docFormatVersion).toBe(3);
  });

  it("keeps comment marks narrow and overlapping", () => {
    const comment = schema.marks["comment"];
    expect(comment?.spec.inclusive).toBe(false);
    expect(comment?.spec.excludes).toBe("");
    expect(comment !== undefined && comment.excludes(comment)).toBe(false);
    expect(Object.keys(comment?.spec.attrs ?? {})).toEqual(["commentId"]);
  });

  it("keeps comment ids and every word through a Yjs update", () => {
    const source = sampleYDoc();
    const decoded = decodeYDocFromUpdate(Y.encodeStateAsUpdate(source));
    const read = readProseMirrorDocFromYDoc(decoded);

    expect(read.toJSON()).toEqual(schema.nodeFromJSON(sampleJson).toJSON());
    const commentIds: unknown[] = [];
    read.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === "comment") {
          commentIds.push(mark.attrs["commentId"]);
        }
      }
    });
    expect(commentIds).toEqual(expect.arrayContaining(["c-1", "c-2"]));
    expect(commentIds).toHaveLength(2);
    decoded.destroy();
    source.destroy();
  });

  it("extracts every block as plain text without writing to the Y.Doc", () => {
    const ydoc = decodeYDocFromUpdate(Y.encodeStateAsUpdate(sampleYDoc()));
    const before = Y.encodeStateAsUpdate(ydoc);

    const blocks = extractDocBlocks(readProseMirrorDocFromYDoc(ydoc));

    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(blocks).toEqual([
      { blockId: "b-h1", kind: "heading1", position: 0, text: "January board update" },
      { blockId: "b-h2", kind: "heading2", position: 1, text: "Where we are" },
      { blockId: "b-h3", kind: "heading3", position: 2, text: "Detail" },
      {
        blockId: "b-p1",
        kind: "paragraph",
        position: 3,
        text: "Beta activation is 62%, up from 54% in December. See the notes and this part.",
      },
      { blockId: "b-bullet", kind: "bulletItem", position: 4, text: "Approve the hosted computer" },
      { blockId: "b-ordered", kind: "orderedItem", position: 5, text: "Two design partners" },
      { blockId: "b-task", kind: "taskItem", position: 6, text: "Pick a launch date" },
      { blockId: "b-quote", kind: "blockquote", position: 7, text: "Ship it." },
      { blockId: "b-code", kind: "codeBlock", position: 8, text: "pnpm check" },
      { blockId: "b-rule", kind: "horizontalRule", position: 9, text: "" },
      { blockId: "b-break", kind: "paragraph", position: 10, text: "one\ntwo" },
    ]);
    ydoc.destroy();
  });

  it("reports a missing or repeated block id as null, and never writes one", () => {
    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(
      schema.nodeFromJSON({
        type: "doc",
        content: [
          block("paragraph", "same", [text("first")]),
          block("paragraph", "same", [text("copy")]),
          { type: "paragraph", content: [text("legacy")] },
        ],
      }),
      ydoc.getXmlFragment(docYjsFragmentName),
    );
    const before = Y.encodeStateAsUpdate(ydoc);

    expect(
      extractDocBlocks(readProseMirrorDocFromYDoc(ydoc)).map(({ blockId, text: blockText }) => [
        blockId,
        blockText,
      ]),
    ).toEqual([
      ["same", "first"],
      [null, "copy"],
      [null, "legacy"],
    ]);
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });

  it("throws on content the schema does not know, leaving the Y.Doc as it was", () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    const unknown = new Y.XmlElement("callout");
    unknown.insert(0, [new Y.XmlText("from a newer format")]);
    fragment.insert(0, [unknown]);
    const before = Y.encodeStateAsUpdate(ydoc);

    expect(() => readProseMirrorDocFromYDoc(ydoc)).toThrow(/callout/);
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(fragment.toJSON()).toContain("from a newer format");
  });

  it("reads an empty doc", () => {
    const ydoc = new Y.Doc();
    expect(readProseMirrorDocFromYDoc(ydoc).childCount).toBe(1);
  });

  it("allows only web and email links", () => {
    expect(isSafeDocLinkUrl("https://fernhill.example")).toBe(true);
    expect(isSafeDocLinkUrl("http://fernhill.example/a?b=1")).toBe(true);
    expect(isSafeDocLinkUrl("mailto:team@fernhill.example")).toBe(true);
    expect(isSafeDocLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeDocLinkUrl(" JavaScript:alert(1)")).toBe(false);
    expect(isSafeDocLinkUrl("data:text/html,hi")).toBe(false);
    expect(isSafeDocLinkUrl("tel:123")).toBe(false);
    expect(isSafeDocLinkUrl("fernhill.example")).toBe(false);
    expect(isSafeDocLinkUrl("")).toBe(false);
  });

  it("drops an unsafe link address when rendering", () => {
    const link = schema.marks["link"];
    const spec = link?.spec.toDOM?.(link.create({ href: "javascript:alert(1)" }), true);
    expect(JSON.stringify(spec)).not.toContain("javascript:");
  });

  it("round-trips tables through Yjs, extracts one table block, and enforces span/align bounds", () => {
    const tableJson = {
      type: "doc",
      content: [
        {
          type: "table",
          attrs: { blockId: "b-table" },
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { align: "left" },
                  content: [{ type: "paragraph", content: [text("Check")] }],
                },
                {
                  type: "tableHeader",
                  attrs: { align: "right" },
                  content: [{ type: "paragraph", content: [text("Status")] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { align: "left" },
                  content: [
                    {
                      type: "paragraph",
                      content: [text("Full "), text("pnpm check", [{ type: "code" }])],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  attrs: { align: "right" },
                  content: [{ type: "paragraph", content: [text("✅")] }],
                },
              ],
            },
          ],
        },
      ],
    };

    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(
      schema.nodeFromJSON(tableJson),
      ydoc.getXmlFragment(docYjsFragmentName),
    );
    const update = Y.encodeStateAsUpdate(ydoc);
    expect(inspectYjsUpdateFormat(update)).toEqual({
      empty: false,
      requiredFormatVersion: docTableFormatVersion,
    });

    const decoded = decodeYDocFromUpdate(update);
    const read = readProseMirrorDocFromYDoc(decoded);
    expect(read.toJSON()).toEqual(schema.nodeFromJSON(tableJson).toJSON());
    expect(extractDocBlocks(read)).toEqual([
      {
        blockId: "b-table",
        kind: "table",
        position: 0,
        text: "Check\tStatus\nFull pnpm check\t✅",
      },
    ]);

    // Format inspection distinguishes plain text (v1), media (v2), tables (v3), and invalid bytes.
    const plain = new Y.Doc();
    plain.getXmlFragment(docYjsFragmentName).insert(0, [new Y.XmlElement("paragraph")]);
    expect(inspectYjsUpdateFormat(Y.encodeStateAsUpdate(plain))).toEqual({
      empty: false,
      requiredFormatVersion: docStartFormatVersion,
    });
    const media = new Y.Doc();
    media.getXmlFragment(docYjsFragmentName).insert(0, [new Y.XmlElement("docImage")]);
    expect(inspectYjsUpdateFormat(Y.encodeStateAsUpdate(media))).toEqual({
      empty: false,
      requiredFormatVersion: docMediaFormatVersion,
    });
    expect(inspectYjsUpdateFormat(new Uint8Array([0xff, 0xff]))).toBeNull();

    // Hostile span or alignment values are refused by schema validation.
    expect(() =>
      schema
        .nodeFromJSON({
          type: "tableCell",
          attrs: { colspan: 999 },
          content: [{ type: "paragraph" }],
        })
        .check(),
    ).toThrow(/Table span/);
    expect(() =>
      schema
        .nodeFromJSON({
          type: "tableCell",
          attrs: { align: "justify; background:url(x)" },
          content: [{ type: "paragraph" }],
        })
        .check(),
    ).toThrow(/Table cell alignment/);

    plain.destroy();
    media.destroy();
    decoded.destroy();
    ydoc.destroy();
  });
});
