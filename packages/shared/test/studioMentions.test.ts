import { describe, expect, it } from "vitest";
import {
  replaceStudioMentions,
  studioMarkdownLink,
  studioMentionName,
  studioMentionsIn,
  studioMentionText,
  withPlainStudioMentions,
} from "../src/studioMentions.ts";

const id = "0b9f1c1e-8f1d-4c1b-9a51-3d7f1f0f8c11";
const link = `zeke-desktop://studio/threads/${id}`;

describe("a Studio thread or project named in a message", () => {
  it.each([
    "Website refresh",
    "Fix [WIP] <Button> `onClick`",
    "ask @sam\nabout C:\\temp",
    "](https://example.com)",
    "إعادة تصميم الموقع",
    "日本語のタイトル 🎉",
    "\u202Egnp.exe",
    " ",
    "x".repeat(500),
  ])("is found again whatever its title holds: %j", (title) => {
    const mention = studioMentionText({ kind: "thread", id }, title) ?? "";
    const text = `Use ${mention} and ${mention}.`;
    expect(studioMentionsIn(text)).toEqual([
      expect.objectContaining({ target: { kind: "thread", id }, start: 4 }),
      expect.objectContaining({ target: { kind: "thread", id } }),
    ]);
    expect(replaceStudioMentions(text, () => "it")).toBe("Use it and it.");
    expect(mention).not.toMatch(/[\u202A-\u202E\n]/u);
  });

  it("reads as its name where links mean nothing", () => {
    const project = studioMentionText({ kind: "project", id }, "Spring launch") ?? "";
    expect(withPlainStudioMentions(`Look at ${project}!`)).toBe("Look at @Spring launch!");
    expect(withPlainStudioMentions("Mail me@example.com")).toBe("Mail me@example.com");
  });

  it("is found as an agent writes it too, also with brackets in the title", () => {
    expect(studioMarkdownLink({ kind: "thread", id }, "Fix [WIP] build")).toBe(
      `[Fix (WIP) build](${link})`,
    );
    const text = `See [Fix [WIP] build](${link}), [a](b) and [Plan](${link}).`;
    expect(studioMentionsIn(text).map(({ name, label }) => [name, label])).toEqual([
      ["Fix [WIP] build", "Fix [WIP] build"],
      ["Plan", "Plan"],
    ]);
    expect(withPlainStudioMentions(text)).toBe("See Fix [WIP] build, [a](b) and Plan.");
  });

  it("does not take long over text that only looks like links", () => {
    const text = `${"[a[".repeat(20_000)}](zeke-desktop://`;
    const started = performance.now();
    expect(studioMentionsIn(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("is written by the same name each time", () => {
    for (const title of ["Fix <a> [b]", "x".repeat(500), "a @ b"]) {
      const name = studioMentionName(title);
      expect(studioMentionName(name)).toBe(name);
    }
  });

  it.each([
    `[@Website refresh](${link}?account=1)`,
    `[@Website refresh](https://studio/threads/${id})`,
    "[@Website refresh](zeke-desktop://studio/threads/chat-1)",
    `[@Website refresh](zeke-desktop://studio/files/${id})`,
    `[@Website refresh] (${link})`,
  ])("is nothing else: %s", (text) => {
    expect(studioMentionsIn(text)).toEqual([]);
  });

  it("has a link only for an ID a link can hold", () => {
    expect(studioMentionText({ kind: "thread", id: "chat-1" }, "Plan")).toBeUndefined();
  });
});
