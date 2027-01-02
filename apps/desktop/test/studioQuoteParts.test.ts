import { describe, expect, it } from "vitest";
import { studioDraftOfParts, studioMessageParts } from "../src/renderer/lib/studioQuoteParts.ts";

const said = (draft: string) =>
  studioMessageParts(draft).map(({ kind, text }) => (kind === "quote" ? `“${text}”` : text));

describe("a Studio message with quotes", () => {
  it("is one text without any", () => {
    expect(said("")).toEqual([""]);
    expect(said("Hello\n\nthere\n")).toEqual(["Hello\n\nthere\n"]);
    expect(said("a > b")).toEqual(["a > b"]);
  });

  it("has a text before, between and after its quotes", () => {
    expect(said("> One\n\nWhy?\n\n> Two\n> lines\n\nAnd this?")).toEqual([
      "",
      "“One”",
      "Why?",
      "“Two\nlines”",
      "And this?",
    ]);
    expect(said("> One\n\n> Two")).toEqual(["", "“One”", "", "“Two”", ""]);
  });

  it("leaves a `>` in code alone", () => {
    const code = "```\n> not a quote\n```";
    expect(said(code)).toEqual([code]);
  });

  it.each([
    "",
    "Only words",
    "Before\n\n> One\n\nAfter",
    "> One\n\n> Two",
    "> One\n>\n> still one\n\nThen\n\nmore",
    "\n> One",
  ])("says the same again once it is written: %j", (draft) => {
    const parts = studioMessageParts(draft);
    expect(studioMessageParts(studioDraftOfParts(parts))).toEqual(
      draft === "\n> One" ? studioMessageParts("> One") : parts,
    );
  });
});
