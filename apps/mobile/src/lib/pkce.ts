import { base64UrlEncode, utf8Encode } from "./base64url.ts";

/**
 * The secret values of one sign-in through the browser, as the desktop app
 * makes them (`apps/desktop/src/main/accounts/pkce.ts`), which match
 * `requestAuth` in `@better-auth/electron/client`:
 *
 * - `codeVerifier`: 32 random bytes, base64url. Only the app knows it, so a
 *   code stolen from the browser is useless to anyone else.
 * - `codeChallenge`: its SHA-256, base64url without padding (PKCE S256).
 * - `state`: 24 random bytes, base64url; ties the returned code to this
 *   attempt.
 *
 * The verifier never leaves the app's memory except in the exchange request.
 */
export interface SignInSecrets {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
}

/**
 * Randomness and SHA-256. The app's comes from `expo-crypto`
 * (`platform/expoCrypto.ts`); tests pass Node's.
 */
export interface CryptoProvider {
  readonly randomBytes: (length: number) => Uint8Array;
  readonly sha256: (bytes: Uint8Array) => Promise<Uint8Array>;
}

/** The PKCE S256 challenge for `codeVerifier`. */
export const codeChallengeFor = async (crypto: CryptoProvider, codeVerifier: string) =>
  base64UrlEncode(await crypto.sha256(utf8Encode(codeVerifier)));

export const makeSignInSecrets = async (crypto: CryptoProvider): Promise<SignInSecrets> => {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  return {
    state: base64UrlEncode(crypto.randomBytes(24)),
    codeVerifier,
    codeChallenge: await codeChallengeFor(crypto, codeVerifier),
  };
};
