import type { PushEnvironment } from "@zeke/shared/Server";
import { Duration, Effect, Option } from "effect";
import type { ApnsSetUp } from "./apnsSetUp.ts";

/**
 * Sends alerts to APNs directly, with `fetch` and Web Crypto, from the
 * Worker: a provider token (an ES256 JWT, signed with the team's `.p8`
 * key) authorizes each request
 * (https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns).
 *
 * Apple refuses a token signed more often than every 20 minutes and one
 * older than an hour, so a signed token is kept for {@link providerTokenMillis}
 * per isolate, keyed by the credentials' fingerprint: new credentials
 * sign a new one at once.
 *
 * Nothing here logs a device token, a message's or a comment's words, a
 * doc's title or the key: a refusal is logged by its status and Apple's
 * reason alone.
 */

/** How long a signed provider token is reused. */
export const providerTokenMillis = 50 * 60_000;

/** How long one request to APNs may take before it is tried again later. */
const requestTimeout = Duration.seconds(10);

/** The delay of a retry Apple did not time: a busy or failing gateway, or no answer. */
export const defaultRetrySeconds = 30;

/** The longest `Retry-After` honoured. */
export const maxRetrySeconds = 3600;

const apnsOrigins: Readonly<Record<PushEnvironment, string>> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/** Where a push goes. */
export interface ApnsTarget {
  readonly token: string;
  /** The `apns-topic`: the bundle ID the device registered for, one of the client's `bundleIds`. */
  readonly topic: string;
  readonly environment: PushEnvironment;
}

/** One alert to one device. */
export interface ApnsAlert extends ApnsTarget {
  readonly title: string;
  readonly subtitle: string;
  /** Left out of the payload when empty. */
  readonly body: string;
  /** Groups the alerts of one channel, or one doc, on the phone (`thread-id`). */
  readonly threadId: string;
  readonly playSound: boolean;
  /**
   * The app icon's badge once this alert arrives (`aps.badge`): the
   * person's count at send time (`listBadgeCounts`), 0 clearing it. iOS
   * sets it even while the app is closed, as the app cannot. `null` leaves
   * the key out and the icon as it is.
   */
  readonly badge: number | null;
  /** Replaces an earlier alert with the same id (`apns-collapse-id`, at most 64 bytes). */
  readonly collapseId: string;
  /** Where a tap goes, read by the app. */
  readonly target: ApnsAlertTarget;
}

/**
 * Where an alert's tap goes, written beside `aps`: a message (in its
 * channel, or its thread), or a doc (at one of its comments). A message's
 * keys are as every build of the app reads them, with no `kind`; a doc's
 * carry `kind: "doc"` and no `channelId`, so a build from before docs
 * finds no target in it and only opens the app.
 */
export type ApnsAlertTarget =
  | {
      readonly kind: "message";
      readonly workspaceId: string;
      readonly channelId: string;
      readonly messageId: string;
      readonly parentMessageId: string | null;
    }
  | {
      readonly kind: "doc";
      readonly workspaceId: string;
      readonly docId: string;
      /** The comment to open, or `null` for the doc itself. */
      readonly commentId: string | null;
    };

/** The keys beside `aps` (and in FCM's `data`) that say where `target` goes. */
export const targetKeysOf = (target: ApnsAlertTarget): Record<string, string> =>
  target.kind === "doc"
    ? {
        kind: "doc",
        workspaceId: target.workspaceId,
        docId: target.docId,
        ...(target.commentId === null ? {} : { commentId: target.commentId }),
      }
    : {
        workspaceId: target.workspaceId,
        channelId: target.channelId,
        messageId: target.messageId,
        ...(target.parentMessageId === null ? {} : { parentMessageId: target.parentMessageId }),
      };

/**
 * A badge-only push to one device after a read elsewhere: `{"aps":{"badge":n}}`,
 * no alert and no sound. Apple's `alert` push type covers any push that
 * touches what the person sees, a badge included (`background` must carry
 * no badge). It goes at priority 10, as alerts do: Apple may hold back or
 * drop a priority 5 push, and a badge the phone never got would stay wrong,
 * since a count already sent is not sent again:
 * https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 */
export interface ApnsBadge extends ApnsTarget {
  /** 0 removes the badge. */
  readonly badge: number;
}

/**
 * What became of an alert or a badge: `sent`; `delete-token` when Apple says the
 * token is dead (the device row goes); `retry` for a busy gateway, a
 * failure on Apple's side or no answer; `drop` for any other refusal,
 * which sending again would not change.
 */
export type ApnsOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "delete-token" }
  | { readonly kind: "retry"; readonly retryInSeconds: number }
  | { readonly kind: "drop" };

/** The provider tokens signed in this isolate, by fingerprint. */
export type ProviderTokenCache = Map<string, { readonly jwt: string; readonly signedAt: number }>;

const isolateTokens: ProviderTokenCache = new Map();

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const base64UrlJson = (value: unknown) =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

/**
 * Signs a provider token at `nowMs`. Web Crypto's ECDSA signature is
 * already `r || s` (IEEE P1363), the form a JWS ES256 signature takes.
 */
