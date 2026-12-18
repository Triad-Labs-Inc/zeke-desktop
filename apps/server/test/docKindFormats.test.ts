import { describe, expect, it } from "vitest";
import {
  workbookFormatVersionKey,
  workbookRootNames,
  workbookSearchTextMaxLength,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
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

describe("a workbook's format", () => {
  const workbook = workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "sheet-1",
        name: "Budget",
        index: 0,
        cells: {
          A1: { input: "Revenue", style: { bold: true } },
          B1: { input: "42" },
          C1: { input: "=B1*2" },
        },
      },
    ],
    charts: [],
  });

  it("reads its cell text into one block per sheet", () => {
    expect(docKindFormats.sheets.readBlocks(workbook)).toEqual([
      { blockId: "sheet-1", kind: "table", position: 0, text: "Budget\nRevenue\t42" },
    ]);
  });

  it("reads no blocks from Yjs that is not a workbook, and none from bytes that are not Yjs", () => {
    expect(docKindFormats.sheets.readBlocks(cell())).toEqual([]);
    expect(docKindFormats.sheets.readBlocks(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("checks the stored format an update needs", () => {
    expect(docKindFormats.sheets.inspectUpdate(workbook)).toEqual({
      empty: false,
      requiredFormatVersion: 1,
    });
    const newer = new Y.Doc();
    // A version newer than this code knows would turn the workbook read-only for good.
    newer.getMap(workbookRootNames.meta).set(workbookFormatVersionKey(2), true);
    expect(docKindFormats.sheets.inspectUpdate(Y.encodeStateAsUpdate(newer))).toBeNull();
    expect(docKindFormats.sheets.inspectUpdate(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("bounds the text it reads for search", () => {
    const cells = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [`A${index + 1}`, { input: "x".repeat(60) }]),
    );
    const blocks = docKindFormats.sheets.readBlocks(
      workbookToYjsUpdate({
        schemaVersion: 1,
        sheets: [{ sheetId: "sheet-1", name: "Long", index: 0, cells }],
        charts: [],
      }),
    );
    expect(blocks?.[0]?.text.length).toBe(workbookSearchTextMaxLength);
  });

  it("is copied whole: no anchors to strip, no images or link previews", () => {
    expect(readWholeState(docKindFormats.sheets, workbook)).toEqual({
      stripped: workbook,
      imageIds: [],
      previewUrls: [],
    });
    expect(docKindFormats.sheets.marksComments).toBe(false);
    expect(docKindFormats.sheets.hasPublicPage).toBe(false);
  });
});
