import { describe, expect, it } from "vitest";
import {
  clippedPreviewText,
  conversationPreviewLength,
  conversationPreviewOf,
  deletedPreviewText,
  filesPreviewText,
} from "../src/conversationPreviews.ts";

const names: Readonly<Record<string, string>> = { ada: "Ada Lovelace" };
const nameOf = (userId: string) => names[userId];

const previewOf = (text: string, options: { deleted?: boolean; fileCount?: number } = {}) =>
  conversationPreviewOf({
    text,
    deleted: options.deleted ?? false,
    fileCount: options.fileCount ?? 0,
    nameOf,
  });

describe("conversationPreviewOf", () => {
  it("keeps plain words as they are", () => {
    expect(previewOf("See you at noon")).toEqual({ kind: "message", text: "See you at noon" });
  });

  it("leaves Markdown markers out", () => {
    expect(previewOf("*Ship* it _today_, see [the doc](https://zeke.so) and `npm i`").text).toBe(
      "Ship it today, see the doc and npm i",
    );
    expect(previewOf("> quoted\n- one\n- two").text).toBe("quoted • one • two");
  });

  it("writes mentions as people read them", () => {
    expect(previewOf("Hi <@ada>, ping <!here> and <@nobody>").text).toBe(
      "Hi @Ada Lovelace, ping @here and @unknown",
    );
  });

  it("never shows a deleted message's words", () => {
    expect(previewOf("secret", { deleted: true })).toEqual({
      kind: "deleted",
      text: deletedPreviewText,
    });
  });

  it("names files when a message has no words", () => {
    expect(previewOf("", { fileCount: 1 })).toEqual({ kind: "file", text: "Shared a file" });
    expect(previewOf("  \n ", { fileCount: 3 })).toEqual({ kind: "file", text: "Shared 3 files" });
    expect(previewOf("Caption", { fileCount: 2 })).toEqual({ kind: "message", text: "Caption" });
    expect(filesPreviewText(1)).toBe("Shared a file");
  });

  it("collapses whitespace and cuts long text by code points", () => {
    expect(previewOf("one\n\n  two\tthree").text).toBe("one two three");
    const long = "😀".repeat(conversationPreviewLength + 5);
    const clipped = clippedPreviewText(long);
    expect(Array.from(clipped)).toHaveLength(conversationPreviewLength + 1);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clippedPreviewText("short")).toBe("short");
  });
});
