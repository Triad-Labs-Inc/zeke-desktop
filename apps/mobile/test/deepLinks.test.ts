import { desktopInviteLink, invitePageLink } from "@zeke/shared/desktopInvites";
import { describe, expect, it } from "vitest";
import {
  readAppLink,
  readInviteSchemeLink,
  readInviteUniversalLink,
  readSignInLink,
} from "../src/lib/deepLinks.ts";
import { signInCodeFor } from "./fakes.ts";

const context = { scheme: "zeke-mobile", serverOrigin: "https://work.zeke.so" };
const code = signInCodeFor("AbC123", "state-1");

describe("sign-in links", () => {
  it("reads <scheme>://auth/callback#token=<code>", () => {
    expect(readAppLink(`zeke-mobile://auth/callback#token=${code}`, context)).toEqual({
      kind: "sign-in",
      code: { identifier: "AbC123", state: "state-1" },
    });
    expect(
      readSignInLink(`zeke-mobile-dev://auth/callback#token=${code}`, "zeke-mobile-dev"),
    ).toEqual({
      identifier: "AbC123",
      state: "state-1",
    });
  });

  it("refuses other schemes, paths, queries, ports and fragments", () => {
    for (const link of [
      `zeke-desktop://auth/callback#token=${code}`,
      `zeke-mobile-dev://auth/callback#token=${code}`,
      `javascript://auth/callback#token=${code}`,
      `zeke-mobile://auth/other#token=${code}`,
      `zeke-mobile://evil/callback#token=${code}`,
      `zeke-mobile://auth/callback?x=1#token=${code}`,
      `zeke-mobile://auth:99/callback#token=${code}`,
      `zeke-mobile://user@auth/callback#token=${code}`,
      `zeke-mobile://auth/callback#code=${code}`,
      `zeke-mobile://auth/callback#token=${"A".repeat(1100)}`,
    ]) {
      expect({ link, read: readAppLink(link, context) }).toEqual({ link, read: undefined });
    }
  });

  it("reads links only for the two mobile schemes, whatever the build is told", () => {
    expect(
      readSignInLink(`zeke-desktop://auth/callback#token=${code}`, "zeke-desktop"),
    ).toBeUndefined();
    expect(
      readSignInLink(`javascript://auth/callback#token=${code}`, "javascript"),
    ).toBeUndefined();
  });
});

describe("invite links", () => {
  it("reads the invite page's app link, as the shared helper writes it", () => {
    expect(readAppLink(desktopInviteLink("zeke-mobile", "c0de_-x"), context)).toEqual({
      kind: "invite",
      code: "c0de_-x",
    });
    expect(readInviteSchemeLink("zeke-mobile://invite/#code=abc", "zeke-mobile")).toBe("abc");
    expect(readInviteSchemeLink("zeke-mobile://invite#code=a%20b%2Fc", "zeke-mobile")).toBe(
      "a b/c",
    );
  });

  it("refuses wrong hosts, extra parameters and empty or oversized codes", () => {
    for (const link of [
      "zeke-desktop://invite#code=abc",
      "zeke-mobile://invites#code=abc",
      "zeke-mobile://invite/more#code=abc",
      "zeke-mobile://invite?x=1#code=abc",
      "zeke-mobile://invite#code=abc&other=1",
      "zeke-mobile://invite#token=abc",
      "zeke-mobile://invite#code=",
      `zeke-mobile://invite#code=${"a".repeat(257)}`,
    ]) {
      expect({ link, read: readAppLink(link, context) }).toEqual({ link, read: undefined });
    }
  });

  it("reads Universal Links on the app's server: /invite#<code> and /invite/<code>", () => {
    expect(readAppLink(invitePageLink("https://work.zeke.so", "abc"), context)).toEqual({
      kind: "invite",
      code: "abc",
    });
    expect(readAppLink("https://work.zeke.so/invite/abc", context)).toEqual({
      kind: "invite",
      code: "abc",
    });
    expect(
      readInviteUniversalLink(
        "https://work.zeke.so/invite?app_build=mobile#abc",
        context.serverOrigin,
      ),
    ).toBe("abc");
    expect(readInviteUniversalLink("https://work.zeke.so/invite/a%2Bb", context.serverOrigin)).toBe(
      "a+b",
    );
  });

  it("refuses Universal Links of other origins and other paths", () => {
    for (const link of [
      "https://evil.example/invite#abc",
      "https://work.zeke.so.evil.example/invite#abc",
      "http://work.zeke.so/invite#abc",
      "https://user:pass@work.zeke.so/invite#abc",
      "https://work.zeke.so/invites#abc",
      "https://work.zeke.so/invite/abc/more",
      "https://work.zeke.so/invite/abc#more",
      "https://work.zeke.so/invite#",
      "https://work.zeke.so/invite/%E0%A4%A",
    ]) {
      expect({ link, read: readAppLink(link, context) }).toEqual({ link, read: undefined });
    }
  });
});
