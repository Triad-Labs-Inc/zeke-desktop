import { desktopCallbackPath, SignInCode } from "@zeke/shared";
import { Option, Schema } from "effect";
import { Buffer } from "node:buffer";

/**
 * The one-time code the server's sign-in page hands to the app, and the
 * link that carries it:
 *
 *   <scheme>://auth/callback#token=<code>
 *
 * The code is base64url of the JSON `{ identifier, state }` (the whole
 * value of the Electron plugin's cookie, not the bare identifier its docs
 * name). The link comes from the operating system and the pasted code from
 * the window, so both are untrusted: these functions check them strictly
 * and return nothing for anything else. They never log what they read.
 */

/** Longer than any real link; anything longer is not ours. */
const maxLinkLength = 1024;

const tokenPrefix = "#token=";

const isSignInCode = Schema.is(SignInCode);

/**
 * The code in pasted text or in a link's fragment, or `undefined` when it
 * is not one. Surrounding spaces are dropped, and `%3D` is read as the `=`
 * padding, since a browser or the operating system may encode it.
 */
export const readSignInCode = (text: string): string | undefined => {
  const code = text.trim().replaceAll("%3D", "=").replaceAll("%3d", "=");
  return isSignInCode(code) ? code : undefined;
};

/**
 * The code in a sign-in link for `scheme`, or `undefined` when the link is
 * anything else: another scheme, another path, a query, a user or port, or
 * a fragment that is not exactly `#token=<code>`.
 */
export const readSignInLink = (link: string, scheme: string): string | undefined => {
  if (link.length > maxLinkLength || !link.startsWith(`${scheme}://`)) {
    return undefined;
  }
  const url = URL.parse(link);
  if (url === null || url.protocol !== `${scheme}:`) {
    return undefined;
  }
  // `scheme://auth/callback` parses with host `auth` and path `/callback`.
  if (`/${url.hostname}${url.pathname}` !== desktopCallbackPath) {
    return undefined;
  }
  if (url.search !== "" || url.username !== "" || url.password !== "" || url.port !== "") {
    return undefined;
  }
  if (!url.hash.startsWith(tokenPrefix)) {
    return undefined;
  }
  return readSignInCode(url.hash.slice(tokenPrefix.length));
};

/**
 * The code in a command line. On Windows and Linux the operating system
 * starts the app again with the link as one of its arguments.
 */
export const findSignInLink = (
  commandLine: ReadonlyArray<string>,
  scheme: string,
): string | undefined => {
  for (const argument of commandLine) {
    const code = readSignInLink(argument, scheme);
    if (code !== undefined) {
      return code;
    }
  }
  return undefined;
};

/**
 * What the code holds. `identifier` is the 32-character value the server
 * generated; `state` is the value the app put in the sign-in page's address.
 */
const SignInCodeContents = Schema.fromJsonString(
  Schema.Struct({
    identifier: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{1,128}$/)),
    state: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  }),
);

export type SignInCodeContents = typeof SignInCodeContents.Type;

const decodeContents = Schema.decodeUnknownOption(SignInCodeContents);

/** The identifier and state inside a code that passed {@link readSignInCode}. */
export const decodeSignInCode = (code: string): Option.Option<SignInCodeContents> =>
  decodeContents(Buffer.from(code, "base64url").toString("utf8"));
