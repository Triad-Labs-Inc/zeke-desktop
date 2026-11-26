import { type ApiTestResponse, WebClient } from "@slack/web-api";
import { Effect, Schema } from "effect";

/**
 * THROWAWAY first-days check, not product code. Delete it once real Slack
 * sync wraps `@slack/web-api` in its own module.
 *
 * It answers one question: does the official Slack SDK bundle and run inside
 * a Cloudflare Worker? Slack's `api.test` method needs no token, so calling
 * it proves the client can reach Slack from the Workers runtime.
 *
 * Result under `alchemy dev` with @slack/web-api 8.5.0: it bundles, but every
 * call fails. The client sends `redirect: "error"`, and the Workers `fetch`
 * accepts only "follow" or "manual".
 */

/** The Slack client rejected the call, or Slack could not be reached. */
export class SlackCallError extends Schema.TaggedError<SlackCallError>()("SlackCallError", {
  method: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Call Slack's `api.test` without a token and return Slack's answer. */
export const callSlackApiTest: Effect.Effect<ApiTestResponse, SlackCallError> = Effect.tryPromise({
  try: () =>
    new WebClient(undefined, {
      // The client calls `this.fetchFn(...)`, which runs the global `fetch`
      // with the client as `this`. Workers reject that with "Illegal
      // invocation", so we hand it a `fetch` that calls the global directly.
      fetch: (input, init) => fetch(input, init),
      // The default retries a failed call for about 30 minutes; a check
      // should show the failure at once.
      retryConfig: { retries: 0 },
    }).api.test(),
  catch: (cause) => new SlackCallError({ method: "api.test", cause }),
});
