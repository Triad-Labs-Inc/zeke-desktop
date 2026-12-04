import { Config, Effect, Option, Redacted } from "effect";

/**
 * PostHog Transactional Email configuration, from Infisical (`alchemy.run.ts`),
 * following the same optional-secret pattern as `slack/slackSetUp.ts`:
 *
 * - `POSTHOG_PROJECT_SECRET_API_KEY`: optional Infisical secret (`phs_...`,
 *   with scope `Transactional email: Write`). When unset, the server starts
 *   cleanly with email invites disabled (`Email.disabled`).
 * - `POSTHOG_HOST`: optional non-secret config, default `"https://us.posthog.com"`
 *   (use `"https://eu.posthog.com"` for EU projects). Ingestion hosts such as
 *   `https://us.i.posthog.com` and `https://eu.i.posthog.com` are normalized to
 *   their app hosts, matching `posthog-node`.
 * - `EMAIL_FROM`: optional non-secret verified sender (e.g.
 *   `"Zeke <invites@mail.zeke.so>"`). When omitted, PostHog uses the project's
 *   default verified sender.
 */

export const postHogSecretKeyConfigName = "POSTHOG_PROJECT_SECRET_API_KEY";
export const postHogHostConfigName = "POSTHOG_HOST";
export const emailFromConfigName = "EMAIL_FROM";
export const defaultPostHogHost = "https://us.posthog.com";

const cloudAppHosts: Readonly<Record<string, string>> = {
  "https://us.i.posthog.com": "https://us.posthog.com",
  "https://us.posthog.com": "https://us.posthog.com",
  "https://app.posthog.com": "https://us.posthog.com",
  "https://eu.i.posthog.com": "https://eu.posthog.com",
  "https://eu.posthog.com": "https://eu.posthog.com",
};

export interface PostHogEmailSetUp {
  readonly secretKey: Redacted.Redacted;
  readonly host: string;
  readonly from: string | undefined;
}

const startRefused = (sentence: string) => Effect.die(new Error(sentence));

/** Normalizes and validates `POSTHOG_HOST`. */
export const normalizePostHogHost = (value: Option.Option<string>): Effect.Effect<string> => {
  if (Option.isNone(value) || value.value.trim() === "") {
    return Effect.succeed(defaultPostHogHost);
  }
  const trimmed = value.value.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return startRefused(`${postHogHostConfigName} must be a valid https:// URL.`);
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
      `${postHogHostConfigName} must be an https:// origin with no path, query or credentials.`,
    );
  }
  // `parsed.origin` lowercases scheme and host, so mixed-case cloud hosts map cleanly.
  return Effect.succeed(cloudAppHosts[parsed.origin] ?? parsed.origin);
};

/** Normalizes and validates optional `EMAIL_FROM`. */
export const normalizeEmailFrom = (
  value: Option.Option<string>,
): Effect.Effect<string | undefined> => {
  if (Option.isNone(value) || value.value.trim() === "") {
    return Effect.undefined;
  }
  const trimmed = value.value.trim();
  if (/[\r\n]/.test(trimmed) || trimmed.length > 320 || !trimmed.includes("@")) {
    return startRefused(`${emailFromConfigName} must be a single valid sender address.`);
  }
  return Effect.succeed(trimmed);
};

/** Builds {@link PostHogEmailSetUp} from raw config options, or `undefined` when unset. */
export const emailSetUpOf = (input: {
  readonly secretKey: Option.Option<Redacted.Redacted>;
  readonly host: Option.Option<string>;
  readonly from: Option.Option<string>;
}): Effect.Effect<PostHogEmailSetUp | undefined> =>
  Effect.gen(function* () {
    if (Option.isNone(input.secretKey)) {
      return undefined;
    }
    const rawKey = Redacted.value(input.secretKey.value).trim();
    if (rawKey === "") {
      return undefined;
    }
    if (rawKey.startsWith("phc_")) {
      return yield* startRefused(
        `${postHogSecretKeyConfigName} must be a Project Secret API Key (phs_...), not a project token (phc_...).`,
      );
    }
    if (/[\s\p{Cc}]/u.test(rawKey)) {
      return yield* startRefused(
        `${postHogSecretKeyConfigName} must not contain whitespace or control characters.`,
      );
    }
    const host = yield* normalizePostHogHost(input.host);
    const from = yield* normalizeEmailFrom(input.from);
    return {
      secretKey: Redacted.make(rawKey),
      host,
      from,
    };
  });

/** Reads optional PostHog transactional email settings from Config / Infisical. */
export const readEmailSetUp = Effect.gen(function* () {
  const secretKey = yield* Config.option(Config.Redacted(postHogSecretKeyConfigName));
  const host = yield* Config.option(Config.String(postHogHostConfigName));
  const from = yield* Config.option(Config.String(emailFromConfigName));
  return yield* emailSetUpOf({ secretKey, host, from });
});
