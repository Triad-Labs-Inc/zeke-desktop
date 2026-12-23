import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { CreateDocCommentRequest, DocCommentRequestAnchor } from "../src/DocComments.ts";

/**
 * The anchors a new comment may name on the wire: a prose doc's text range,
 * exactly as before, a place on a deck, or a cell or range of a workbook.
 */

const decodeRequest = Schema.decodeUnknownSync(CreateDocCommentRequest);
const refuses = (input: unknown) =>
  Option.isNone(Schema.decodeUnknownOption(CreateDocCommentRequest)(input));

const range = { start: "AAEC", end: "AAED" };

describe("a new comment's anchor", () => {
  it("reads a prose range as it always has", () => {
    expect(decodeRequest({ body: "Hm", quote: "x", anchor: range })).toEqual({
      body: "Hm",
      quote: "x",
      anchor: range,
    });
    expect(refuses({ body: "Hm", quote: "x", anchor: { start: "not base64!", end: "AAED" } })).toBe(
      true,
    );
  });

  it("reads a slide, an object or a range of a text box on a deck", () => {
    const onSlide = { kind: "slide", slideId: "slide-1" } as const;
    const onObject = { ...onSlide, elementId: "el-title" } as const;
    const onText = { ...onObject, range } as const;
    for (const anchor of [onSlide, onObject, onText]) {
      expect(decodeRequest({ body: "Hm", quote: "", anchor })).toEqual({
        body: "Hm",
        quote: "",
        anchor,
      });
    }
    const decoded = Schema.decodeSync(DocCommentRequestAnchor)(onText);
    expect("kind" in decoded && decoded.kind).toBe("slide");
  });

  it("refuses a deck anchor it cannot keep", () => {
    const refused = [
      // A range needs its object.
      { kind: "slide", slideId: "slide-1", range },
      { kind: "slide", slideId: "" },
      { kind: "slide", slideId: "s".repeat(129) },
      { kind: "slide", slideId: "slide/1" },
      { kind: "slide", slideId: "slide-1", elementId: "x".repeat(10_000) },
      { kind: "slide", slideId: "slide-1", elementId: "el", range: { start: "!", end: "AAED" } },
      { kind: "slide", slideId: 7 },
      // Keys that would reach an object's prototype.
      { kind: "slide", slideId: "constructor" },
      { kind: "slide", slideId: "slide-1", elementId: "__proto__" },
      { kind: "slide", slideId: "prototype", elementId: "el" },
    ];
    for (const anchor of refused) {
      expect(refuses({ body: "Hm", quote: "", anchor })).toBe(true);
    }
    // An anchor of a kind no case knows, and one that is neither.
    expect(refuses({ body: "Hm", quote: "", anchor: { kind: "row", sheetId: "s-1" } })).toBe(true);
    expect(refuses({ body: "Hm", quote: "", anchor: { slideId: "slide-1" } })).toBe(true);
  });

  it("reads an item or a spot on a whiteboard, exactly one", () => {
    const onItem = { kind: "board", itemId: "a1" } as const;
    const atPoint = { kind: "board", point: { x: 12.5, y: -4 } } as const;
    for (const anchor of [onItem, atPoint]) {
      expect(decodeRequest({ body: "Hm", quote: "", anchor }).anchor).toEqual(anchor);
    }
    for (const anchor of [
      { kind: "board" },
      { ...onItem, ...atPoint },
      { kind: "board", itemId: "__proto__" },
      { kind: "board", itemId: "a/b" },
      { kind: "board", point: { x: Number.NaN, y: 0 } },
      { kind: "board", point: { x: 1e9, y: 0 } },
      { kind: "board", point: { x: 1 } },
    ]) {
      expect(refuses({ body: "Hm", quote: "", anchor })).toBe(true);
    }
  });

  it("reads a cell or a range of cells on a workbook", () => {
    const onCell = { kind: "cell", sheetId: "sheet-1", start: "B3" } as const;
    const onRange = { ...onCell, end: "D7" } as const;
    // Either corner first: the room puts the range's top-left first.
    const backwards = { kind: "cell", sheetId: "sheet:2.x", start: "D7", end: "B3" } as const;
    const atTheEdge = { kind: "cell", sheetId: "s", start: "SR50000" } as const;
    for (const anchor of [onCell, onRange, backwards, atTheEdge]) {
      expect(decodeRequest({ body: "Hm", quote: "", anchor })).toEqual({
        body: "Hm",
        quote: "",
        anchor,
      });
    }
    const decoded = Schema.decodeSync(DocCommentRequestAnchor)(onRange);
    expect("kind" in decoded && decoded.kind).toBe("cell");
  });

  it("refuses a workbook anchor it cannot keep", () => {
    const refused = [
      { kind: "cell", sheetId: "sheet-1" },
      { kind: "cell", sheetId: "", start: "A1" },
      { kind: "cell", sheetId: "s".repeat(129), start: "A1" },
      { kind: "cell", sheetId: "sheet/1", start: "A1" },
      { kind: "cell", sheetId: 7, start: "A1" },
      { kind: "cell", sheetId: "constructor", start: "A1" },
      { kind: "cell", sheetId: "__proto__", start: "A1" },
      // Only canonical A1 inside the grid: no lowercase, `$`, spaces or ranges.
      { kind: "cell", sheetId: "sheet-1", start: "b3" },
      { kind: "cell", sheetId: "sheet-1", start: "$B$3" },
      { kind: "cell", sheetId: "sheet-1", start: " B3" },
      { kind: "cell", sheetId: "sheet-1", start: "B3:D7" },
      { kind: "cell", sheetId: "sheet-1", start: "A0" },
      { kind: "cell", sheetId: "sheet-1", start: "A01" },
      { kind: "cell", sheetId: "sheet-1", start: "A50001" },
      { kind: "cell", sheetId: "sheet-1", start: "SS1" },
      { kind: "cell", sheetId: "sheet-1", start: "A1", end: "" },
      { kind: "cell", sheetId: "sheet-1", start: "A1", end: "B".repeat(10_000) },
      { kind: "cell", sheetId: "sheet-1", start: "A1", end: 4 },
    ];
    for (const anchor of refused) {
      expect(refuses({ body: "Hm", quote: "", anchor })).toBe(true);
    }
    // A slide's fields under a cell's kind, and a cell's under a slide's.
    expect(refuses({ body: "Hm", quote: "", anchor: { kind: "cell", slideId: "slide-1" } })).toBe(
      true,
    );
    expect(
      refuses({ body: "Hm", quote: "", anchor: { kind: "slide", sheetId: "s", start: "A1" } }),
    ).toBe(true);
  });

  it("never stands with a block id, whatever its kind", () => {
    expect(
      refuses({
        body: "Hm",
        quote: "",
        anchor: { kind: "slide", slideId: "slide-1" },
        targetBlockId: "block-1",
      }),
    ).toBe(true);
    expect(
      refuses({
        body: "Hm",
        quote: "",
        anchor: { kind: "cell", sheetId: "sheet-1", start: "A1" },
        targetBlockId: "block-1",
      }),
    ).toBe(true);
  });
});
