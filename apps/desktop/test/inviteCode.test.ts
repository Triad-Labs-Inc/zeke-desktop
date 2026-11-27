import { desktopInviteLink, desktopLinkScheme } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { readInviteLink, readPastedInviteCode } from "../src/main/invites/inviteCode.ts";
import { scheme } from "./accountsFakes.ts";

const code = "Q2h1bmt5LWJhc2U2NHVybC1jb2RlLW9mLTQzLWNoYXJz";

describe("readInviteLink", () => {
  it("reads the code from the link the invite page opens", () => {
    expect(readInviteLink(desktopInviteLink(scheme, code), scheme)).toBe(code);
    expect(readInviteLink(`${scheme}://invite#code=${code}`, scheme)).toBe(code);
  });

  it("reads the link with the slash some systems add after its host", () => {
    expect(readInviteLink(`${scheme}://invite/#code=${code}`, scheme)).toBe(code);
  });

  it("decodes a percent-encoded code", () => {
    expect(readInviteLink(desktopInviteLink(scheme, "a b/c"), scheme)).toBe("a b/c");
  });

  it.each([
    ["another scheme", desktopInviteLink(desktopLinkScheme.installed, code)],
    ["another host", `${scheme}://evil#code=${code}`],
    ["a path", `${scheme}://invite/more#code=${code}`],
    ["two slashes", `${scheme}://invite//#code=${code}`],
    ["a host that starts like it", `${scheme}://invites/#code=${code}`],
    ["the path as a host", `${scheme}:///invite#code=${code}`],
    ["a query", `${scheme}://invite?server=https://evil#code=${code}`],
    ["a user", `${scheme}://someone@invite#code=${code}`],
    ["a port", `${scheme}://invite:8080#code=${code}`],
    ["no fragment", `${scheme}://invite`],
    ["another parameter", `${scheme}://invite#token=${code}`],
    ["a second parameter", `${scheme}://invite#code=${code}&server=https://evil`],
    ["an empty code", `${scheme}://invite#code=`],
    ["a code of spaces", `${scheme}://invite#code=%20%20`],
    ["an overlong code", `${scheme}://invite#code=${"a".repeat(257)}`],
    ["an overlong link", `${scheme}://invite#code=${"a".repeat(2000)}`],
  ])("ignores %s", (_name, link) => {
    expect(readInviteLink(link, scheme)).toBeUndefined();
  });
});

describe("readPastedInviteCode", () => {
  it.each([
    ["the bare code", code],
    ["the bare code with spaces around it", `  ${code}\n`],
    ["the shared link", `https://zeke.test/invite#${code}`],
    ["a development link", `https://zeke.test/invite?desktop_build=development#${code}`],
    ["a local link", `http://localhost:1337/invite#${code}`],
    ["this app's link", desktopInviteLink(scheme, code)],
    ["the other app's link", desktopInviteLink(desktopLinkScheme.installed, code)],
  ])("takes only the code from %s", (_name, text) => {
    expect(readPastedInviteCode(text)).toBe(code);
  });

  it.each([
    ["nothing", ""],
    ["spaces", "   "],
    ["a link to another page", `https://zeke.test/sign-in#${code}`],
    ["a link without a code", "https://zeke.test/invite"],
    ["a link with another scheme", `ftp://zeke.test/invite#${code}`],
    ["a sign-in link", `${scheme}://auth/callback#token=${code}`],
    ["an overlong code", "a".repeat(257)],
    ["overlong text", `${" ".repeat(2048)}${code}`],
  ])("refuses %s", (_name, text) => {
    expect(readPastedInviteCode(text)).toBeUndefined();
  });
});
