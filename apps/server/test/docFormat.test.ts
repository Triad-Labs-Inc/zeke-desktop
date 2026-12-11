import {
  buildDocSchema,
  docYjsFragmentName,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

// The Worker reads docs with `@zeke/doc-format`; this proves the package
// resolves and runs from the server workspace, with no DOM.
describe("@zeke/doc-format from the server", () => {
  it("reads a doc's blocks from a Y.Doc without a DOM", () => {
    expect(typeof document).toBe("undefined");
    const schema = buildDocSchema();
    const ydoc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.setAttribute("blockId", "block-1");
    paragraph.insert(0, [new Y.XmlText("Beta activation is 62%.")]);
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);

    const doc = readProseMirrorDocFromYDoc(ydoc, schema);

    expect(doc.type).toBe(schema.topNodeType);
    expect(extractDocBlocks(doc)).toEqual([
      { blockId: "block-1", kind: "paragraph", position: 0, text: "Beta activation is 62%." },
    ]);
  });
});
