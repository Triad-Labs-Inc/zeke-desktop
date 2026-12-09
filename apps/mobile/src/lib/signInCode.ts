import { maxPastedCodeLength } from "@zeke/shared/desktopSignIn";
import { base64UrlDecode, utf8Decode } from "./base64url.ts";
import { isRecord } from "./wire.ts";

/**
 * The one-time code the server's sign-in page hands to the app, read as the
 * desktop app reads it (`apps/desktop/src/main/accounts/signInCode.ts`).
 *
 * The code is base64url of the JSON `{ identifier, state }`: the whole value
 * of Better Auth's Electron plugin cookie. It comes from a link or from
 * pasted text, so it is untrusted: it is checked strictly and anything else
 * reads as nothing. Nothing here logs what it reads.
 */
export interface SignInCodeContents {
  /** The value the server generated; sent back as `token` in the exchange. */
  readonly identifier: string;
  /** The `state` the app put in the sign-in page's address. */
  readonly state: string;
}

/** `SignInCode` in `@zeke/shared`'s `DesktopAccounts.ts`: base64url, at most 512 characters. */
const signInCodePattern = /^[A-Za-z0-9_-]+={0,2}$/;
const signInCodeMaxLength = 512;

const identifierPattern = /^[A-Za-z0-9]{1,128}$/;
const stateMaxLength = 256;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** What a bare code holds, or `undefined` when it is not a code. */
export const decodeSignInCode = (code: string): SignInCodeContents | undefined => {
  if (code.length > signInCodeMaxLength || !signInCodePattern.test(code)) {
    return undefined;
  }
  const bytes = base64UrlDecode(code);
  const json = bytes === undefined ? undefined : utf8Decode(bytes);
  const contents = json === undefined ? undefined : parseJson(json);
  if (!isRecord(contents)) {
    return undefined;
  }
  const { identifier, state } = contents;
  if (typeof identifier !== "string" || !identifierPattern.test(identifier)) {
    return undefined;
  }
  if (typeof state !== "string" || state.length === 0 || state.length > stateMaxLength) {
    return undefined;
  }
  return { identifier, state };
};

/**
 * What the code in pasted text holds, or `undefined` when it holds none.
 * Text longer than `maxPastedCodeLength` is refused before it is even
 * trimmed, as on desktop. `%3D` is read as the `=` padding, since a browser
 * may encode it.
 */
export const readSignInCode = (text: string): SignInCodeContents | undefined => {
  if (text.length > maxPastedCodeLength) {
    return undefined;
  }
  return decodeSignInCode(text.trim().replaceAll("%3D", "=").replaceAll("%3d", "="));
};
