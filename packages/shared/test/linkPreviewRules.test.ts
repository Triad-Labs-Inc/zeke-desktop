import { assert, describe, it } from "@effect/vitest";
import {
  linkPreviewPicturePath,
  removeLinkPreviewPath,
  showLinkPreviewsPath,
  workspaceLinkPreviewsPath,
} from "../src/index.ts";
import { cutToCodePoints, linkPreviewUrlsOf, previewImageSize } from "../src/linkPreviewRules.ts";

describe("linkPreviewUrlsOf", () => {
  it("takes the first three different links, in the text's order", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "See https://a.example.com/x and zeke.so, then https://a.example.com/x again, [docs](https://docs.zeke.so) and https://four.example.org",
      ),
      ["https://a.example.com/x", "https://zeke.so/", "https://docs.zeke.so/"],
    );
  });

  it("reads links inside formatting, quotes and lists, never in code", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "*bold https://b.example.com*\n> quoted zeke.so\n- item https://c.example.net\n`https://code.example.com`\n```\nhttps://block.example.com\n```",
      ),
      ["https://b.example.com/", "https://zeke.so/", "https://c.example.net/"],
    );
  });

  it("leaves out links the server may not fetch, and mail links", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "http://localhost/ http://127.0.0.1/ https://zeke.so:8080/ <mailto:a@zeke.so> [mail](mailto:a@zeke.so) https://ok.example.com",
      ),
      ["https://ok.example.com/"],
    );
  });

  it("is empty for a text with no link", () => {
    assert.deepStrictEqual(linkPreviewUrlsOf("hello there, notes.md"), []);
  });
});

describe("cutToCodePoints", () => {
  it("never cuts a character in half", () => {
    assert.strictEqual(cutToCodePoints("abc", 2), "ab");
    assert.strictEqual(cutToCodePoints("😀😀😀", 2), "😀😀");
    assert.strictEqual(cutToCodePoints("ab", 5), "ab");
  });
});

describe("previewImageSize", () => {
  it("takes both sides or neither", () => {
    assert.deepStrictEqual(previewImageSize(1200, 630), { width: 1200, height: 630 });
    for (const [width, height] of [
      [1200, undefined],
      [0, 10],
      [10, 65_536],
      [1.5, 10],
      ["10", 10],
      [Number.NaN, 10],
    ]) {
      assert.isUndefined(previewImageSize(width, height), `${String(width)} ${String(height)}`);
    }
  });
});

describe("the paths", () => {
  it("encode each value in its own segment", () => {
    assert.strictEqual(
      removeLinkPreviewPath("w", "c", "m/x", { positions: true }),
      "/api/workspaces/w/channels/c/messages/m%2Fx/link-previews/remove?positions=1",
    );
    assert.strictEqual(
      showLinkPreviewsPath("w", "c", "m"),
      "/api/workspaces/w/channels/c/messages/m/link-previews/show",
    );
    assert.strictEqual(
      linkPreviewPicturePath("w", "c", "m", 2, "icon"),
      "/api/workspaces/w/channels/c/messages/m/link-previews/2/icon",
    );
    assert.strictEqual(workspaceLinkPreviewsPath("w"), "/api/workspaces/w/link-previews");
  });
});
