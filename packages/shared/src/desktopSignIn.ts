/**
 * Values the server's sign-in page, its Better Auth settings and the desktop
 * app must agree on for desktop sign-in through the system browser.
 *
 * This file imports nothing, so code that must stay small, such as the
 * desktop main process or a browser script, can use it without pulling in
 * Effect.
 */

/**
 * The link schemes the desktop app claims. An installed app owns
 * `zeke-desktop://`. A development run uses its own scheme, so it never
 * takes sign-in links away from an installed copy on the same computer.
 *
 * The sign-in page sends the browser only to one of these two schemes.
 */
export const desktopLinkScheme = {
  installed: "zeke-desktop",
  development: "zeke-desktop-dev",
} as const;

export type DesktopBuild = keyof typeof desktopLinkScheme;

/**
 * The query parameter the desktop app adds to the sign-in page's address to
 * say which scheme to return to: `development` for a development run. Any
 * other value, or none, means the installed app.
 */
export const desktopBuildQueryParameter = "desktop_build";

/**
 * Better Auth checks the `Origin` of requests against its trusted origins.
 * The desktop app's Better Auth client sends `<scheme>:/` as its origin.
 */
export const desktopTrustedOrigins = [
  `${desktopLinkScheme.installed}:/`,
  `${desktopLinkScheme.development}:/`,
];

/**
 * The server path of the sign-in page. People open it in a browser, and the
 * desktop app opens it in the system browser to sign in.
 */
export const signInPagePath = "/sign-in";
