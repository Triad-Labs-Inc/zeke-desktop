import { Effect, Schema } from "effect";

/**
 * THROWAWAY first-days check, not product code. Delete it once real Slack
 * sync has its own module.
 *
 * It answers one question: can a Worker call the Slack Web API with plain
 * `fetch`? Slack's `api.test` method needs no token, so a successful call
 * proves the Workers runtime can reach Slack.
 *
 * We call Slack with `fetch` because `@slack/web-api` 8.5.0 does not run in
 * Workers: it sends `redirect: "error"`, which the Workers `fetch` rejects.
 */

const apiTestUrl = "https://slack.com/api/api.test";

/**
 * The fields of Slack's answer that this check reads. Slack echoes any
 * arguments back in `args`, and sets `error` when `ok` is false.
 */
const ApiTestResponse = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export type ApiTestResponse = typeof ApiTestResponse.Type;

/** Calling `api.test` failed. `step` says where. */
export class SlackApiTestError extends Schema.TaggedError<SlackApiTestError>()(
  "SlackApiTestError",
  {
    step: Schema.Literals(["request", "status", "body", "decode", "slack"]),
    cause: Schema.Defect(),
  },
) {}

/** Call Slack's `api.test` without a token and return Slack's answer. */
export const callSlackApiTest: Effect.Effect<ApiTestResponse, SlackApiTestError> = Effect.gen(
  function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(apiTestUrl, { method: "POST" }),
      catch: (cause) => new SlackApiTestError({ step: "request", cause }),
    });
    if (!response.ok) {
      return yield* new SlackApiTestError({ step: "status", cause: `HTTP ${response.status}` });
    }

    const body: unknown = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new SlackApiTestError({ step: "body", cause }),
    });
    const result = yield* Schema.decodeUnknownEffect(ApiTestResponse)(body).pipe(
      Effect.mapError((cause) => new SlackApiTestError({ step: "decode", cause })),
    );
    if (!result.ok) {
      return yield* new SlackApiTestError({ step: "slack", cause: result.error ?? "unknown" });
    }
    return result;
  },
);
