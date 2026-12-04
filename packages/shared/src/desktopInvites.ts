/**
 * Values the server's invite page, the server and the desktop app must agree
 * on for invite links.
 *
 * This file imports nothing, so the desktop main process, the window or a
 * browser script can use it without pulling in Effect.
 *
 * An invite travels in two links:
 *
 * - The link people share: `<server origin>/invite#<code>`. The code is in
 *   the fragment, which a browser never sends to a server, so it stays out
 *   of server logs and `Referer` headers. The page's script reads it.
 * - The link the page opens in the desktop app:
 *   `<scheme>:/` + {@link desktopInviteLinkPath} + `#code=<code>`, with one of
 *   the two schemes in `desktopSignIn.ts`.
 */

/**
 * How many days an invite link works after it is made. The database's
 * default for `workspace_invites.expires_at` is this many days after
 * creation (`packages/db/src/schema.ts`), and the window says it in words.
 */
export const inviteLifetimeDays = 7;

/** The server path of the invite page. */
export const invitePagePath = "/invite";

/**
 * Where the desktop app expects an invite: the invite page sends the browser
 * to `<scheme>:/` followed by this path, then `#code=<code>`. So the
 * installed app receives `zeke-desktop://invite#code=<code>`.
 */
export const desktopInviteLinkPath = "/invite";

/** The name of the code in the fragment of the desktop app's link. */
export const desktopInviteCodeParameter = "code";

/**
 * The longest invite code the server accepts, after trimming. The server's
 * codes are 43 characters (32 random bytes, base64url); the margin leaves
 * room to lengthen them later.
 */
export const inviteCodeMaxLength = 256;

/**
 * The most pasted text the window sends for an invite code. Longer text is
 * refused before it is even trimmed; the paste field stops at the same
 * length.
 */
export const maxPastedInviteCodeLength = 2048;

/** The invite page's link for `code`, on the server at `origin`. */
export const invitePageLink = (origin: string, code: string) =>
  `${origin}${invitePagePath}#${code}`;

/**
 * The years a guest's end day may fall in. Outside them local end-of-day
 * conversion breaks: `new Date(year, …)` reads years 0 to 99 as 1900 to
 * 1999, and the end of a day in 9999 west of UTC is already in UTC year
 * 10000, which the shared date Schema refuses.
 */
export const pickableEndYears = { first: 1000, last: 9998 } as const;

const calendarDatePattern = /^\d{4}-\d{2}-\d{2}$/;

/** Whether `day` is a `YYYY-MM-DD` date string whose year falls in {@link pickableEndYears}. */
export const isPickableEndDay = (day: string) => {
  if (!calendarDatePattern.test(day)) {
    return false;
  }
  const year = Number(day.slice(0, 4));
  return year >= pickableEndYears.first && year <= pickableEndYears.last;
};

/**
 * The desktop app's link for `code`, for the app that claims `scheme`. The
 * caller picks the scheme from the two in `desktopLinkScheme`, never from
 * input. The code is percent-encoded (a server code is base64url and stays
 * as it is), so the app reads it back with `URLSearchParams` on the
 * fragment.
 */
export const desktopInviteLink = (scheme: string, code: string) =>
  `${scheme}:/${desktopInviteLinkPath}#${desktopInviteCodeParameter}=${encodeURIComponent(code)}`;
