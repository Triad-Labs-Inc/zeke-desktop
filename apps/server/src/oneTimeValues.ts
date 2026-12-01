import { Effect } from "effect";

/**
 * One-time values: invite codes (`Invites.ts`), and the state and finish
 * code of connecting Slack (`slack/slackOAuth.ts`, `Slack.ts`). Making
 * one, and hashing it for storage.
 *
 * A value is 32 random bytes from Web Crypto, written as base64url (43
 * characters). Only its SHA-256 hash is stored. A plain hash is right here,
 * and a slow password hash such as bcrypt is not needed: the value is
 * random and has 256 bits, so nobody can guess it or try values against a
 * stolen hash, and the hash lets the server find its row by the value in
 * one indexed lookup.
 */

/** Bytes as base64url without padding, as Web Crypto offers no encoder. */
const toBase64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/** A new one-time value: 32 random bytes, base64url. */
export const generateOneTimeValue = Effect.sync(() =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
);

/** The value stored for `value`: its SHA-256, base64url. */
export const hashOneTimeValue = (value: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).pipe(
    Effect.map((digest) => toBase64Url(new Uint8Array(digest))),
  );
