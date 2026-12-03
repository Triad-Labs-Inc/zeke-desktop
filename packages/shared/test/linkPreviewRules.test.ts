import { assert, describe, it } from "@effect/vitest";
import {
  linkPreviewPicturePath,
  removeLinkPreviewPath,
  showLinkPreviewsPath,
  workspaceLinkPreviewsPath,
} from "../src/index.ts";
import {
  cutToCodePoints,
  linkPreviewUrlOf,
  linkPreviewUrlsOf,
  looksLikeOneTimeLink,
  mayChangeLinkPreviews,
  previewImageSize,
} from "../src/linkPreviewRules.ts";

describe("linkPreviewUrlsOf", () => {
  it("takes the first three different links, in the text's order", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "See https://a.example.com/x and news.dev, then https://a.example.com/x again, [docs](https://docs.news.dev) and https://four.example.org",
      ),
      ["https://a.example.com/x", "https://news.dev/", "https://docs.news.dev/"],
    );
  });

  it("reads links inside formatting, quotes and lists, never in code", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "*bold https://b.example.com*\n> quoted news.dev\n- item https://c.example.net\n`https://code.example.com`\n```\nhttps://block.example.com\n```",
      ),
      ["https://b.example.com/", "https://news.dev/", "https://c.example.net/"],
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

  it("leaves out Zeke's own addresses and one-time links, which do not count toward three", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "zeke.so https://work.zeke.so/invite#code=x https://a.example.com/reset-password?token=1 https://b.example.com/login https://c.example.com/ok https://d.example.com/ok https://e.example.com/ok https://f.example.com/ok",
      ),
      ["https://c.example.com/ok", "https://d.example.com/ok", "https://e.example.com/ok"],
    );
  });

  it("counts http and https of one page, and a host with a trailing dot, as one link", () => {
    assert.deepStrictEqual(
      linkPreviewUrlsOf(
        "http://a.example.com/x https://a.example.com/x https://a.example.com./x https://b.example.com/ http://c.example.com/",
      ),
      ["https://a.example.com/x", "https://b.example.com/", "https://c.example.com/"],
    );
  });

  it("is empty for a text with no link", () => {
    assert.deepStrictEqual(linkPreviewUrlsOf("hello there, notes.md"), []);
  });
});

describe("linkPreviewUrlOf", () => {
  it("reads every link over https, with no trailing dot on its host", () => {
    assert.strictEqual(
      linkPreviewUrlOf("http://A.example.com:80/x?q=1"),
      "https://a.example.com/x?q=1",
    );
    assert.strictEqual(linkPreviewUrlOf("https://a.example.com./"), "https://a.example.com/");
    assert.isUndefined(linkPreviewUrlOf("http://localhost/"));
    assert.isUndefined(linkPreviewUrlOf("https://work.zeke.so/"));
    assert.isUndefined(linkPreviewUrlOf("https://a.example.com/verify?x=1"));
  });
});

describe("looksLikeOneTimeLink", () => {
  it("is true for a path word of a one-time link, whole or among joined words", () => {
    for (const url of [
      "https://a.example.com/reset",
      "https://a.example.com/account/reset-password",
      "https://a.example.com/password/new",
      "https://a.example.com/verify_email/abc",
      "https://a.example.com/Confirm",
      "https://a.example.com/magicLink",
      "https://a.example.com/login.php",
      "https://a.example.com/signin",
      "https://a.example.com/sign-in",
      "https://a.example.com/user/signIn",
      "https://a.example.com/api/auth/callback",
      "https://a.example.com/email/unsubscribe/123",
      "https://a.example.com/invite/abcdef",
      "https://a.example.com/activate-account",
      "https://a.example.com/%72eset",
      "https://a.example.com/token/abc",
      "https://a.example.com/auth/otp",
      "https://a.example.com/sso/start",
      "https://a.example.com/unsub/42",
      "https://a.example.com/accept/abc",
      "https://a.example.com/team/invitation/abc",
      "https://a.example.com/invitations/abc",
      "https://a.example.com/onetime/abc",
      "https://a.example.com/one-time-link",
    ]) {
      assert.isTrue(looksLikeOneTimeLink(url), url);
    }
  });

  it("is true for a query or fragment key that carries a secret", () => {
    for (const url of [
      "https://a.example.com/x?token=abc",
      "https://a.example.com/x?access_token=abc",
      "https://a.example.com/x?auth-token=abc",
      "https://a.example.com/x?apiKey=abc",
      "https://a.example.com/x?code=123",
      "https://a.example.com/x?OTP=123",
      "https://a.example.com/x?key=1",
      "https://a.example.com/x.png?X-Amz-Signature=ab&X-Amz-Date=1",
      "https://a.example.com/x?sv=1&sig=ab",
      "https://a.example.com/x?hash=ab",
      "https://a.example.com/x#access_token=abc&state=1",
      "https://a.example.com/x?client_secret=abc",
      "https://a.example.com/x?ticket=ST-1",
      "https://a.example.com/x?jwt=ey",
      "https://a.example.com/x?apikey=abc",
      "https://a.example.com/x?nonce=1",
      "https://a.example.com/x?passcode=1",
      "https://a.example.com/x?pwd=1",
    ]) {
      assert.isTrue(looksLikeOneTimeLink(url), url);
    }
  });

  it("is false for ordinary links, and for the words inside longer words", () => {
    for (const url of [
      "https://a.example.com/",
      "https://a.example.com/blog/2026/12/hello",
      "https://a.example.com/author/ada",
      "https://a.example.com/oauthors",
      "https://a.example.com/x?zipcode=1&keyboard=us&page=2",
      "https://a.example.com/x#section-2",
      "https://a.example.com/resets-and-more",
      "https://a.example.com/acceptance-criteria",
      "https://a.example.com/tokenomics",
      "https://a.example.com/x?secretary=1&tickets=2&nonces=3",
      "not a url",
    ]) {
      assert.isFalse(looksLikeOneTimeLink(url), url);
    }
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

describe("mayChangeLinkPreviews", () => {
  const own = { isOwn: true, deleted: false, event: null };
  it("is the author's own written message from Zeke only", () => {
    assert.isTrue(mayChangeLinkPreviews(own));
    assert.isFalse(mayChangeLinkPreviews({ ...own, isOwn: false }));
    assert.isFalse(mayChangeLinkPreviews({ ...own, fromSlack: true }));
    assert.isFalse(mayChangeLinkPreviews({ ...own, deleted: true }));
    assert.isFalse(mayChangeLinkPreviews({ ...own, event: { people: [] } }));
  });
});
