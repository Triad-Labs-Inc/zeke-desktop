import { desktopLinkScheme, desktopSlackLink } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { readAppLink } from "../src/main/readAppLink.ts";
import { readPastedSlackCode, readSlackLink } from "../src/main/slack/slackCode.ts";
import { scheme } from "./accountsFakes.ts";

// The server's shape: 43 base64url characters. Invented.
const code = "QmFzZTY0dXJsLWZpbmlzaC1jb2RlLW9mLTQzLWNoYXI";
const attemptId = "00000000-0000-4000-8000-0000000000a1";
const withAttempt = { code, attemptId };
const alone = { code, attemptId: undefined };

describe("readSlackLink", () => {
  it("reads the code from the link the server's Slack page opens", () => {
    expect(readSlackLink(desktopSlackLink(scheme, code, attemptId), scheme)).toEqual(withAttempt);
    expect(readSlackLink(`${scheme}://slack#code=${code}`, scheme)).toEqual(alone);
    expect(readSlackLink(`${scheme}://slack/#code=${code}`, scheme)).toEqual(alone);
  });

  it.each([
    ["another scheme", desktopSlackLink(desktopLinkScheme.installed, code, attemptId)],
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
    ["an attempt that is not an id", `${scheme}://slack#code=${code}&attempt=../other`],
    ["the attempt first", `${scheme}://slack#attempt=${attemptId}&code=${code}`],
    ["a third parameter", `${scheme}://slack#code=${code}&attempt=${attemptId}&x=1`],
    ["an empty code", `${scheme}://slack#code=`],
    ["a code with other characters", `${scheme}://slack#code=${code.slice(0, 40)}%20ab`],
    ["a short code", `${scheme}://slack#code=abc`],
    ["an overlong code", `${scheme}://slack#code=${"a".repeat(257)}`],
    ["an overlong link", `${scheme}://slack#code=${"a".repeat(2000)}`],
  ])("ignores %s", (_name, link) => {
    expect(readSlackLink(link, scheme)).toBeUndefined();
  });

  it("is the app link kind `slack`, apart from sign-in and invite links", () => {
    expect(readAppLink(desktopSlackLink(scheme, code, attemptId), scheme)).toEqual({
      kind: "slack",
      code: withAttempt,
    });
    expect(readAppLink(`${scheme}://invite#code=${code}`, scheme)?.kind).toBe("invite");
  });
});

describe("readPastedSlackCode", () => {
  it("reads a bare code, with spaces around it, or either app's link", () => {
    expect(readPastedSlackCode(`  ${code}\n`)).toEqual(alone);
    expect(
      readPastedSlackCode(desktopSlackLink(desktopLinkScheme.installed, code, attemptId)),
    ).toEqual(withAttempt);
    expect(
      readPastedSlackCode(desktopSlackLink(desktopLinkScheme.development, code, attemptId)),
    ).toEqual(withAttempt);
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
