import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Option, Redacted, Schema } from "effect";
import { Analytics, captureMemberEvent, reportDefects } from "../src/analytics/Analytics.ts";
import {
  analyticsSetUpOf,
  assetsHostOf,
  defaultPostHogIngestHost,
  type PostHogAnalyticsSetUp,
  resolveIngestHost,
} from "../src/analytics/analyticsSetUp.ts";
import { makePostHogAnalytics } from "../src/analytics/postHogAnalytics.ts";

const setUp: PostHogAnalyticsSetUp = {
  projectToken: Redacted.make("phc_testtoken"),
  ingestHost: "https://us.i.posthog.com",
  assetsHost: "https://us-assets.i.posthog.com",
};

interface Sent {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly payload: Record<string, unknown>;
}

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const asRecord = Schema.decodeUnknownSync(UnknownRecord);
const asRecords = Schema.decodeUnknownSync(Schema.Array(UnknownRecord));

const parsePayload = (init: RequestInit | undefined): Record<string, unknown> => {
  const body = init?.body;
  if (typeof body !== "string") {
    return assert.fail("PostHog's payload is a JSON string");
  }
  const parsed: unknown = JSON.parse(body);
  return asRecord(parsed);
};

/** A PostHog client whose sends wait in `background` until the test runs them. */
const makeRecording = (
  respond: () => Promise<Response> = () => Promise.resolve(new Response("{}", { status: 200 })),
  timeout?: number,
  allowsPerson: (userId: string) => Effect.Effect<boolean, unknown> = () => Effect.succeed(true),
) => {
  const sent: Array<Sent> = [];
  const background: Array<Effect.Effect<void>> = [];
  const analytics = makePostHogAnalytics(setUp, {
    inBackground: (work) =>
      Effect.sync(() => {
        background.push(work);
      }),
    allowsPerson,
    fetch: (url, init) => {
      sent.push({ url, init, payload: parsePayload(init) });
      return respond();
    },
    ...(timeout === undefined ? {} : { timeout }),
  });
  const runBackground = Effect.suspend(() =>
    Effect.forEach(background.splice(0), (work) => work, { discard: true }),
  );
  return { analytics, sent, background, runBackground };
};

const propertiesOf = (sent: Sent): Record<string, unknown> => asRecord(sent.payload["properties"]);

const resolve = (ingestHost: string | undefined, host: string | undefined) =>
  resolveIngestHost({
    ingestHost: Option.fromNullishOr(ingestHost),
    host: Option.fromNullishOr(host),
  });

const ok = (exit: Exit.Exit<unknown, unknown>) => assert.isTrue(Exit.isSuccess(exit));
const refused = (exit: Exit.Exit<unknown, unknown>) => assert.isTrue(Exit.isFailure(exit));

