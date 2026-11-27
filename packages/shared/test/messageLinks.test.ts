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

  it("accepts a mailto link whose query only starts a message", () => {
    for (const text of [
      "mailto:someone@zeke.example?subject=Hello",
      "mailto:someone@zeke.example?subject=Hi&body=See%20you&cc=a@zeke.example&bcc=b@zeke.example",
      "mailto:someone@zeke.example?SUBJECT=Hello&Body=x",
      "mailto:someone@zeke.example?",
    ]) {
      assert.isDefined(safeLinkUrl(text), text);
    }
  });

  it("refuses a mailto link with any other query parameter, such as an attachment", () => {
    for (const text of [
      "mailto:someone@zeke.example?attach=/etc/passwd",
      "mailto:someone@zeke.example?subject=Hi&attachment=~/.ssh/id_ed25519",
      "mailto:someone@zeke.example?ATTACH=file:///etc/passwd",
      // The name percent-encoded: "%61ttach" is "attach".
      "mailto:someone@zeke.example?%61ttach=/etc/passwd",
      "mailto:someone@zeke.example?to=other@zeke.example",
      "mailto:someone@zeke.example?subject=Hi&x",
    ]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
  });

  it("refuses a mailto link a mail program could split differently from the URL parser", () => {
    for (const text of [
      // A fragment, which a mail program may read as part of the query.
      "mailto:a@zeke.example#?attach=1",
      "mailto:a@zeke.example?subject=x#&attach=y",
      // A second "?".
      "mailto:a@zeke.example?subject=x?attach=y",
      // An encoded "?", "&" or "#" in the address, in either case.
      "mailto:a%3Fattach=x@zeke.example",
      "mailto:a%3fattach=x@zeke.example",
      "mailto:a%26attach=x@zeke.example",
      "mailto:a%23attach=x@zeke.example",
      // A "&" in the address, which a mail program may read as the start
      // of a parameter.
      "mailto:a@zeke.example&attach=/etc/passwd",
      "mailto:a@zeke.example&attach=/etc/passwd?subject=Hi",
      // A ";" in the query, which some mail programs split parameters on.
      "mailto:a@zeke.example?subject=x;attach=y",
      "mailto:a@zeke.example?subject=x&body=y;attach=z",
    ]) {
      assert.isUndefined(safeLinkUrl(text), text);
    }
    // Encoded characters in the query are text in the subject or body.
    assert.isDefined(safeLinkUrl("mailto:a@zeke.example?subject=Why%3F%20Q%26A"));
    assert.isDefined(safeLinkUrl("mailto:a@b.example?subject=Hi&body=There"));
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
      "mailto:",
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
