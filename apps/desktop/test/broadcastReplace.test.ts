import { describe, expect, it } from "vitest";
import { hereForChannel, hereTextFor } from "../src/renderer/lib/broadcastReplace.ts";

/** The text with the caret at its end. */
const atEnd = (text: string) => ({ text, selectionStart: text.length, selectionEnd: text.length });

describe("hereForChannel", () => {
  it("writes each @channel that counts as @here, the caret moving with the text", () => {
    expect(hereForChannel(atEnd("@channel ship it, @channel"), [])).toEqual(
      atEnd("@here ship it, @here"),
    );
    expect(
      hereForChannel({ text: "@channel ship it", selectionStart: 9, selectionEnd: 13 }, []),
    ).toEqual({ text: "@here ship it", selectionStart: 6, selectionEnd: 10 });
  });

  it("keeps a caret inside the words within the @here written there", () => {
    const text = "hi @channel";
    expect(hereForChannel({ text, selectionStart: 5, selectionEnd: 11 }, [])).toEqual({
      text: "hi @here",
      selectionStart: 5,
      selectionEnd: 8,
    });
  });

  it("leaves @channel in code, after a backslash, or in a word as typed", () => {
    expect(hereForChannel(atEnd("`@channel` and \\@channel"), [])).toBeUndefined();
    expect(hereForChannel(atEnd("```\n@channel\n```"), [])).toBeUndefined();
    expect(hereForChannel(atEnd("ada@channel.example @channels"), [])).toBeUndefined();
    expect(hereForChannel(atEnd("@channel and `@channel`\n```\n@channel\n```"), [])).toEqual(
      atEnd("@here and `@channel`\n```\n@channel\n```"),
    );
  });

  it("leaves a picked name that starts with the words alone", () => {
    const picked = [{ userId: "u-team", name: "channel team" }];
    expect(hereForChannel(atEnd("@channel team, and @channel"), picked)).toEqual(
      atEnd("@channel team, and @here"),
    );
  });

  it("refuses to replace when @here would collide with a picked person's name", () => {
    const picked = [{ userId: "u-here", name: "here team" }];
    expect(hereForChannel(atEnd("@channel team, ask @here team"), picked)).toBeUndefined();
    expect(hereTextFor("@channel team, ask @here team", picked)).toBeUndefined();
    expect(hereForChannel(atEnd("@channel hi, ask @here team"), picked)).toEqual(
      atEnd("@here hi, ask @here team"),
    );
    // Even if a person is named literally "here", the chip must not jump to the replaced position.
    const namedHere = [{ userId: "u-here", name: "here" }];
    expect(hereForChannel(atEnd("@channel hi @here"), namedHere)).toBeUndefined();
  });

  it("has nothing to change without @channel", () => {
    expect(hereForChannel(atEnd("@here lunch"), [])).toBeUndefined();
    expect(hereForChannel(atEnd(""), [])).toBeUndefined();
  });
});
