import { assert, describe, it } from "@effect/vitest";
import {
  AnalyticsPreference,
  analyticsPreferencePath,
  InvalidWorkspaceRequest,
  NotSignedIn,
  Workspace,
  workspaceChannelsPath,
  workspacesPath,
} from "@zeke/shared";
import { Effect, Redacted, Schema } from "effect";
import { makePostHogAnalytics } from "../src/analytics/postHogAnalytics.ts";
import { makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonRequest,
  type TestServer,
  timeout,
  withSignInServer,
} from "./testRoutes.ts";

/**
 * `/api/me/analytics-preference` against the real local Postgres, and what
 * it decides: whether the routes' product events about a person leave.
 */

const read = (server: TestServer, session: TestSession) =>
  Effect.flatMap(
    server.fetch(analyticsPreferencePath, { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, AnalyticsPreference),
  );

const save = (server: TestServer, session: TestSession, enabled: boolean) =>
  Effect.flatMap(
    server.fetch(analyticsPreferencePath, jsonRequest("PUT", session.token, { enabled })),
    (response) => expectJson(response, 200, AnalyticsPreference),
  );

const SentEvent = Schema.fromJsonString(
  Schema.Struct({ event: Schema.String, distinct_id: Schema.String }),
);
const decodeSent = Schema.decodeUnknownSync(SentEvent);

describe("the account's analytics preference", () => {
  it.live(
    "is on at first, saved for the signed-in person alone, and refuses anything else",
    () =>
      withSignInServer((server) =>
        Effect.gen(function* () {
          const ada = yield* server.signIn("Ada");
          const grace = yield* server.signIn("Grace");
          const on = { _tag: "AnalyticsPreference", enabled: true } as const;
          const off = { ...on, enabled: false } as const;
          assert.deepStrictEqual(yield* read(server, ada), on);
          assert.deepStrictEqual(yield* save(server, ada, false), off);
          assert.deepStrictEqual(yield* read(server, ada), off);
          assert.deepStrictEqual(yield* read(server, grace), on);
          assert.deepStrictEqual(yield* save(server, ada, true), on);
          assert.deepStrictEqual(yield* read(server, ada), on);

          yield* expectJson(yield* server.fetch(analyticsPreferencePath), 401, NotSignedIn);
          for (const body of [{}, { enabled: "false" }, null]) {
            yield* expectJson(
              yield* server.fetch(analyticsPreferencePath, jsonRequest("PUT", ada.token, body)),
              400,
              InvalidWorkspaceRequest,
            );
          }
          const other = yield* server.fetch(
            analyticsPreferencePath,
            jsonRequest("POST", ada.token, { enabled: false }),
          );
          assert.strictEqual(other.status, 404);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps every event about a person who opted out on the server, whatever the route",
    () =>
      withSignInServer((server) =>
        Effect.gen(function* () {
          const sent: Array<typeof SentEvent.Type> = [];
          const analytics = makePostHogAnalytics(
            {
              projectToken: Redacted.make("phc_testtoken"),
              ingestHost: "https://us.i.posthog.com",
              assetsHost: "https://us-assets.i.posthog.com",
            },
            {
              // At once, so a route's answer means its events were decided.
              inBackground: (work) => work,
              allowsPerson: server.analyticsPreferences.find,
              fetch: (_url, init) => {
                sent.push(decodeSent(init?.body));
                return Promise.resolve(new Response("{}"));
              },
            },
          );
          const fetch = makeTestFetch(server.auth, { ...server, analytics });
          const makeThings = (session: TestSession) =>
            Effect.gen(function* () {
              const workspace = yield* expectJson(
                yield* fetch(workspacesPath, jsonRequest("POST", session.token, { name: "Team" })),
                200,
                Workspace,
              );
              const channel = yield* fetch(
                workspaceChannelsPath(workspace.id),
                jsonRequest("POST", session.token, { name: "plans", visibility: "private" }),
              );
              assert.strictEqual(channel.status, 200);
            });
          const ada = yield* server.signIn("Ada");
          const grace = yield* server.signIn("Grace");
          yield* save(server, ada, false);
          yield* makeThings(ada);
          assert.deepStrictEqual(sent, []);

          yield* makeThings(grace);
          assert.deepStrictEqual(sent, [
            { event: "workspace_created", distinct_id: grace.user.id },
            { event: "channel_created", distinct_id: grace.user.id },
          ]);

          yield* save(server, ada, true);
          yield* makeThings(ada);
          assert.deepStrictEqual(
            sent.slice(2).map((event) => event.distinct_id),
            [ada.user.id, ada.user.id],
          );
        }),
      ),
    timeout,
  );
});
