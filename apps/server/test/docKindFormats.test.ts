import { describe, expect, it } from "vitest";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
import { docKindFormats, readWholeState } from "../src/docs/docKindFormats.ts";

/** A workbook-like state: one cell in a Yjs map. */
const cell = () => {
  const doc = new Y.Doc();
  doc.getMap("cells").set("A1", "Revenue");
  return Y.encodeStateAsUpdate(doc);
};

describe("reading a whole state for a new doc's copy", () => {
  it("answers it without its anchors, with its images and link previews", () => {
    const update = cell();
    expect(readWholeState(docKindFormats.sheets, update)).toEqual({
      stripped: update,
      imageIds: [],
      previewUrls: [],
    });
  });

  it("refuses bytes Yjs cannot apply", () => {
    expect(readWholeState(docKindFormats.sheets, Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("refuses a state that grows past the size limit once its anchors are off", () => {
    const growing = {
      ...docKindFormats.doc,
      stripCommentAnchors: () => new Uint8Array(docMaxEncodedBytes + 1),
    };
    expect(readWholeState(growing, cell())).toBeNull();
    const atLimit = {
      ...docKindFormats.doc,
      stripCommentAnchors: () => new Uint8Array(docMaxEncodedBytes),
    };
    expect(readWholeState(atLimit, cell())?.stripped.byteLength).toBe(docMaxEncodedBytes);
  });
});