describe("analyticsSetUp", () => {
  it.effect("is off when POSTHOG_PROJECT_TOKEN is unset or blank", () =>
    Effect.gen(function* () {
      for (const projectToken of [Option.none(), Option.some(Redacted.make("  "))]) {
        assert.isUndefined(
          yield* analyticsSetUpOf({
            projectToken,
            ingestHost: Option.some("not a url"),
            host: Option.none(),
          }),
        );
      }
    }),
  );

  it.effect("refuses secret and personal keys, whitespace, and anything not a project token", () =>
    Effect.gen(function* () {
      for (const token of [
        "phs_secret12345",
        "phx_personal12345",
        "PHS_secret12345",
        "Phx_personal12345",
        "phc_a b",
        "phc_a\nb",
        "phc_short",
        "not-a-token",
        `phc_${"a".repeat(201)}`,
        "phc_abc12345!",
      ]) {
        refused(
          yield* Effect.exit(
            analyticsSetUpOf({
              projectToken: Option.some(Redacted.make(token)),
              ingestHost: Option.none(),
              host: Option.none(),
            }),
          ),
        );
      }
      const set = yield* analyticsSetUpOf({
        projectToken: Option.some(Redacted.make(" phc_ok_12345 ")),
        ingestHost: Option.none(),
        host: Option.none(),
      });
      assert.strictEqual(set && Redacted.value(set.projectToken), "phc_ok_12345");
      assert.strictEqual(set?.ingestHost, defaultPostHogIngestHost);
      assert.strictEqual(set?.assetsHost, "https://us-assets.i.posthog.com");
    }),
  );

  it("serves remote config from Cloud's regional assets host, or a self-hosted origin", () => {
    assert.strictEqual(assetsHostOf("https://us.i.posthog.com"), "https://us-assets.i.posthog.com");
    assert.strictEqual(assetsHostOf("https://eu.i.posthog.com"), "https://eu-assets.i.posthog.com");
    assert.strictEqual(assetsHostOf("https://posthog.example.com"), "https://posthog.example.com");
  });

  it.effect("finds the ingestion host from POSTHOG_INGEST_HOST or POSTHOG_HOST", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* resolve(undefined, undefined), "https://us.i.posthog.com");
      assert.strictEqual(yield* resolve(" ", " "), "https://us.i.posthog.com");
      assert.strictEqual(
        yield* resolve(undefined, "https://us.posthog.com"),
        "https://us.i.posthog.com",
      );
      assert.strictEqual(
        yield* resolve(undefined, "https://app.posthog.com/"),
        "https://us.i.posthog.com",
      );
      assert.strictEqual(
        yield* resolve(undefined, "https://EU.posthog.com"),
        "https://eu.i.posthog.com",
      );
      assert.strictEqual(
        yield* resolve(undefined, "https://eu.i.posthog.com"),
        "https://eu.i.posthog.com",
      );
      assert.strictEqual(
        yield* resolve(undefined, "https://posthog.example.org"),
        "https://posthog.example.org",
      );
      assert.strictEqual(
        yield* resolve("https://e.example.org/", "https://eu.posthog.com"),
        "https://e.example.org",
      );
      for (const bad of [
        "http://us.i.posthog.com",
        "https://us.i.posthog.com/i",
        "https://u:p@us.i.posthog.com",
        "https://us.i.posthog.com?x=1",
        "nope",
      ]) {
        refused(yield* Effect.exit(resolve(bad, undefined)));
      }
      refused(yield* Effect.exit(resolve(undefined, "http://us.posthog.com")));
    }),
  );
});

describe("Analytics", () => {
  it.effect("is disabled by default, with no provide", () =>
    Effect.gen(function* () {
      const analytics = yield* Analytics;
      assert.isFalse(analytics.enabled);
      assert.strictEqual(analytics, Analytics.disabled);
      ok(yield* Effect.exit(analytics.capture({ distinctId: "u", event: "user_signed_out" })));
      ok(yield* Effect.exit(analytics.captureException({ error: new Error("x") })));
    }),
  );

  it.effect("reportDefects tells of defects only and changes nothing else", () =>
    Effect.gen(function* () {
      const { analytics, sent, runBackground } = makeRecording();
      const died = yield* Effect.exit(
        Effect.die(new Error("boom")).pipe(reportDefects(analytics, "test-job")),
      );
      assert.isTrue(Exit.isFailure(died) && Cause.hasDies(died.cause));
      const failed = yield* Effect.exit(
        Effect.fail("expected").pipe(reportDefects(analytics, "test-job")),
      );
      assert.isTrue(Exit.isFailure(failed) && !Cause.hasDies(failed.cause));
      yield* runBackground;
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(propertiesOf(sent[0]!)["job"], "test-job");
    }),
  );
});