const signProviderToken = (setUp: ApnsSetUp, nowMs: number) =>
  Effect.promise(async () => {
    const signingInput = `${base64UrlJson({ alg: "ES256", kid: setUp.keyId })}.${base64UrlJson({
      iss: setUp.teamId,
      iat: Math.floor(nowMs / 1000),
    })}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      setUp.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
  });

/** Apple's `reason`, when it is one of its plain words; anything else reads `unknown`. */
const reasonOf = (text: string) => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "reason" in parsed) {
      const { reason } = parsed;
      return typeof reason === "string" && /^[A-Za-z]{1,64}$/.test(reason) ? reason : "unknown";
    }
  } catch {
    // Not JSON: no reason to read.
  }
  return "unknown";
};

/** A numeric `Retry-After`, within one second and {@link maxRetrySeconds}; the default otherwise. */
export const retryAfterOf = (header: string | null) => {
  const seconds = header === null ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.ceil(seconds), maxRetrySeconds)
    : defaultRetrySeconds;
};

/** The JSON body of `alert`: the `aps` dictionary, and where a tap goes beside it. */
const apnsPayloadOf = (alert: ApnsAlert) => ({
  aps: {
    alert: {
      title: alert.title,
      subtitle: alert.subtitle,
      ...(alert.body === "" ? {} : { body: alert.body }),
    },
    "thread-id": alert.threadId,
    ...(alert.badge === null ? {} : { badge: alert.badge }),
    ...(alert.playSound ? { sound: "default" } : {}),
  },
  ...targetKeysOf(alert.target),
});

/** Logs a refusal by its status, Apple's reason and what it becomes: never the token or the words. */
const refused = (status: number, reason: string, outcome: ApnsOutcome) =>
  Effect.logWarning("APNs did not take a push.").pipe(
    Effect.annotateLogs({ status, reason, outcome: outcome.kind }),
    Effect.as(outcome),
  );

export interface ApnsClient {
  /** The `apns-topic`s this client sends to; devices for another bundle are skipped. */
  readonly bundleIds: ReadonlyArray<string>;
  readonly send: (alert: ApnsAlert) => Effect.Effect<ApnsOutcome>;
  readonly sendBadge: (badge: ApnsBadge) => Effect.Effect<ApnsOutcome>;
}

/**
 * The client for `setUp`. `fetch` reaches Apple (tests give their own),
 * `now` is the clock the provider token is signed and kept by, and
 * `tokens` the cache it is kept in (this isolate's, unless a test gives
 * its own).
 */
export const makeApnsClient = (
  setUp: ApnsSetUp,
  deps: {
    readonly fetch: typeof globalThis.fetch;
    readonly now?: () => number;
    readonly tokens?: ProviderTokenCache;
  },
): ApnsClient => {
  const now = deps.now ?? Date.now;
  const tokens = deps.tokens ?? isolateTokens;

  const providerToken = Effect.gen(function* () {
    const nowMs = now();
    const kept = tokens.get(setUp.fingerprint);
    if (kept !== undefined && nowMs - kept.signedAt < providerTokenMillis) {
      return kept.jwt;
    }
    const jwt = yield* signProviderToken(setUp, nowMs);
    tokens.set(setUp.fingerprint, { jwt, signedAt: nowMs });
    return jwt;
  });

  /** POSTs `payload` to the device of `target`, with the headers that differ between pushes. */
  const post = (
    target: ApnsTarget,
    headers: { readonly "apns-priority": "10"; readonly "apns-collapse-id"?: string },
    payload: unknown,
  ) =>
    Effect.gen(function* () {
      if (!setUp.bundleIds.includes(target.topic)) {
        // A topic the key was not set up for would be refused anyway.
        return { kind: "drop" } satisfies ApnsOutcome;
      }
      const jwt = yield* providerToken;
      const answer = yield* Effect.tryPromise(async () => {
        const response = await deps.fetch(
          `${apnsOrigins[target.environment]}/3/device/${target.token}`,
          {
            method: "POST",
            headers: {
              authorization: `bearer ${jwt}`,
              "apns-topic": target.topic,
              "apns-push-type": "alert",
              ...headers,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          },
        );
        return {
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          text: response.status === 200 ? "" : await response.text(),
        };
      }).pipe(Effect.timeoutOption(requestTimeout), Effect.option);
      const reached = Option.flatten(answer);
      if (Option.isNone(reached)) {
        return yield* Effect.logWarning("APNs could not be reached; the push is tried again.").pipe(
          Effect.as<ApnsOutcome>({ kind: "retry", retryInSeconds: defaultRetrySeconds }),
        );
      }
      const { status, retryAfter, text } = reached.value;
      if (status === 200) {
        return { kind: "sent" } satisfies ApnsOutcome;
      }
      const reason = reasonOf(text);
      if (
        status === 410 ||
        (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))
      ) {
        return yield* refused(status, reason, { kind: "delete-token" });
      }
      if (status === 403 && reason === "ExpiredProviderToken") {
        // Apple thinks the token old (a clock apart): sign afresh next time.
        tokens.delete(setUp.fingerprint);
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
    send: (alert) =>
      post(
        alert,
        { "apns-priority": "10", "apns-collapse-id": alert.collapseId },
        apnsPayloadOf(alert),
      ),
    sendBadge: (badge) => post(badge, { "apns-priority": "10" }, { aps: { badge: badge.badge } }),
  };
};
