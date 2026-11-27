import { assert, describe, it } from "@effect/vitest";
import { linkUrlMaxLength, safeLinkUrl } from "../src/messageLinks.ts";

describe("safeLinkUrl", () => {
  it("accepts http, https and mailto URLs and returns them normalised", () => {
    assert.strictEqual(safeLinkUrl("https://zeke.example"), "https://zeke.example/");
    assert.strictEqual(safeLinkUrl("http://zeke.example/a?b=c#d"), "http://zeke.example/a?b=c#d");
    assert.strictEqual(safeLinkUrl("HTTPS://Zeke.Example/Path"), "https://zeke.example/Path");
    assert.strictEqual(safeLinkUrl("mailto:someone@zeke.example"), "mailto:someone@zeke.example");
    assert.strictEqual(
      safeLinkUrl("https://en.wikipedia.org/wiki/Foo_(bar)"),
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    );
  });

  it("accepts a mailto link to one plain address", () => {
    for (const text of [
      "mailto:someone@zeke.example",
      "MAILTO:first.last+tag@mail-1.zeke.example",
      "mailto:o'neil@zeke.example",
    ]) {
      assert.isDefined(safeLinkUrl(text), text);
    }
  });

  it("refuses a mailto link with anything but one plain address", () => {
    for (const text of [
      // Parameters, which mail programs read: `attach` mails a local file.
      "mailto:someone@zeke.example?subject=Hello",
      "mailto:someone@zeke.example?attach=/etc/passwd",
      "mailto:someone@zeke.example?",
      "mailto:someone@zeke.example?body=%26attach%3D/etc/passwd",
      "mailto:someone@zeke.example?subject=a%3Battach=x",
      // A fragment, "&" or ";", which a mail program may split on.
      "mailto:a@zeke.example#?attach=1",
      "mailto:a@zeke.example&attach=/etc/passwd",
      "mailto:a@zeke.example;attach=/etc/passwd",
      // Several addresses.
      "mailto:a@zeke.example,b@zeke.example",
      "mailto:a@b@zeke.example",
      // Anything percent-encoded, such as a line break that starts a header.
      "mailto:%0D%0Abcc:x@zeke.example",
      "mailto:a%3Fattach=x@zeke.example",
      "mailto:caf%C3%A9@zeke.example",
      // No address, no local part, no domain, or a domain with other characters.
      "mailto:",
      "mailto:zeke.example",
      "mailto:@zeke.example",
      "mailto:someone@",
      "mailto:someone@zeke_example",
      "mailto:someone@[127.0.0.1]",
      "mailto:someone@zeke.example/",
      "mailto:someone@zeke.example:25",
      "mailto:someone@zekе.example",
      // Whitespace or a control character.
      "mailto:some one@zeke.example",
      "mailto:someone@zeke.example\u0000",
    ]) {
      assert.isUndefined(safeLinkUrl(text), JSON.stringify(text));
    }
  });

  it("returns a look-alike host in its plain ASCII form", () => {
    // The Cyrillic "а" turns into punycode, so the address shows what it is.
    assert.strictEqual(safeLinkUrl("https://exаmple.com"), "https://xn--exmple-4nf.com/");
  });

  it("refuses every other scheme, in any case", () => {
    for (const text of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://zeke.example/1234",
      "zeke-desktop://auth/callback#token=abc",
      "zeke-desktop-dev://invite#code=abc",
      "ftp://zeke.example",
      "about:blank",
    ]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
  });

  it("refuses text the URL parser would repair into another scheme", () => {
    for (const text of [
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "java\rscript:alert(1)",
      "\u0000javascript:alert(1)",
      "https://zeke.example ",
      " https://zeke.example",
      "https://zeke.example/‮gnp.exe",
      "https://zeke​.example",
      "https://zeke.example/a b",
    ]) {
      assert.isUndefined(safeLinkUrl(text), JSON.stringify(text));
    }
  });

  it("refuses relative and protocol-relative text", () => {
    for (const text of ["", "/path", "path", "//evil.example", "zeke.example", "#top", "?q=1"]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
  });

  it("refuses http and https without two slashes, without a host, or with a backslash", () => {
    for (const text of [
      "http:zeke.example",
      "https:/zeke.example",
      "https:\\\\evil.example",
      "https://evil.example\\@zeke.example",
      "https://",
      "http://",
      "https:///path",
    ]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
  });

  it("refuses a user name or password", () => {
    for (const text of [
      "https://google.com@evil.example",
      "https://user:password@zeke.example",
      "https://:password@zeke.example",
    ]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
  });

  it("caps the length of the text and of the normalised URL", () => {
    const prefix = "https://zeke.example/";
    const longest = prefix + "a".repeat(linkUrlMaxLength - prefix.length);
    assert.strictEqual(safeLinkUrl(longest), longest);
    assert.isUndefined(safeLinkUrl(`${longest}a`));
    // Each "<" is percent-encoded into three characters.
    assert.isUndefined(safeLinkUrl(prefix + "<".repeat(700)));
  });
});
