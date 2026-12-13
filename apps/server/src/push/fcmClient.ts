import { Duration, Effect, Option } from "effect";
import {
  type ApnsAlertTarget,
  type ApnsOutcome,
  defaultRetrySeconds,
  retryAfterOf,
  targetKeysOf,
} from "./apnsClient.ts";
import type { FcmSetUp } from "./fcmSetUp.ts";

/**
 * Sends alerts to Firebase Cloud Messaging (FCM HTTP v1) directly, with
 * `fetch` and Web Crypto, from the Worker: an RS256 service-account JWT
 * assertion is exchanged at Google's OAuth2 token endpoint for a short-lived
 * access token, kept per isolate by the credentials' fingerprint until
 * shortly before expiry.
 *
 * Nothing here logs a device token, an OAuth access token, a message's or
 * a comment's words, a doc's title, or the private key: refusals are logged
 * by their HTTP status and safe error code alone.
 */

export const fcmTokenEndpoint = "https://oauth2.googleapis.com/token";
export const fcmScope = "https://www.googleapis.com/auth/firebase.messaging";
export const fcmApiOrigin = "https://fcm.googleapis.com";

/** Lifetime of the self-signed JWT assertion Google's token endpoint takes (1 hour max). */
export const fcmAssertionSeconds = 3600;

/** How far before expiry a cached OAuth2 access token is refreshed. */
export const fcmTokenRefreshBufferMillis = 5 * 60_000;

/** How long one request to Google OAuth2 or FCM may take before it is tried again later. */
const requestTimeout = Duration.seconds(10);

/** Android notification channel IDs created by the mobile app (`expoNotifications.ts`). */
export const fcmMessagesChannelId = "messages";
export const fcmSilentMessagesChannelId = "messages-silent";

/** One alert to one Android device. */
export interface FcmAlert {
  readonly token: string;
  /** The Android package name / bundle ID the device registered for. */
  readonly bundleId: string;
  readonly title: string;
  readonly subtitle: string;
  /** Left out of `message.notification` when empty. */
  readonly body: string;
  readonly playSound: boolean;
  /**
   * The person's unread badge count at send time (`listBadgeCounts`), or
   * `null` to omit `notification_count`.
   */
  readonly badge: number | null;
  /** Replaces an earlier alert with the same id (`collapse_key` and `notification.tag`). */
  readonly collapseId: string;
  /** Where a tap goes, read by the app from `message.data`. */
  readonly target: ApnsAlertTarget;
}

export type FcmOutcome = ApnsOutcome;

export interface CachedFcmAccessToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

/** The OAuth2 access tokens minted in this isolate, by credentials fingerprint. */
export type FcmTokenCache = Map<string, CachedFcmAccessToken>;

const isolateTokens: FcmTokenCache = new Map();

const base64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const base64UrlJson = (value: unknown) =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

type OauthExchangeResult =
  | { readonly kind: "ok"; readonly accessToken: string }
  | { readonly kind: "unreachable" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly reason: string;
      readonly outcome: FcmOutcome;
    };

