import { describe, expect, it } from "vitest";
import { findSignInLink, readSignInCode, readSignInLink } from "../src/main/accounts/signInCode.ts";
import { makeCode, scheme } from "./accountsFakes.ts";

const code = makeCode("abcdefghijklmnopqrstuvwxyz012345", "state-from-an-app");
const link = `${scheme}://auth/callback#token=${code}`;
const contents = { identifier: "abcdefghijklmnopqrstuvwxyz012345", state: "state-from-an-app" };

describe("readSignInLink", () => {
  it("reads the code from the link the sign-in page opens", () => {
    expect(code).toMatch(/=$/);
    expect(readSignInLink(link, scheme)).toEqual(contents);
  });

  it("reads a code whose padding arrived percent-encoded", () => {
    expect(
      readSignInLink(link.replaceAll("=", "%3D").replace("token%3D", "token="), scheme),
    ).toEqual(contents);
  });

  it.each([
    ["another scheme", `zeke-desktop://auth/callback#token=${code}`],
    ["a web address", `https://auth/callback#token=${code}`],
    ["another host", `${scheme}://evil/callback#token=${code}`],
    ["another path", `${scheme}://auth/other#token=${code}`],
    ["a longer path", `${scheme}://auth/callback/more#token=${code}`],
    ["a query", `${scheme}://auth/callback?next=https://evil#token=${code}`],
    ["a user", `${scheme}://someone@auth/callback#token=${code}`],
    ["a port", `${scheme}://auth:8080/callback#token=${code}`],
    ["no fragment", `${scheme}://auth/callback`],
    ["another fragment", `${scheme}://auth/callback#code=${code}`],
    ["an empty code", `${scheme}://auth/callback#token=`],
    ["a code with other characters", `${scheme}://auth/callback#token=<script>`],
    ["a code with a second value", `${scheme}://auth/callback#token=${code}&x=1`],
    ["an overlong link", `${scheme}://auth/callback#token=${"a".repeat(2000)}`],
    ["not a link", "hello"],
  ])("ignores %s", (_name, candidate) => {
    expect(readSignInLink(candidate, scheme)).toBeUndefined();
  });
});

describe("findSignInLink", () => {
  it("finds the link among the arguments a second launch gets", () => {
    const argv = ["/Applications/Zeke", "--flag", "/path/to/app", link];
    expect(findSignInLink(argv, scheme)).toEqual(contents);
  });

  it("finds nothing in an ordinary launch", () => {
    expect(findSignInLink(["/Applications/Zeke", "."], scheme)).toBeUndefined();
  });
});

describe("readSignInCode", () => {
  it("accepts a pasted code with spaces around it", () => {
    expect(readSignInCode(`  ${code}\n`)).toEqual(contents);
  });

  it.each(["", "   ", "not a code!", "a".repeat(513), "abc===", "a b"])("refuses %j", (text) => {
    expect(readSignInCode(text)).toBeUndefined();
  });
});

describe("readSignInCode contents", () => {
  it("refuses base64url that does not hold the expected JSON", () => {
    expect(readSignInCode("aGVsbG8")).toBeUndefined();
    expect(readSignInCode(makeCode("not alphanumeric!", "state"))).toBeUndefined();
    expect(readSignInCode(makeCode("abc", ""))).toBeUndefined();
  });
});
