import { analyticsWorkspaceGroupType } from "@zeke/shared/analyticsEvents";
import {
  parseStackFrames,
  sanitizeErrorMessage,
  sanitizeProperties,
} from "@zeke/shared/analyticsSanitize";
import { Cause, DateTime, Duration, Effect, Predicate, Redacted } from "effect";
import { type AnalyticsService } from "./Analytics.ts";
import type { PostHogAnalyticsSetUp } from "./analyticsSetUp.ts";

/**
 * PostHog implementation of {@link AnalyticsService}.
 *
 * Why direct `fetch` instead of `posthog-node`: as in `email/postHogEmail.ts`,
 * the Worker speaks PostHog's documented capture endpoint
 * (`POST /i/v0/e/` with `api_key`) without bundling a Node SDK, its timers
 * or its flush queue, none of which fit a request-scoped Worker.
 */

const capturePath = "/i/v0/e/";

/** Per-send timeout: an event is never worth holding a Worker for longer. */
const defaultRequestTimeout = Duration.seconds(5);

/** At most this many errors of a `cause` chain go into one `$exception_list`. */
const maxCauseChain = 5;

/** The `distinct_id` of an error no signed-in person is known for. */
const serverDistinctId = "zeke-server";

/** The subset of `fetch` needed here, injectable in tests. */
export type AnalyticsFetch = (input: string, init?: RequestInit) => Promise<Response>;

interface DescribedError {
  readonly type: string;
  readonly message: string;
  readonly stack: string | undefined;
  readonly cause: unknown;
}

const stringOr = (value: unknown, fallback: string): string =>
  typeof value === "string" && value !== "" ? value : fallback;

/** The type, message and stack of anything thrown or failed with. */
const describeError = (error: unknown): DescribedError => {
  if (Cause.isCause(error)) {
    return describeError(Cause.squash(error));
  }
  if (error instanceof Error) {
    const tag: unknown = Reflect.get(error, "_tag");
    return {
      type: stringOr(tag, stringOr(error.name, "Error")),
      message: error.message,
      stack: error.stack,
      cause: error.cause,
    };
  }
  if (Predicate.isObject(error)) {
    const tag: unknown = Reflect.get(error, "_tag");
    const message: unknown = Reflect.get(error, "message");
    return {
      type: stringOr(tag, "Error"),
      message: stringOr(message, ""),
      stack: undefined,
      cause: undefined,
    };
  }
  if (typeof error === "string") {
    return { type: "Error", message: error, stack: undefined, cause: undefined };
  }
  return {
    type: "Error",
    message: `Non-error value thrown (${typeof error})`,
    stack: undefined,
    cause: undefined,
  };
};

/**
 * PostHog's `$exception_list`: the error first, then its causes, each with
 * a scrubbed message and stack frames PostHog can symbolicate.
 */
export const exceptionList = (error: unknown) => {
  const list: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && list.length < maxCauseChain) {
    const described = describeError(current);
    list.push({
      type: sanitizeErrorMessage(described.type),
      value: sanitizeErrorMessage(described.message),
      mechanism: { type: "generic", handled: false, synthetic: !(current instanceof Error) },
      stacktrace: { type: "raw", frames: parseStackFrames(described.stack, "node:javascript") },
    });
    current = described.cause;
  }
  return list;
};

/** Builds an {@link AnalyticsService} backed by PostHog's capture endpoint. */
export const makePostHogAnalytics = (
  setUp: PostHogAnalyticsSetUp,
  options: {
    /** Runs work after the response, as the request's `waitUntil` does. */
    readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
    /**
     * Whether a person lets the server record them (`AnalyticsPreferences`).
     * Required, and asked here for every event about a person, so no route
     * can forget it. A failure counts as no.
     */
    readonly allowsPerson: (userId: string) => Effect.Effect<boolean, unknown>;
    readonly fetch?: AnalyticsFetch;
    readonly timeout?: Duration.Input;
  },
): AnalyticsService => {
  const url = `${setUp.ingestHost}${capturePath}`;
  const timeout = options.timeout ?? defaultRequestTimeout;
  const fetchFn: AnalyticsFetch = options.fetch ?? ((input, init) => fetch(input, init));

  const post = (payload: Readonly<Record<string, unknown>>): Effect.Effect<void> =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          // Workers refuse `redirect: "error"`; a redirect is a failure.
          redirect: "manual",
          signal,
        });
        await response.body?.cancel().catch(() => {});
        return response.status;
      },
      catch: () => "unreachable" as const,
    }).pipe(
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail("timeout" as const) }),
      Effect.flatMap((status) =>
        status >= 200 && status < 300
          ? Effect.void
          : Effect.logWarning(`PostHog analytics refused an event (HTTP ${status}).`),
      ),
      // A fixed sentence, never the cause: it could hold the request.
      Effect.catchCause(() => Effect.logWarning("PostHog analytics could not be reached.")),
      Effect.withSpan("PostHogAnalytics.send"),
    );

  const allowed = (userId: string) =>
    options
      .allowsPerson(userId)
      .pipe(
        Effect.catchCause(() =>
          Effect.logWarning("An analytics preference could not be read; nothing was sent.").pipe(
            Effect.as(false),
          ),
        ),
      );

  /** Queues one event; with no `userId` it is about the server, not a person. */
  const send = (
    event: string,
    userId: string | undefined,
    properties: Readonly<Record<string, unknown>>,
    workspaceId: string | undefined,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const payload = {
        api_key: Redacted.value(setUp.projectToken),
        event,
        distinct_id: userId ?? serverDistinctId,
        timestamp: DateTime.formatIso(now),
        properties: {
          ...properties,
          platform: "server",
          $lib: "zeke-server",
          // The Worker's address says nothing about the person.
          $geoip_disable: true,
          ...(workspaceId === undefined
            ? {}
            : { $groups: { [analyticsWorkspaceGroupType]: workspaceId } }),
        },
      };
      yield* options.inBackground(
        userId === undefined
          ? post(payload)
          : Effect.flatMap(allowed(userId), (yes) => (yes ? post(payload) : Effect.void)),
      );
    }).pipe(
      // Analytics never fails nor breaks its caller.
      Effect.catchCause(() => Effect.logWarning("A PostHog analytics event could not be queued.")),
    );

  return {
    enabled: true,
    capture: ({ distinctId, event, properties, workspaceId }) =>
      send(event, distinctId, sanitizeProperties(properties ?? {}), workspaceId),
    captureException: ({ error, distinctId, workspaceId, properties }) =>
      Effect.suspend(() =>
        send(
          "$exception",
          distinctId,
          {
            ...sanitizeProperties(properties ?? {}),
            $exception_list: exceptionList(error),
            $exception_level: "error",
            $exception_source: "server",
            // An error with no signed-in person creates no person profile.
            ...(distinctId === undefined ? { $process_person_profile: false } : {}),
          },
          workspaceId,
        ),
      ).pipe(
        Effect.catchCause(() => Effect.logWarning("A PostHog exception event could not be built.")),
      ),
  };
};