const signOauthAssertionPromise = async (setUp: FcmSetUp, nowMs: number) => {
  const iat = Math.floor(nowMs / 1000);
  const signingInput = `${base64UrlJson({ alg: "RS256", typ: "JWT" })}.${base64UrlJson({
    iss: setUp.clientEmail,
    scope: fcmScope,
    aud: fcmTokenEndpoint,
    iat,
    exp: iat + fcmAssertionSeconds,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    setUp.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

const safeCodePattern = /^[A-Za-z0-9_-]{1,64}$/;

const safeCode = (value: unknown): string | undefined =>
  typeof value === "string" && safeCodePattern.test(value) ? value : undefined;

/**
 * Extracts FCM's `FcmError.errorCode` and safe `error.status` from an FCM
 * HTTP v1 error JSON body; never reads `error.message`.
 */
const fcmErrorOf = (
  text: string,
): { readonly errorCode: string | undefined; readonly reason: string } => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) {
      return { errorCode: undefined, reason: "unknown" };
    }
    const { error } = parsed;
    if (typeof error !== "object" || error === null) {
      return { errorCode: undefined, reason: "unknown" };
    }
    let errorCode: string | undefined;
    if ("details" in error && Array.isArray(error.details)) {
      const details: ReadonlyArray<unknown> = error.details;
      for (const detail of details) {
        if (typeof detail === "object" && detail !== null && "errorCode" in detail) {
          const code = safeCode(detail.errorCode);
          if (code !== undefined) {
            errorCode = code;
            break;
          }
        }
      }
    }
    const status = "status" in error ? safeCode(error.status) : undefined;
    return { errorCode, reason: errorCode ?? status ?? "unknown" };
  } catch {
    return { errorCode: undefined, reason: "unknown" };
  }
};

/** Safe OAuth2 `error` code from a token endpoint error body; never reads `error_description`. */
const oauthErrorOf = (text: string): string => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      return safeCode(parsed.error) ?? "unknown";
    }
  } catch {
    // Not JSON.
  }
  return "unknown";
};

/** Parses `{ access_token, expires_in }` from Google's OAuth2 token endpoint. */
const parseAccessToken = (
  text: string,
): { readonly accessToken: string; readonly expiresInSeconds: number } | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "access_token" in parsed &&
      "expires_in" in parsed &&
      typeof parsed.access_token === "string" &&
      parsed.access_token.trim() !== "" &&
      typeof parsed.expires_in === "number" &&
      Number.isFinite(parsed.expires_in) &&
      parsed.expires_in > 0
    ) {
      return { accessToken: parsed.access_token, expiresInSeconds: parsed.expires_in };
    }
  } catch {
    // Malformed OAuth response.
  }
  return undefined;
};

/** Combines title and subtitle cleanly so channel/workspace context stays visible on Android. */
const androidTitleOf = (title: string, subtitle: string) =>
  subtitle.trim() === "" ? title : `${title} · ${subtitle.trim()}`;

/** The JSON body of an FCM HTTP v1 `messages:send` request. */
const fcmPayloadOf = (alert: FcmAlert) => ({
  message: {
    token: alert.token,
    notification: {
      title: androidTitleOf(alert.title, alert.subtitle),
      ...(alert.body === "" ? {} : { body: alert.body }),
    },
    data: targetKeysOf(alert.target),
    android: {
      priority: "HIGH",
      collapse_key: alert.collapseId,
      notification: {
        tag: alert.collapseId,
        channel_id: alert.playSound ? fcmMessagesChannelId : fcmSilentMessagesChannelId,
        default_sound: alert.playSound,
        ...(alert.badge === null ? {} : { notification_count: alert.badge }),
      },
    },
  },
});

const refused = (status: number, reason: string, outcome: FcmOutcome) =>
  Effect.logWarning("FCM did not take a push.").pipe(
    Effect.annotateLogs({ status, reason, outcome: outcome.kind }),
    Effect.as(outcome),
  );

type TokenResult =
  | { readonly kind: "ok"; readonly accessToken: string }
  | { readonly kind: "outcome"; readonly outcome: FcmOutcome };

export interface FcmClient {
  /** The bundle IDs / Android package names this client sends to; others are skipped. */
  readonly bundleIds: ReadonlyArray<string>;
  readonly send: (alert: FcmAlert) => Effect.Effect<FcmOutcome>;
}

/**
 * The FCM HTTP v1 client for `setUp`. `fetch` reaches Google OAuth2 and FCM
 * (tests give their own), `now` is the clock used to sign and expire OAuth2
 * tokens, and `tokens` is the cache (this isolate's by default).
 */
export const makeFcmClient = (
  setUp: FcmSetUp,
  deps: {
    readonly fetch: typeof globalThis.fetch;
    readonly now?: () => number;
    readonly tokens?: FcmTokenCache;
  },
): FcmClient => {
  const now = deps.now ?? Date.now;
  const tokens = deps.tokens ?? isolateTokens;

  let inflightToken: Promise<OauthExchangeResult> | undefined;

  const fetchAccessToken = (): Promise<OauthExchangeResult> => {
    const nowMs = now();
    return (async (): Promise<OauthExchangeResult> => {
      const assertion = await signOauthAssertionPromise(setUp, nowMs);
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Duration.toMillis(requestTimeout));
      let reached:
        | { readonly status: number; readonly retryAfter: string | null; readonly text: string }
        | undefined;
      try {
        const response = await deps.fetch(fcmTokenEndpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
          redirect: "manual",
          signal: controller.signal,
        });
        const text =
          response.status >= 300 && response.status < 400
            ? (await response.body?.cancel().catch(() => undefined), "")
            : await response.text();
        reached = {
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          text,
        };
      } catch {
        reached = undefined;
      } finally {
        clearTimeout(timer);
      }
      if (reached === undefined) {
        return { kind: "unreachable" };
      }
      const { status, retryAfter, text } = reached;
      if (status === 200) {
        const parsed = parseAccessToken(text);
        if (parsed === undefined) {
          return { kind: "malformed" };
        }
        tokens.set(setUp.fingerprint, {
          accessToken: parsed.accessToken,
          expiresAtMs: nowMs + parsed.expiresInSeconds * 1000,
        });
        return { kind: "ok", accessToken: parsed.accessToken };
      }
      const reason = oauthErrorOf(text);
      const outcome: FcmOutcome =
        status === 429 || status >= 500
          ? { kind: "retry", retryInSeconds: retryAfterOf(retryAfter) }
          : { kind: "drop" };
      return { kind: "refused", status, reason, outcome };
    })();
  };

  const accessToken = Effect.gen(function* (): Effect.fn.Return<TokenResult> {
    const nowMs = now();
    const kept = tokens.get(setUp.fingerprint);
    if (kept !== undefined && nowMs < kept.expiresAtMs - fcmTokenRefreshBufferMillis) {
      return { kind: "ok", accessToken: kept.accessToken };
    }
    let pending = inflightToken;
    if (pending === undefined) {
      pending = fetchAccessToken();
      inflightToken = pending;
      const current = pending;
      void current.finally(() => {
        if (inflightToken === current) {
          inflightToken = undefined;
        }
      });
    }
    const result = yield* Effect.promise(() => pending);
    if (result.kind === "ok") {
      return result;
    }
    if (result.kind === "unreachable") {
      return {
        kind: "outcome",
        outcome: yield* Effect.logWarning(
          "Google OAuth2 could not be reached for FCM; the push is tried again.",
        ).pipe(Effect.as<FcmOutcome>({ kind: "retry", retryInSeconds: defaultRetrySeconds })),
      };
    }
    if (result.kind === "malformed") {
      return {
        kind: "outcome",
        outcome: yield* Effect.logWarning(
          "Google OAuth2 returned an unexpected token response for FCM; the push is tried again.",
        ).pipe(Effect.as<FcmOutcome>({ kind: "retry", retryInSeconds: defaultRetrySeconds })),
      };
    }
    return {
      kind: "outcome",
      outcome: yield* Effect.logWarning("Google OAuth2 refused an FCM token exchange.").pipe(
        Effect.annotateLogs({
          status: result.status,
          reason: result.reason,
          outcome: result.outcome.kind,
        }),
        Effect.as(result.outcome),
      ),
    };
  });

  const send = (alert: FcmAlert): Effect.Effect<FcmOutcome> =>
    Effect.gen(function* () {
      if (!setUp.bundleIds.includes(alert.bundleId)) {
        return { kind: "drop" } satisfies FcmOutcome;
      }
      const tokenResult = yield* accessToken;
      if (tokenResult.kind === "outcome") {
        return tokenResult.outcome;
      }
      const answer = yield* Effect.tryPromise(async (signal) => {
        const response = await deps.fetch(
          `${fcmApiOrigin}/v1/projects/${setUp.projectId}/messages:send`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokenResult.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(fcmPayloadOf(alert)),
            redirect: "manual",
            signal,
          },
        );
        const discardBody =
          response.status === 200 || (response.status >= 300 && response.status < 400);
        if (discardBody) {
          await response.body?.cancel().catch(() => undefined);
        }
        return {
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          text: discardBody ? "" : await response.text(),
        };
      }).pipe(Effect.timeoutOption(requestTimeout), Effect.option);
      const reached = Option.flatten(answer);
      if (Option.isNone(reached)) {
        return yield* Effect.logWarning("FCM could not be reached; the push is tried again.").pipe(
          Effect.as<FcmOutcome>({ kind: "retry", retryInSeconds: defaultRetrySeconds }),
        );
      }
      const { status, retryAfter, text } = reached.value;
      if (status === 200) {
        return { kind: "sent" } satisfies FcmOutcome;
      }
      const { errorCode, reason } = fcmErrorOf(text);
      if (errorCode === "UNREGISTERED") {
        return yield* refused(status, reason, { kind: "delete-token" });
      }
      if (status === 401) {
        // Evict only if the failed token is still the cached one.
        if (tokens.get(setUp.fingerprint)?.accessToken === tokenResult.accessToken) {
          tokens.delete(setUp.fingerprint);
        }
        return yield* refused(status, reason, {
          kind: "retry",
          retryInSeconds: defaultRetrySeconds,
        });
      }
      if (status === 429 || status >= 500) {
        return yield* refused(status, reason, {
          kind: "retry",
          retryInSeconds: retryAfterOf(retryAfter),
        });
      }
      return yield* refused(status, reason, { kind: "drop" });
    });

  return {
    bundleIds: setUp.bundleIds,
    send,
  };
};
