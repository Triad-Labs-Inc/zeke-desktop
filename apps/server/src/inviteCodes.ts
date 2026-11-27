import { invitePageLink } from "@zeke/shared";
import { Effect } from "effect";

/**
 * Invite codes: making one, hashing it for storage, and the link to share.
 *
 * A code is 32 random bytes from Web Crypto, written as base64url (43
 * characters). Only its SHA-256 hash is stored. A plain hash is right here,
 * and a slow password hash such as bcrypt is not needed: the code is random
 * and has 256 bits, so nobody can guess it or try codes against a stolen
 * hash, and the hash lets the server find an invite by its code in one
 * indexed lookup.
 */

/** Bytes as base64url without padding, as Web Crypto offers no encoder. */
const toBase64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/** A new invite code: 32 random bytes, base64url. */
export const generateInviteCode = Effect.sync(() =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
);

/** The value stored for `code`: its SHA-256, base64url. */
export const hashInviteCode = (code: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))).pipe(
    Effect.map((digest) => toBase64Url(new Uint8Array(digest))),
  );

/**
 * The link to share for `code`: the invite page on this server, with the
 * code in the fragment. A browser never sends the fragment to a server, so
 * the code stays out of request logs and `Referer` headers. The link holds
 * nothing about the workspace.
 */
export const inviteLink = (publicOrigin: string, code: string) =>
  invitePageLink(publicOrigin, code);
