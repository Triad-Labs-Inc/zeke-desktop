import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { CreateDocCommentRequest, DocCommentRequestAnchor } from "../src/DocComments.ts";

/**
 * The anchors a new comment may name on the wire: a prose doc's text range,
 * exactly as before, or a place on a deck.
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
    expect(refuses({ body: "Hm", quote: "", anchor: { kind: "cell", sheetId: "s-1" } })).toBe(true);
    expect(refuses({ body: "Hm", quote: "", anchor: { slideId: "slide-1" } })).toBe(true);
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
  });
});
