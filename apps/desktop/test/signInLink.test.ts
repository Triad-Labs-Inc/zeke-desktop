import { assert, describe, it } from "@effect/vitest";
import { findSignInCode, readSignInCode } from "../src/main/accounts/signInLink.ts";

const scheme = "zeke-desktop-dev";

describe("readSignInCode", () => {
  it("reads the code from the link the sign-in page opens", () => {
    // `ensureElectronRedirect()` builds `${scheme}:/` + `/auth/callback` + `#token=...`.
    assert.strictEqual(readSignInCode(`${scheme}://auth/callback#token=abc123`, scheme), "abc123");
  });

  it("ignores other schemes, so a development run ignores the installed app's links", () => {
    assert.isUndefined(readSignInCode("zeke-desktop://auth/callback#token=abc123", scheme));
    assert.isUndefined(readSignInCode("https://auth/callback#token=abc123", scheme));
  });

  it("ignores other paths and links without a code", () => {
    assert.isUndefined(readSignInCode(`${scheme}://somewhere/else#token=abc123`, scheme));
    assert.isUndefined(readSignInCode(`${scheme}://auth/callback`, scheme));
    assert.isUndefined(readSignInCode(`${scheme}://auth/callback#token=`, scheme));
    assert.isUndefined(readSignInCode(`${scheme}://auth/callback?token=abc123`, scheme));
  });

  it("ignores text that is not a URL", () => {
    assert.isUndefined(readSignInCode("--inspect", scheme));
    assert.isUndefined(readSignInCode("", scheme));
  });
});

describe("findSignInCode", () => {
  it("finds the link among the arguments of a second launch", () => {
    const commandLine = [
      "/path/to/electron",
      "/path/to/apps/desktop",
      "--allow-file-access-from-files",
      `${scheme}://auth/callback#token=from-argv`,
    ];
    assert.strictEqual(findSignInCode(commandLine, scheme), "from-argv");
  });

  it("returns undefined when no argument is a return link", () => {
    assert.isUndefined(findSignInCode(["/path/to/electron", "."], scheme));
  });
});
