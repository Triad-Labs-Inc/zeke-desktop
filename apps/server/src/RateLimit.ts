import { sanitizeUrlOrPath } from "@zeke/shared/analyticsSanitize";
import { Context, Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Tiered HTTP rate-limiting policies enforced at the Worker boundary before
 * route handlers touch Postgres, Durable Objects, or external APIs.
 *
 * Client IPs come exclusively from `cf-connecting-ip` (Cloudflare overwrites
 * any client-supplied value on every request) so callers cannot spoof
 * `x-forwarded-for`.
 */
export type RateLimitTier = "auth" | "public" | "apiIp" | "apiUser" | "webhook";

export type RateLimitScope = "ip" | "user";

export interface RateLimitTierConfig {
  readonly limit: number;
  readonly period: 10 | 60;
  /**
   * Store-error policy:
   * - `fallback-local`: log a warning and enforce a local per-isolate cap
   *   (used on unauthenticated auth and public lookup routes).
   * - `fail-open`: log a warning and allow the request (used on authenticated
   *   API traffic and provider webhooks so an outage does not drop sessions or
   *   legitimate retries).
   */
  readonly onStoreError: "fallback-local" | "fail-open";
}

export const rateLimitTierConfigs: Readonly<Record<RateLimitTier, RateLimitTierConfig>> = {
  auth: { limit: 60, period: 60, onStoreError: "fallback-local" },
  public: { limit: 120, period: 60, onStoreError: "fallback-local" },
  apiIp: { limit: 1200, period: 60, onStoreError: "fail-open" },
  apiUser: { limit: 300, period: 60, onStoreError: "fail-open" },
  webhook: { limit: 600, period: 60, onStoreError: "fail-open" },
};

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface HttpRateLimitService {
  /** False for {@link HttpRateLimit.none} so unconfigured tests skip extra work. */
  readonly enforced: boolean;
  readonly check: (tier: RateLimitTier, key: string) => Effect.Effect<RateLimitDecision>;
}

const none: HttpRateLimitService = {
  enforced: false,
  check: (tier) =>
    Effect.succeed({
      allowed: true,
      retryAfterSeconds: rateLimitTierConfigs[tier].period,
    }),
};

/** Tiered HTTP rate limiter; no-op unless `Server.ts` (or a test) provides one. */
export const HttpRateLimit = Object.assign(
  Context.Reference<HttpRateLimitService>("@zeke/server/HttpRateLimit", {
    defaultValue: () => none,
  }),
  { none },
);

/**
 * Extracts the client IP from Cloudflare's trusted `cf-connecting-ip` header.
 * Never falls back to spoofable headers such as `x-forwarded-for`.
 */
export const trustedClientIp = (headers: Readonly<Record<string, string | undefined>>): string => {
  const value = headers["cf-connecting-ip"]?.trim();
  return value && value.length > 0 ? value : "unknown";
};

/**
 * Bounded per-isolate sliding-window limiter used as a fail-safe fallback
 * when a Cloudflare RateLimit binding errors on unauthenticated tiers.
 */
export const createLocalSlidingWindowLimiter = (
  limit: number,
  periodSeconds: number,
  maxKeys = 5_000,
) => {
  const windowMs = periodSeconds * 1_000;
  const windows = new Map<string, Array<number>>();

  return (key: string, now = Date.now()): RateLimitDecision => {
    const cutoff = now - windowMs;
    const stamps = (windows.get(key) ?? []).filter((stamp) => stamp > cutoff);
    windows.delete(key);
    windows.set(key, stamps);

    if (windows.size > maxKeys) {
      const oldest = windows.keys().next().value;
      if (oldest !== undefined && oldest !== key) {
        windows.delete(oldest);
      }
    }

    if (stamps.length >= limit) {
      const oldestStamp = stamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestStamp + windowMs - now) / 1_000));
      return { allowed: false, retryAfterSeconds };
    }

    stamps.push(now);
    return { allowed: true, retryAfterSeconds: periodSeconds };
  };
};

export interface RateLimitBindingLike {
  readonly limit: (options: {
    readonly key: string;
  }) => Effect.Effect<{ readonly success: boolean }, unknown>;
}

/**
 * Builds an {@link HttpRateLimitService} backed by per-tier Cloudflare Workers
 * `RateLimit` bindings, with explicit per-tier store-error policies.
 */
export const makeCloudflareHttpRateLimit = (
  bindings: Readonly<Record<RateLimitTier, RateLimitBindingLike>>,
): HttpRateLimitService => {
  const localFallbacks: Record<RateLimitTier, (key: string) => RateLimitDecision> = {
    auth: createLocalSlidingWindowLimiter(
      rateLimitTierConfigs.auth.limit,
      rateLimitTierConfigs.auth.period,
    ),
    public: createLocalSlidingWindowLimiter(
      rateLimitTierConfigs.public.limit,
      rateLimitTierConfigs.public.period,
    ),
    apiIp: createLocalSlidingWindowLimiter(
      rateLimitTierConfigs.apiIp.limit,
      rateLimitTierConfigs.apiIp.period,
    ),
    apiUser: createLocalSlidingWindowLimiter(
      rateLimitTierConfigs.apiUser.limit,
      rateLimitTierConfigs.apiUser.period,
    ),
    webhook: createLocalSlidingWindowLimiter(
      rateLimitTierConfigs.webhook.limit,
      rateLimitTierConfigs.webhook.period,
    ),
  };

  return {
    enforced: true,
    check: (tier, key) => {
      const config = rateLimitTierConfigs[tier];
      return bindings[tier].limit({ key }).pipe(
        Effect.map(({ success }) => ({
          allowed: success,
          retryAfterSeconds: config.period,
        })),
        Effect.catchCause(() =>
          Effect.gen(function* () {
            yield* Effect.logWarning(
              JSON.stringify({
                event: "rate_limit_store_error",
                tier,
                policy: config.onStoreError,
              }),
            );
            if (config.onStoreError === "fallback-local") {
              return localFallbacks[tier](key);
            }
            return { allowed: true, retryAfterSeconds: config.period };
          }),
        ),
      );
    },
  };
};

/**
 * Checks a single rate-limit tier for the current HTTP request. Returns a
 * standard HTTP 429 response (with `Retry-After` and structured rejection log
 * omitting tokens/payloads) when rejected, or `undefined` when allowed.
 */
export const checkRequestRateLimit = (tier: RateLimitTier, scope: RateLimitScope, key: string) =>
  Effect.gen(function* () {
    const limiter = yield* HttpRateLimit;
    if (!limiter.enforced) {
      return undefined;
    }
    const decision = yield* limiter.check(tier, key);
    if (decision.allowed) {
      return undefined;
    }
    const request = yield* HttpServerRequest;
    const { pathname } = new URL(request.originalUrl);
    yield* Effect.logWarning(
      JSON.stringify({
        event: "rate_limit_exceeded",
        tier,
        scope,
        route: sanitizeUrlOrPath(pathname),
        method: request.method,
        retryAfterSeconds: decision.retryAfterSeconds,
      }),
    );
    return HttpServerResponse.text(
      JSON.stringify({
        error: "rate_limited",
        retryAfterSeconds: decision.retryAfterSeconds,
      }),
      {
        status: 429,
        contentType: "application/json; charset=utf-8",
        headers: {
          "retry-after": String(decision.retryAfterSeconds),
          "cache-control": "no-store",
        },
      },
    );
  });
