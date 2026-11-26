/**
 * FIRST-DAYS CHECK (check 9: desktop sign-in through the browser).
 *
 * After Google sign-in, the server's sign-in page sends the browser to
 *
 *   <scheme>://auth/callback#token=<authorization code>
 *
 * and the operating system hands that link to the app. These functions find
 * the authorization code in it. They apply the same checks as the plugin's
 * own `handleDeepLink` in `@better-auth/electron/client` 1.7.28; we parse
 * the link ourselves because that function drops the session it gets back,
 * and the app must store it per account.
 */

/** The path the plugin's proxy client uses; `/auth/callback` by default. */
const callbackPath = "/auth/callback";
const tokenPrefix = "#token=";

/** The authorization code in a return link, or `undefined` if it is not one. */
export const readSignInCode = (link: string, scheme: string): string | undefined => {
  const url = URL.parse(link);
  if (url === null || url.protocol !== `${scheme}:`) return undefined;
  // `scheme://auth/callback` parses with host `auth` and path `/callback`.
  if (`/${url.hostname}${url.pathname}` !== callbackPath) return undefined;
  if (!url.hash.startsWith(tokenPrefix)) return undefined;
  const code = url.hash.slice(tokenPrefix.length);
  return code === "" ? undefined : code;
};

/**
 * The authorization code in a command line. On Windows and Linux the link
 * arrives as one of the arguments of a new app launch (`second-instance`,
 * or the first launch's `process.argv`).
 */
export const findSignInCode = (
  commandLine: ReadonlyArray<string>,
  scheme: string,
): string | undefined => {
  for (const argument of commandLine) {
    const code = readSignInCode(argument, scheme);
    if (code !== undefined) return code;
  }
  return undefined;
};
