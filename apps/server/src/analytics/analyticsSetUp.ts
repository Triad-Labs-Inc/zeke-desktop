import { Config, Effect, Option, Redacted } from "effect";
import { normalizePostHogHost, postHogHostConfigName } from "../email/emailSetUp.ts";

/**
 * PostHog product analytics and error tracking configuration, from Infisical
 * (`alchemy.run.ts`), in the same US project as Transactional Email
 * (`email/emailSetUp.ts`):
 *
 * - `POSTHOG_PROJECT_TOKEN`: optional project token (`phc_...`). When unset,
 *   the server starts with analytics off (`Analytics.disabled`) and `/ingest`
 *   answers 404, so local dev, tests and self-hosted forks never send
 *   anything to PostHog nor serve an open proxy.
 * - `POSTHOG_INGEST_HOST`: optional non-secret ingestion origin. When unset,
 *   it follows `POSTHOG_HOST` (PostHog Cloud app hosts map to their
 *   ingestion hosts; a self-hosted origin ingests on itself), and defaults
 *   to `https://us.i.posthog.com`.
 *
 * PostHog Cloud serves remote config (`/array/<token>/config`, which turns
 * session replay on) from a separate assets host (`assetsHostOf`).
 */

export const postHogProjectTokenConfigName = "POSTHOG_PROJECT_TOKEN";
export const postHogIngestHostConfigName = "POSTHOG_INGEST_HOST";
export const defaultPostHogIngestHost = "https://us.i.posthog.com";

const cloudIngestHosts: Readonly<Record<string, string>> = {
  "https://us.posthog.com": "https://us.i.posthog.com",
  "https://eu.posthog.com": "https://eu.i.posthog.com",
};

const cloudAssetsHosts: Readonly<Record<string, string>> = {
  "https://us.i.posthog.com": "https://us-assets.i.posthog.com",
  "https://eu.i.posthog.com": "https://eu-assets.i.posthog.com",
};

/**
 * Where PostHog serves a project's remote config for an ingestion origin:
 * Cloud's regional assets host, or the self-hosted origin itself.
 */
export const assetsHostOf = (ingestHost: string): string =>
  cloudAssetsHosts[ingestHost] ?? ingestHost;

export interface PostHogAnalyticsSetUp {
  /** A project token is public by design, but kept out of logs all the same. */
  readonly projectToken: Redacted.Redacted;
  /** An `https://` origin with no path, e.g. `https://us.i.posthog.com`. */
  readonly ingestHost: string;
  /** Where remote config is fetched from: {@link assetsHostOf} the ingestion origin. */
  readonly assetsHost: string;
}

const startRefused = (sentence: string) => Effect.die(new Error(sentence));

/** Validates `POSTHOG_INGEST_HOST`: an `https://` origin with no path, query or credentials. */
export const normalizeIngestHost = (value: string): Effect.Effect<string> => {
  const trimmed = value.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return startRefused(`${postHogIngestHostConfigName} must be a valid https:// URL.`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return startRefused(
      `${postHogIngestHostConfigName} must be an https:// origin with no path, query or credentials.`,
    );
  }
  return Effect.succeed(parsed.origin);
};

/** The ingestion origin: `POSTHOG_INGEST_HOST`, else the one `POSTHOG_HOST` implies. */
export const resolveIngestHost = (input: {
  readonly ingestHost: Option.Option<string>;
  readonly host: Option.Option<string>;
}): Effect.Effect<string> =>
  Effect.gen(function* () {
    if (Option.isSome(input.ingestHost) && input.ingestHost.value.trim() !== "") {
      return yield* normalizeIngestHost(input.ingestHost.value);
    }
    if (Option.isNone(input.host) || input.host.value.trim() === "") {
      return defaultPostHogIngestHost;
    }
    // The same validation as email's, which maps every Cloud host to its app host.
    const appHost = yield* normalizePostHogHost(input.host);
    return cloudIngestHosts[appHost] ?? appHost;
  });

const projectTokenPattern = /^phc_[A-Za-z0-9_-]{8,200}$/;

/** Builds {@link PostHogAnalyticsSetUp} from raw config options, or `undefined` when unset. */
export const analyticsSetUpOf = (input: {
  readonly projectToken: Option.Option<Redacted.Redacted>;
  readonly ingestHost: Option.Option<string>;
  readonly host: Option.Option<string>;
}): Effect.Effect<PostHogAnalyticsSetUp | undefined> =>
  Effect.gen(function* () {
    if (Option.isNone(input.projectToken)) {
      return undefined;
    }
    const rawToken = Redacted.value(input.projectToken.value).trim();
    if (rawToken === "") {
      return undefined;
    }
    if (/^ph[sx]_/i.test(rawToken)) {
      return yield* startRefused(
        `${postHogProjectTokenConfigName} must be a project token (phc_...), never a secret or personal API key.`,
      );
    }
    // The same rule as the desktop and mobile builds' (`apps/desktop/src/telemetryBuild.ts`).
    if (!projectTokenPattern.test(rawToken)) {
      return yield* startRefused(
        `${postHogProjectTokenConfigName} must be a PostHog project token (phc_ followed by 8 to 200 letters, digits, _ or -).`,
      );
    }
    const ingestHost = yield* resolveIngestHost(input);
    return {
      projectToken: Redacted.make(rawToken),
      ingestHost,
      assetsHost: assetsHostOf(ingestHost),
    };
  });

/** Reads optional PostHog analytics settings from Config / Infisical. */
export const readAnalyticsSetUp = Effect.gen(function* () {
  const projectToken = yield* Config.option(Config.Redacted(postHogProjectTokenConfigName));
  const ingestHost = yield* Config.option(Config.String(postHogIngestHostConfigName));
  const host = yield* Config.option(Config.String(postHogHostConfigName));
  return yield* analyticsSetUpOf({ projectToken, ingestHost, host });
});
