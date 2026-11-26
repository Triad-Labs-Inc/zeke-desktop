/**
 * FIRST-DAYS CHECK: desktop sign-in through the system browser with
 * `@better-auth/electron`. The server's sign-in page, its Better Auth
 * `trustedOrigins` and the desktop main process must agree on these values.
 *
 * This file imports nothing, so the browser script of the sign-in page can
 * import it (as `@zeke/shared/desktopLinks`) without bundling Effect.
 */

/**
 * The link schemes the desktop app claims. An installed app owns
 * `zeke-desktop://`. A development run uses its own scheme, so it never
 * takes sign-in links away from an installed copy on the same computer.
 */
export const desktopLinkScheme = {
  installed: "zeke-desktop",
  development: "zeke-desktop-dev",
} as const;

export type DesktopBuild = keyof typeof desktopLinkScheme;

/**
 * The sign-in page reads this query parameter to learn which scheme to send
 * the browser back to. The app adds it to the page's address; any other
 * value means the installed app.
 */
export const desktopBuildQueryParameter = "desktop_build";

/** Read the query parameter above. Unknown or missing values mean `installed`. */
export const parseDesktopBuild = (value: string | null): DesktopBuild =>
  value === "development" ? "development" : "installed";

/**
 * Better Auth checks the `Origin` of requests against `trustedOrigins`. The
 * Electron client sends `<scheme>:/` as its origin.
 */
export const desktopTrustedOrigins = [
  `${desktopLinkScheme.installed}:/`,
  `${desktopLinkScheme.development}:/`,
];

/** The server path of the page the system browser opens for sign-in. */
export const desktopSignInPath = "/check/desktop-sign-in";
