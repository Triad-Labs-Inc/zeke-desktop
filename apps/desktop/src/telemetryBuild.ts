import { postHogIngestPathPrefix } from "@zeke/shared/analyticsEvents";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";

/**
 * Whether this copy of the app was built with product analytics and crash
 * reporting, and where they go. Read once, at build time, from the
 * environment `electron-vite build` runs in, and compiled into the main
 * process and the window (`electron.vite.config.ts`'s `define`).
 *
 * - `ZEKE_POSTHOG_TOKEN`: the PostHog project token (`phc_…`), which is
 *   public by design. Unset or empty (local runs, tests, forks and
 *   self-hosted builds), the app has no telemetry at all: nothing starts,
 *   nothing is sent, and Settings has no switch for it. A secret key
 *   (`phs_…`, `phx_…`) refuses the build, since it would ship to every
 *   copy of the app.
 * - `ZEKE_POSTHOG_INGEST_URL`: where a development run sends instead of
 *   its own server's `/ingest`. An installed build ignores it and always
 *   sends to the production server's `/ingest` (`telemetryIngestUrlFor`).
 *
 * Plain TypeScript without Electron or Effect: `electron.vite.config.ts`,
 * the main process and the window all import it.
 */

export const postHogTokenSetting = "ZEKE_POSTHOG_TOKEN";
export const postHogIngestUrlSetting = "ZEKE_POSTHOG_INGEST_URL";

/** What a build was given; empty strings when it was given nothing. */
export interface TelemetryBuildSettings {
  /** A `phc_…` project token, or `""` when the build has no telemetry. */
  readonly token: string;
  /** A validated `https://` (or `http://localhost`) URL, or `""`. */
  readonly ingestUrl: string;
}

export const noTelemetryBuild: TelemetryBuildSettings = { token: "", ingestUrl: "" };

const projectTokenPattern = /^phc_[A-Za-z0-9_-]{8,200}$/;

/**
 * Reads and checks the build's settings. Throws, so the build stops, on a
 * value that would ship something wrong: a secret key in place of the
 * project token, or an ingest URL that is not a plain origin and path.
 */
export const telemetryBuildSettingsFrom = (
  environment: Readonly<Record<string, string | undefined>>,
): TelemetryBuildSettings => {
  const rawToken = (environment[postHogTokenSetting] ?? "").trim();
  const rawIngest = (environment[postHogIngestUrlSetting] ?? "").trim();
  if (rawToken === "") {
    return noTelemetryBuild;
  }
  if (/^ph[sx]_/i.test(rawToken)) {
    throw new Error(
      `${postHogTokenSetting} holds a PostHog secret or personal key. Use the project token (phc_…), which is public; never ship a secret key in the app.`,
    );
  }
  if (!projectTokenPattern.test(rawToken)) {
    throw new Error(`${postHogTokenSetting} must be a PostHog project token (phc_…).`);
  }
  return { token: rawToken, ingestUrl: rawIngest === "" ? "" : checkedIngestUrl(rawIngest) };
};

/** `https://host[/path]`, or `http://localhost[:port][/path]`: no credentials, query or hash. */
const checkedIngestUrl = (value: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${postHogIngestUrlSetting} must be a URL.`);
  }
  const local =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (
    (parsed.protocol !== "https:" && !local) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      `${postHogIngestUrlSetting} must be an https:// URL (or http://localhost) with no credentials, query or hash.`,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
};

/**
 * The origins the built window may send telemetry to, for its Content
 * Security Policy's `connect-src`: none without a token; else the
 * production server, and the development override when there is one.
 */
export const telemetryConnectOrigins = (
  settings: TelemetryBuildSettings,
): ReadonlyArray<string> => {
  if (settings.token === "") {
    return [];
  }
  const origins = [productionServerOrigin];
  if (settings.ingestUrl !== "") {
    const origin = new URL(settings.ingestUrl).origin;
    if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return origins;
};

/**
 * Where this run sends telemetry, or `undefined` when it sends nothing.
 * An installed build sends only to the production server's `/ingest`; a
 * development run to the override, or else to the server it talks to.
 */
export const telemetryIngestUrlFor = (
  settings: TelemetryBuildSettings,
  run: { readonly installed: boolean; readonly serverAddress: string | undefined },
): string | undefined => {
  if (settings.token === "") {
    return undefined;
  }
  if (run.installed) {
    return `${productionServerOrigin}${postHogIngestPathPrefix}`;
  }
  if (settings.ingestUrl !== "") {
    return settings.ingestUrl;
  }
  return run.serverAddress === undefined
    ? undefined
    : `${run.serverAddress}${postHogIngestPathPrefix}`;
};

// Replaced at build time by `electron.vite.config.ts`'s `define`. Read with
// `typeof`, so tests and anything not built that way read nothing.
declare const ZEKE_BUILD_POSTHOG_TOKEN: string;
declare const ZEKE_BUILD_POSTHOG_INGEST_URL: string;

/** The settings compiled into this copy of the app; none in tests. */
export const builtTelemetrySettings = (): TelemetryBuildSettings => ({
  token: typeof ZEKE_BUILD_POSTHOG_TOKEN === "string" ? ZEKE_BUILD_POSTHOG_TOKEN : "",
  ingestUrl: typeof ZEKE_BUILD_POSTHOG_INGEST_URL === "string" ? ZEKE_BUILD_POSTHOG_INGEST_URL : "",
});
