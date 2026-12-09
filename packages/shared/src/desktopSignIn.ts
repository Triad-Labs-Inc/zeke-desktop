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
 * say which scheme to return to: `development` for a development run. A
 * name it does not know, or none, means the installed app. Pages read
 * {@link appBuildQueryParameter} first.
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
 * The iOS app's bundle ID. Universal Links name it, after the Apple team ID,
 * in the server's `apple-app-site-association` file.
 */
export const mobileBundleId = "so.zeke.mobile";

/**
 * A development build's bundle ID, so it installs beside the App Store
 * copy on one phone. Its pushes go through APNs' sandbox gateway.
 */
export const mobileDevelopmentBundleId = `${mobileBundleId}.dev`;

/** Every bundle ID the iOS app ships under; the server takes push devices for these only. */
export const mobileBundleIds = [mobileBundleId, mobileDevelopmentBundleId] as const;

export type MobileBundleId = (typeof mobileBundleIds)[number];

/**
 * The link schemes the mobile app claims, like {@link desktopLinkScheme}: a
 * development build uses its own scheme so it never takes links away from an
 * installed copy.
 */
export const mobileLinkScheme = {
  installed: "zeke-mobile",
  development: "zeke-mobile-dev",
} as const;

export type MobileBuild = keyof typeof mobileLinkScheme;

/**
 * Every scheme a server page may send the browser back to, by build name.
 * Server pages pick a scheme by looking a name up here and never take a
 * scheme from input, so nothing else can be opened.
 */
export const appLinkScheme = {
  installed: desktopLinkScheme.installed,
  development: desktopLinkScheme.development,
  mobile: mobileLinkScheme.installed,
  "mobile-development": mobileLinkScheme.development,
} as const;

export type AppBuild = keyof typeof appLinkScheme;

export const appBuilds = [
  "installed",
  "development",
  "mobile",
  "mobile-development",
] as const satisfies ReadonlyArray<AppBuild>;

/**
 * The query parameter an app adds to a server page's address to say which
 * build to return to, by its name in {@link appLinkScheme}. When it is
 * absent, pages read {@link desktopBuildQueryParameter}, which older desktop
 * apps send.
 */
export const appBuildQueryParameter = "app_build";

/** The `Origin` the mobile app's Better Auth client sends, as on desktop. */
const mobileTrustedOrigins = [
  `${mobileLinkScheme.installed}:/`,
  `${mobileLinkScheme.development}:/`,
];

/** Every app origin the server's Better Auth trusts. */
export const appTrustedOrigins = [...desktopTrustedOrigins, ...mobileTrustedOrigins];

/**
 * The server path of the sign-in page. People open it in a browser, and the
 * desktop app opens it in the system browser to sign in.
 */
export const signInPagePath = "/sign-in";

/**
 * The `client_id` the desktop app puts in the sign-in page's address. The
 * server's Electron plugin hands a sign-in to the app only for this value,
 * its default.
 */
export const desktopClientId = "electron";

/**
 * Where the desktop app expects the code: the sign-in page sends the browser
 * to `<scheme>:/` followed by this path, then `#token=<code>`. Better Auth's
 * Electron plugin builds the same link with its default `callbackPath`.
 */
export const desktopCallbackPath = "/auth/callback";

/**
 * The server path where the desktop app exchanges the page's one-time code
 * and its PKCE verifier for a session of its own.
 */
export const desktopCodeExchangePath = "/api/auth/electron/token";

/** The server path that ends the session of the token a request carries. */
export const signOutPath = "/api/auth/sign-out";

/**
 * The most pasted text the window sends for a sign-in code. Longer text is
 * refused before it is even trimmed; the paste field stops at the same
 * length. It lives here, in a file that imports nothing, so the window can
 * import it without bundling Effect.
 */
export const maxPastedCodeLength = 2048;
