import { desktopInviteLink } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { findAppLink, readAppLink } from "../src/main/readAppLink.ts";
import { makeCode, scheme } from "./accountsFakes.ts";

const signInCode = makeCode("abcdefghijklmnopqrstuvwxyz012345", "state-from-an-app");
const signInLink = `${scheme}://auth/callback#token=${signInCode}`;
const signInContents = {
  identifier: "abcdefghijklmnopqrstuvwxyz012345",
  state: "state-from-an-app",
};
const inviteLink = desktopInviteLink(scheme, "invite-code-1");

describe("readAppLink", () => {
  it("tells a sign-in link from an invite link", () => {
    expect(readAppLink(signInLink, scheme)).toEqual({ kind: "sign-in", code: signInContents });
    expect(readAppLink(inviteLink, scheme)).toEqual({ kind: "invite", code: "invite-code-1" });
    expect(readAppLink(`${scheme}://invite/#code=invite-code-1`, scheme)).toEqual({
      kind: "invite",
      code: "invite-code-1",
    });
  });

  it.each([
    ["the other app's link", desktopInviteLink("zeke-desktop", "invite-code-1")],
    ["a sign-in path with an invite fragment", `${scheme}://auth/callback#code=invite-code-1`],
    ["an invite path with a sign-in fragment", `${scheme}://invite#token=${signInCode}`],
    ["a web address", "https://zeke.test/invite#invite-code-1"],
    ["not a link", "hello"],
  ])("ignores %s", (_name, link) => {
    expect(readAppLink(link, scheme)).toBeUndefined();
  });
});

describe("findAppLink", () => {
  it("finds the link among the arguments a second launch gets", () => {
    const argv = ["/Applications/Zeke", "--flag", "/path/to/app", signInLink];
    expect(findAppLink(argv, scheme)).toEqual({ kind: "sign-in", code: signInContents });
    expect(findAppLink(["/Applications/Zeke", inviteLink], scheme)).toEqual({
      kind: "invite",
      code: "invite-code-1",
    });
  });

  it("finds nothing in an ordinary launch", () => {
    expect(findAppLink(["/Applications/Zeke", "."], scheme)).toBeUndefined();
  });
});
