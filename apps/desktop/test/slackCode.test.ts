import { desktopLinkScheme, desktopSlackLink } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { readAppLink } from "../src/main/readAppLink.ts";
import { readPastedSlackCode, readSlackLink } from "../src/main/slack/slackCode.ts";
import { scheme } from "./accountsFakes.ts";

// The server's shape: 43 base64url characters. Invented.
const code = "QmFzZTY0dXJsLWZpbmlzaC1jb2RlLW9mLTQzLWNoYXI";

describe("readSlackLink", () => {
  it("reads the code from the link the server's Slack page opens", () => {
    expect(readSlackLink(desktopSlackLink(scheme, code), scheme)).toBe(code);
    expect(readSlackLink(`${scheme}://slack#code=${code}`, scheme)).toBe(code);
    expect(readSlackLink(`${scheme}://slack/#code=${code}`, scheme)).toBe(code);
  });

  it.each([
    ["another scheme", desktopSlackLink(desktopLinkScheme.installed, code)],
    ["another host", `${scheme}://invite#code=${code}`],
    ["a host that starts like it", `${scheme}://slacks#code=${code}`],
    ["a path", `${scheme}://slack/more#code=${code}`],
    ["the path as a host", `${scheme}:///slack#code=${code}`],
    ["a query", `${scheme}://slack?server=https://evil#code=${code}`],
    ["a user", `${scheme}://someone@slack#code=${code}`],
    ["a port", `${scheme}://slack:8080#code=${code}`],
    ["no fragment", `${scheme}://slack`],
    ["another parameter", `${scheme}://slack#token=${code}`],
    ["a second parameter", `${scheme}://slack#code=${code}&server=https://evil`],
    ["an empty code", `${scheme}://slack#code=`],
    ["a code with other characters", `${scheme}://slack#code=${code.slice(0, 40)}%20ab`],
    ["a short code", `${scheme}://slack#code=abc`],
    ["an overlong code", `${scheme}://slack#code=${"a".repeat(257)}`],
    ["an overlong link", `${scheme}://slack#code=${"a".repeat(2000)}`],
  ])("ignores %s", (_name, link) => {
    expect(readSlackLink(link, scheme)).toBeUndefined();
  });

  it("is the app link kind `slack`, apart from sign-in and invite links", () => {
    expect(readAppLink(desktopSlackLink(scheme, code), scheme)).toEqual({ kind: "slack", code });
    expect(readAppLink(`${scheme}://invite#code=${code}`, scheme)?.kind).toBe("invite");
  });
});

describe("readPastedSlackCode", () => {
  it("reads a bare code, with spaces around it, or either app's link", () => {
    expect(readPastedSlackCode(`  ${code}\n`)).toBe(code);
    expect(readPastedSlackCode(desktopSlackLink(desktopLinkScheme.installed, code))).toBe(code);
    expect(readPastedSlackCode(desktopSlackLink(desktopLinkScheme.development, code))).toBe(code);
  });

  it("refuses anything else, and text too long to be one before trimming it", () => {
    expect(readPastedSlackCode("")).toBeUndefined();
    expect(readPastedSlackCode("not a code")).toBeUndefined();
    expect(
      readPastedSlackCode(`https://example.test/api/slack/oauth/callback#${code}`),
    ).toBeUndefined();
    expect(readPastedSlackCode(`${" ".repeat(2048)}${code}`)).toBeUndefined();
  });
});
