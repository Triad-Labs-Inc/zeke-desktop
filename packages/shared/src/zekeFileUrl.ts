/**
 * The window's `zeke-file:` addresses of pictures read back, one way for
 * every kind, in a file that imports nothing:
 * `zeke-file://<host>/<accountId>/<part>/…`. Each kind checks its own parts
 * (`customEmojiPictures.ts`, `slackPictures.ts`, `linkPreviewPictures.ts`,
 * `workspaceIcons.ts`).
 */

/** An account id as `AccountId` in `DesktopAccounts.ts` allows it. */
export const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The account id and the other `count` path parts of a
 * `zeke-file://<host>/…` address, or `undefined` for anything else: not an
 * address, another scheme or host, a user, password or port, a part
 * missing or extra, or an account id that is not one. Anything after the
 * path is ignored, and nothing is decoded: no part may have a character to
 * decode.
 */
export const parseZekeFileUrl = (
  address: string,
  host: string,
  count: number,
): { readonly accountId: string; readonly parts: ReadonlyArray<string> } | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "zeke-file:" ||
    url.hostname !== host ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return undefined;
  }
  const [empty, accountId = "", ...parts] = url.pathname.split("/");
  if (empty !== "" || parts.length !== count || !accountIdPattern.test(accountId)) {
    return undefined;
  }
  return { accountId, parts };
};

/**
 * Whether `address` has nothing after its path but, at most, the
 * `?attempt=<n>` (a whole number from 1) the window adds for Try again: no
 * other query, no fragment. A doc's pictures (`docImageRules.ts`,
 * `docLinkPreviewRules.ts`) are read back only with this.
 */
export const hasOnlyRetryQuery = (address: string): boolean => {
  // Read from the text: `URL` gives a bare `?` and `#` as empty.
  const query = address.indexOf("?");
  return (
    !address.includes("#") &&
    (query === -1 || /^\?attempt=[1-9][0-9]{0,8}$/.test(address.slice(query)))
  );
};