describe("makePostHogAnalytics", () => {
  it.effect("sends a pseudonymous event with the workspace group, in the background", () =>
    Effect.gen(function* () {
      const { analytics, sent, background, runBackground } = makeRecording();
      assert.isTrue(analytics.enabled);
      yield* analytics.capture({
        distinctId: "user-1",
        workspaceId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
        event: "channel_created",
        properties: { visibility: "private", has_description: true },
      });
      // Nothing is sent before the background runs: the caller never waits.
      assert.strictEqual(sent.length, 0);
      assert.strictEqual(background.length, 1);
      yield* runBackground;

      assert.strictEqual(sent.length, 1);
      const [request] = sent;
      assert.strictEqual(request?.url, "https://us.i.posthog.com/i/v0/e/");
      assert.strictEqual(request?.init?.method, "POST");
      assert.strictEqual(request?.init?.redirect, "manual");
      assert.strictEqual(request?.payload["api_key"], "phc_testtoken");
      assert.strictEqual(request?.payload["event"], "channel_created");
      assert.strictEqual(request?.payload["distinct_id"], "user-1");
      assert.isString(request?.payload["timestamp"]);
      assert.deepStrictEqual(propertiesOf(request!), {
        visibility: "private",
        has_description: true,
        platform: "server",
        $lib: "zeke-server",
        $geoip_disable: true,
        $groups: { workspace: "3f2504e0-4f89-11d3-9a0c-0305e82c3301" },
      });
    }),
  );

  it.effect("sends nothing about a person who opted out, and nothing when it cannot tell", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const { analytics, sent, runBackground } = makeRecording(undefined, undefined, (userId) =>
        Effect.suspend(() => {
          asked.push(userId);
          return userId === "unknown" ? Effect.fail("database down") : Effect.succeed(false);
        }),
      );
      for (const distinctId of ["opted-out", "unknown"]) {
        yield* analytics.capture({ distinctId, event: "space_created", workspaceId: "w-1" });
        yield* analytics.captureException({ error: new Error("boom"), distinctId });
      }
      yield* runBackground;
      assert.deepStrictEqual(sent, []);
      assert.deepStrictEqual(asked, ["opted-out", "opted-out", "unknown", "unknown"]);

      // A defect with no person in it is about the server: still reported.
      yield* analytics.captureException({ error: new Error("queue defect") });
      yield* runBackground;
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]?.payload["distinct_id"], "zeke-server");
      assert.strictEqual(asked.length, 4);
    }),
  );

  it.effect("drops forbidden properties even when a caller slips one in", () =>
    Effect.gen(function* () {
      const { analytics, sent, runBackground } = makeRecording();
      // Extra keys pass the type check through a variable, as a careless caller's would.
      const properties = {
        visibility: "public" as const,
        email: "jane@example.com",
        channel_name: "secret-plans",
        failure_kind: "see jane@example.com",
      };
      yield* analytics.capture({ distinctId: "u", event: "channel_created", properties });
      yield* runBackground;
      const sentProperties = propertiesOf(sent[0]!);
      assert.notProperty(sentProperties, "email");
      assert.notProperty(sentProperties, "channel_name");
      assert.strictEqual(sentProperties["failure_kind"], "see [email]");
      assert.notProperty(sentProperties, "$groups");
      assert.notInclude(JSON.stringify(sent[0]!.payload), "jane@example.com");
    }),
  );

  it.effect("never fails when PostHog is unreachable or refuses", () =>
    Effect.gen(function* () {
      for (const respond of [
        () => Promise.reject(new Error("network down")),
        () => Promise.resolve(new Response("nope", { status: 500 })),
        () => Promise.resolve(new Response(null, { status: 302, headers: { location: "/x" } })),
      ]) {
        const { analytics, runBackground } = makeRecording(respond);
        ok(yield* Effect.exit(analytics.capture({ distinctId: "u", event: "user_signed_out" })));
        ok(yield* Effect.exit(runBackground));
      }
    }),
  );

  it.live("gives up on a send that hangs past its timeout", () =>
    Effect.gen(function* () {
      const { analytics, sent, runBackground } = makeRecording(
        () => new Promise<Response>(() => {}),
        20,
      );
      yield* analytics.capture({ distinctId: "u", event: "user_signed_out" });
      ok(yield* Effect.exit(runBackground));
      assert.strictEqual(sent.length, 1);
    }),
  );

  it.effect("never fails when the background itself cannot take work", () =>
    Effect.gen(function* () {
      const analytics = makePostHogAnalytics(setUp, {
        inBackground: () => Effect.die(new Error("no waitUntil here")),
        allowsPerson: () => Effect.succeed(true),
        fetch: () => Promise.resolve(new Response(null)),
      });
      ok(yield* Effect.exit(analytics.capture({ distinctId: "u", event: "user_signed_out" })));
      ok(yield* Effect.exit(analytics.captureException({ error: new Error("x") })));
    }),
  );

  it.effect("formats $exception with scrubbed messages and frames", () =>
    Effect.gen(function* () {
      const { analytics, sent, runBackground } = makeRecording();
      const error = new Error("Invite for jane@example.com failed with phs_secret123", {
        cause: new TypeError("token=abc123 was refused"),
      });
      error.stack = [
        "Error: Invite for jane@example.com failed with phs_secret123",
        "    at sendInvite (/Users/jane/zeke/apps/server/src/Invites.ts:120:15)",
        "    at run (https://work.zeke.so/worker.js?x=secret:10:3)",
      ].join("\n");
      yield* analytics.captureException({
        error,
        distinctId: "user-1",
        workspaceId: "w-1",
        properties: { route: "/api/workspaces/:id/invites", email: "jane@example.com" },
      });
      yield* runBackground;

      const payload = sent[0]!.payload;
      assert.strictEqual(payload["event"], "$exception");
      assert.strictEqual(payload["distinct_id"], "user-1");
      assert.notInclude(JSON.stringify(payload), "jane");
      assert.notInclude(JSON.stringify(payload), "phs_secret123");
      assert.notInclude(JSON.stringify(payload), "abc123");
      const properties = propertiesOf(sent[0]!);
      assert.strictEqual(properties["$exception_level"], "error");
      assert.strictEqual(properties["$exception_source"], "server");
      assert.strictEqual(properties["route"], "/api/workspaces/:id/invites");
      assert.notProperty(properties, "email");
      assert.notProperty(properties, "$process_person_profile");
      assert.deepStrictEqual(properties["$groups"], { workspace: "w-1" });

      const list = asRecords(properties["$exception_list"]);
      assert.strictEqual(list.length, 2);
      assert.strictEqual(list[0]?.["type"], "Error");
      assert.strictEqual(list[0]?.["value"], "Invite for [email] failed with [redacted]");
      assert.deepStrictEqual(list[0]?.["stacktrace"], {
        type: "raw",
        frames: [
          {
            platform: "node:javascript",
            filename: "https://work.zeke.so/worker.js",
            function: "run",
            lineno: 10,
            colno: 3,
            in_app: true,
          },
          {
            platform: "node:javascript",
            filename: "/Users/[user]/zeke/apps/server/src/Invites.ts",
            function: "sendInvite",
            lineno: 120,
            colno: 15,
            in_app: true,
          },
        ],
      });
      assert.strictEqual(list[1]?.["type"], "TypeError");
      assert.strictEqual(list[1]?.["value"], "token=[redacted] was refused");
    }),
  );

  it.effect("reads Effect causes, tagged errors and thrown values", () =>
    Effect.gen(function* () {
      class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}
      const { analytics, sent, runBackground } = makeRecording();
      for (const error of [
        Cause.die(new RangeError("bad range")),
        new Refused(),
        { _tag: "PlainTagged", message: "from jane@example.com" },
        "just a string",
        42,
      ]) {
        yield* analytics.captureException({ error });
      }
      yield* runBackground;
      const firsts = sent.map((request) => {
        const list = asRecords(propertiesOf(request)["$exception_list"]);
        return [list[0]?.["type"], list[0]?.["value"]];
      });
      assert.deepStrictEqual(firsts, [
        ["RangeError", "bad range"],
        ["Refused", ""],
        ["PlainTagged", "from [email]"],
        ["Error", "just a string"],
        ["Error", "Non-error value thrown (number)"],
      ]);
      for (const request of sent) {
        assert.strictEqual(request.payload["distinct_id"], "zeke-server");
        assert.strictEqual(propertiesOf(request)["$process_person_profile"], false);
      }
    }),
  );

  it.effect("captureMemberEvent uses the member's own ids", () =>
    Effect.gen(function* () {
      const { analytics, sent, runBackground } = makeRecording();
      // A `WorkspaceMember` only comes from `findWorkspaceMember`; its shape is enough here.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no database in this test
      const member = { workspaceId: "w-9", userId: "u-9", role: "member" } as never;
      yield* captureMemberEvent(member, "space_created", { member_count: 2 }).pipe(
        Effect.provideService(Analytics, analytics),
      );
      yield* runBackground;
      assert.strictEqual(sent[0]?.payload["distinct_id"], "u-9");
      assert.deepStrictEqual(propertiesOf(sent[0]!)["$groups"], { workspace: "w-9" });
      assert.strictEqual(propertiesOf(sent[0]!)["member_count"], 2);
    }),
  );
});
