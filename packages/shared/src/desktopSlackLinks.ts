/**
 * Values the server's Slack page, the server and the desktop app must
 * agree on for finishing a Slack connection.
 *
 * This file imports nothing, so the desktop main process or the window can
 * use it without pulling in Effect.
 *
 * Slack sends the browser back to the server's callback page, which never
 * finishes the connection itself (the browser proves nothing about who is
 * asking). It shows a one-time finish code and opens the app at
 * `<scheme>:/` + {@link desktopSlackLinkPath} + `#code=<code>&attempt=<id>`,
 * with one of the two schemes in `desktopSignIn.ts`; the app finishes with
 * its own session. The attempt's id (no secret: the server answered it when
 * the connection started) tells the app which of its connections the code
 * belongs to. The code can also be pasted in Settings › Slack, alone.
 */

/** Where the desktop app expects a finish code: `zeke-desktop://slack#code=<code>`. */
export const desktopSlackLinkPath = "/slack";

/** The name of the code in the fragment of the desktop app's link. */
export const desktopSlackCodeParameter = "code";

/** The name of the attempt's id in the fragment of the desktop app's link. */
export const desktopSlackAttemptParameter = "attempt";

/**
 * The longest finish code the server accepts, after trimming. The server's
 * codes are 43 characters (32 random bytes, base64url); the margin leaves
 * room to lengthen them later.
 */
export const slackFinishCodeMaxLength = 256;

/**
 * The most pasted text the window sends for a finish code. Longer text is
 * refused before it is even trimmed; the paste field stops at the same
 * length.
 */
export const maxPastedSlackCodeLength = 2048;

/**
 * The desktop app's link for a finish code of attempt `attemptId`, for the
 * app that claims `scheme`. The caller picks the scheme from the two in
 * `desktopLinkScheme`, never from input.
 */
export const desktopSlackLink = (scheme: string, code: string, attemptId: string) =>
  `${scheme}:/${desktopSlackLinkPath}#${desktopSlackCodeParameter}=${encodeURIComponent(code)}&${desktopSlackAttemptParameter}=${encodeURIComponent(attemptId)}`;
