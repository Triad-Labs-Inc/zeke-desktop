import { describe, expect, it } from "vitest";
import {
  placeOutsideCode,
  studioDraftOfParts,
  studioMessageParts,
} from "../src/renderer/lib/studioQuoteParts.ts";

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
    const windows = code.replaceAll("\n", "\r\n");
    expect(said(windows)).toEqual([windows]);
    expect(said(`${windows}\r\n> Quoted`)).toHaveLength(3);
  });

  it.each([
    [
      "in a code block",
      "Look:\n```ts\none|\ntwo\n```\nafter",
      "Look:\n```ts\none\ntwo\n```|\nafter",
    ],
    ["on the line that opens one", "```t|s\none\n```", "```ts\none\n```|"],
    ["in one that is never closed", "~~~\none|\ntwo", "~~~\none\ntwo|"],
    ["before one", "Look|\n```\none\n```", "Look|\n```\none\n```"],
    ["after one", "```\none\n```\n|after", "```\none\n```\n|after"],
    ["beside code within a line", "```one``` a|b", "```one``` a|b"],
  ])("finds a place for a quote with the caret %s", (_where, written, expected) => {
    const text = written.replace("|", "");
    const place = placeOutsideCode(text, written.indexOf("|"));
    expect(`${text.slice(0, place)}|${text.slice(place)}`).toBe(expected);
  });

  it("closes a code block before the quote under it, which would be code too", () => {
    const draft = studioDraftOfParts([
      { kind: "text", text: "```\none" },
      { kind: "quote", text: "Quoted" },
      { kind: "text", text: "```\nstill typing" },
    ]);
    expect(draft).toBe("```\none\n```\n\n> Quoted\n\n```\nstill typing");
    expect(said(draft)).toEqual(["```\none\n```", "“Quoted”", "```\nstill typing"]);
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
