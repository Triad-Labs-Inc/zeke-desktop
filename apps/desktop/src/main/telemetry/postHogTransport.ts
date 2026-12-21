import { Duration, Effect } from "effect";
import { TelemetryTransport } from "./Telemetry.ts";

/**
 * Sends to PostHog's capture endpoint with plain `fetch`, as the server
 * does (`apps/server/src/analytics/postHogAnalytics.ts`): no Node SDK, its
 * timers or its queue. Each send has a short timeout and follows no
 * redirect (the proxy never answers with one); a failure is logged with a
 * fixed sentence, never the request, and dropped.
 */

export type TelemetryFetch = (input: string, init: RequestInit) => Promise<Response>;

/** An event is never worth holding a connection open for longer. */
export const defaultSendTimeout = Duration.seconds(5);

export const makePostHogTransport = (
  fetchFn: TelemetryFetch,
  timeout: Duration.Input = defaultSendTimeout,
) =>
  TelemetryTransport.of({
    send: (url, body) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchFn(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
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
            : Effect.logWarning(`Diagnostics were refused (HTTP ${status}).`),
        ),
        Effect.catchCause(() => Effect.logWarning("Diagnostics could not be sent.")),
      ),
  });
