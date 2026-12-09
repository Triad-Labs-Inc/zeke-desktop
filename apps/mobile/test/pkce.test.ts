import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { base64UrlDecode, base64UrlEncode, utf8Decode } from "../src/lib/base64url.ts";
import { codeChallengeFor, makeSignInSecrets } from "../src/lib/pkce.ts";
import { nodeCrypto } from "./fakes.ts";

describe("base64url", () => {
  it("encodes and decodes like Node's Buffer for every length", () => {
    for (let length = 0; length < 40; length += 1) {
      const bytes = nodeCrypto.randomBytes(length);
      const expected = Buffer.from(bytes).toString("base64url");
      expect(base64UrlEncode(bytes)).toBe(expected);
      expect(base64UrlDecode(expected)).toEqual(bytes);
    }
  });

  it("accepts padding but refuses other alphabets and impossible lengths", () => {
    expect(base64UrlDecode("YQ==")).toEqual(new Uint8Array([97]));
    expect(base64UrlDecode("YQ")).toEqual(new Uint8Array([97]));
    expect(base64UrlDecode("a+b/")).toBeUndefined();
    expect(base64UrlDecode("abcde")).toBeUndefined();
    expect(base64UrlDecode("YQ=")).toBeUndefined();
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(utf8Decode(new Uint8Array([0xe2, 0x82, 0xac]))).toBe("€");
    expect(utf8Decode(new Uint8Array([0xc0, 0x80]))).toBeUndefined();
    expect(utf8Decode(new Uint8Array([0xed, 0xa0, 0x80]))).toBeUndefined();
    expect(utf8Decode(new Uint8Array([0xe2, 0x82]))).toBeUndefined();
  });
});

describe("PKCE", () => {
  it("matches the S256 example of RFC 7636", async () => {
    await expect(
      codeChallengeFor(nodeCrypto, "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).resolves.toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("makes a 32-byte verifier, a 24-byte state and the verifier's challenge", async () => {
    const secrets = await makeSignInSecrets(nodeCrypto);
    expect(secrets.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secrets.state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // What the desktop app's `codeChallengeFor` computes, and the server checks.
    expect(secrets.codeChallenge).toBe(
      createHash("sha256").update(secrets.codeVerifier).digest("base64url"),
    );
    const again = await makeSignInSecrets(nodeCrypto);
    expect(again.codeVerifier).not.toBe(secrets.codeVerifier);
    expect(again.state).not.toBe(secrets.state);
  });
});
