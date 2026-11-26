import { createHash, randomBytes } from "node:crypto";

/**
 * The secret values of one sign-in through the browser. They never leave
 * the main process, except the challenge and the state, which go in the
 * sign-in page's address.
 *
 * - `codeVerifier`: 32 random bytes, base64url. Only the app knows it, so
 *   a code stolen from the browser is useless to anyone else.
 * - `codeChallenge`: its SHA-256, base64url without padding (PKCE S256),
 *   which is what the server's Electron plugin compares against.
 * - `state`: random, ties the returned code to this attempt.
 *
 * These match `requestAuth` in `@better-auth/electron/client` 1.7.28.
 */
export interface SignInSecrets {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}

/** The PKCE S256 challenge for a verifier. */
export const codeChallengeFor = (codeVerifier: string) =>
  createHash("sha256").update(codeVerifier).digest("base64url");

export const makeSignInSecrets = (): SignInSecrets => {
  const codeVerifier = randomBytes(32).toString("base64url");
  return {
    state: randomBytes(24).toString("base64url"),
    codeVerifier,
    codeChallenge: codeChallengeFor(codeVerifier),
  };
};
