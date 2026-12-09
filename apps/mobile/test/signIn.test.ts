import { maxPastedCodeLength } from "@zeke/shared/desktopSignIn";
import { describe, expect, it } from "vitest";
import {
  checkPastedSignInCode,
  checkReturnedLink,
  checkSignInCode,
  pendingSignInLifetimeMs,
  type PendingSignIn,
  signInPageUrl,
  signInRedirectUrl,
} from "../src/lib/signIn.ts";
import { decodeSignInCode, readSignInCode } from "../src/lib/signInCode.ts";
import { base64UrlEncode } from "../src/lib/base64url.ts";
import { signInCodeFor } from "./fakes.ts";

const pending: PendingSignIn = {
  secrets: { state: "state-abc", codeVerifier: "verifier-xyz", codeChallenge: "challenge" },
  startedAt: 1_000_000,
};

const encodeJson = (value: unknown) =>
  base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));

describe("readSignInCode", () => {
  it("reads the identifier and state inside a code", () => {
    expect(readSignInCode(signInCodeFor("AbC123", "state-abc"))).toEqual({
      identifier: "AbC123",
      state: "state-abc",
    });
  });

  it("drops surrounding spaces and reads %3D as padding", () => {
    const code = Buffer.from(JSON.stringify({ identifier: "AbC1", state: "st" })).toString(
      "base64",
    );
    expect(code.endsWith("=")).toBe(true);
    const encoded = code.replaceAll("=", "%3D").replaceAll("+", "-").replaceAll("/", "_");
    expect(readSignInCode(`  ${encoded}\n`)).toEqual({ identifier: "AbC1", state: "st" });
  });

  it("refuses text that is not a code", () => {
    expect(readSignInCode("")).toBeUndefined();
    expect(readSignInCode("not a code!")).toBeUndefined();
    expect(readSignInCode(base64UrlEncode(new TextEncoder().encode("not json")))).toBeUndefined();
    expect(readSignInCode(encodeJson({ identifier: "AbC1" }))).toBeUndefined();
    expect(readSignInCode(encodeJson({ identifier: "has space", state: "s" }))).toBeUndefined();
    expect(readSignInCode(encodeJson({ identifier: "AbC1", state: "" }))).toBeUndefined();
    expect(
      readSignInCode(encodeJson({ identifier: "AbC1", state: "s".repeat(257) })),
    ).toBeUndefined();
    expect(readSignInCode(encodeJson(["AbC1", "s"]))).toBeUndefined();
  });

  it("refuses oversized text before trimming it, and codes over 512 characters", () => {
    const code = signInCodeFor("AbC1", "s");
    expect(readSignInCode(code + " ".repeat(maxPastedCodeLength))).toBeUndefined();
    expect(
      decodeSignInCode(encodeJson({ identifier: "A", state: "s".repeat(400) })),
    ).toBeUndefined();
  });
});

describe("checking a returned code", () => {
  const code = { identifier: "AbC1", state: "state-abc" };

  it("finishes the waiting sign-in with its verifier", () => {
    expect(checkSignInCode(pending, code, pending.startedAt + 1000)).toEqual({
      ok: true,
      code,
      codeVerifier: "verifier-xyz",
    });
  });

  it("refuses another sign-in's state, an expired one, and none at all", () => {
    expect(checkSignInCode(pending, { ...code, state: "other" }, pending.startedAt)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(checkSignInCode(pending, code, pending.startedAt + pendingSignInLifetimeMs + 1)).toEqual(
      { ok: false, reason: "expired" },
    );
    expect(checkSignInCode(undefined, code, pending.startedAt)).toEqual({
      ok: false,
      reason: "no-pending",
    });
    expect(checkPastedSignInCode(pending, "garbage", pending.startedAt)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("reads the code from the link the browser comes back with, for this build's scheme only", () => {
    const link = `zeke-mobile://auth/callback#token=${signInCodeFor("AbC1", "state-abc")}`;
    expect(checkReturnedLink(pending, link, "installed", pending.startedAt).ok).toBe(true);
    expect(checkReturnedLink(pending, link, "development", pending.startedAt)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("the sign-in page's address", () => {
  it("carries the Electron client id, state, challenge and the mobile build", () => {
    const url = new URL(
      signInPageUrl("https://work.zeke.so", "installed", { state: "st", codeChallenge: "ch" }),
    );
    expect(url.origin + url.pathname).toBe("https://work.zeke.so/sign-in");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "electron",
      state: "st",
      code_challenge: "ch",
      app_build: "mobile",
    });
    const development = new URL(
      signInPageUrl("http://localhost:1337", "development", { state: "st", codeChallenge: "ch" }),
    );
    expect(development.searchParams.get("app_build")).toBe("mobile-development");
  });

  it("comes back to the build's own scheme", () => {
    expect(signInRedirectUrl("installed")).toBe("zeke-mobile://auth/callback");
    expect(signInRedirectUrl("development")).toBe("zeke-mobile-dev://auth/callback");
  });
});
