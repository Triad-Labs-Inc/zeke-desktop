import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId, mobileDevelopmentBundleId } from "@zeke/shared";
import { Cause, Effect, Exit, Logger, Option, Redacted } from "effect";
import {
  type ApnsAlert,
  defaultRetrySeconds,
  makeApnsClient,
  maxRetrySeconds,
  providerTokenMillis,
  type ProviderTokenCache,
} from "../src/push/apnsClient.ts";
import { apnsSetUpOf } from "../src/push/apnsSetUp.ts";
import {
  makeTestApnsKey,
  makeTestApnsSetUp,
  newApnsToken,
  requestJsonOf,
  requestUrlOf,
  testKeyId,
  testTeamId,
} from "./apnsTestKeys.ts";

/**
 * The APNs client with a fake `fetch`: the provider token (signed, kept
 * and signed again), the request Apple gets, what each answer becomes, and
 * the credentials' checks at start.
 */

interface SentRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** A `fetch` that records each request and answers with `answer`. */
const fakeApple = (answer: () => Response | Promise<Response> = () => new Response(null)) => {
  const requests: Array<SentRequest> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: requestUrlOf(input),
      headers: Object.fromEntries(headers.entries()),
      body: requestJsonOf(init),
    });
    return answer();
  };
  return { fetch, requests };
};

const alertOf = (overrides: Partial<ApnsAlert> = {}): ApnsAlert => ({
  token: newApnsToken(),
  topic: mobileBundleId,
  environment: "production",
  title: "Grace in # design",
  subtitle: "Acme",
  body: "Ship it",
  threadId: "channel-1",
  playSound: true,
  badge: 3,
  collapseId: "msg:message-1",
  target: {
    kind: "message",
    workspaceId: "workspace-1",
    channelId: "channel-1",
    messageId: "message-1",
    parentMessageId: null,
  },
  ...overrides,
});

const decodePart = (part: string): unknown =>
  JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));

const fromBase64Url = (part: string) =>
  Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
    character.charCodeAt(0),
  );

/** Runs `effect` with every log line it writes collected. */
const withLogs = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const collect = Logger.make((options) => {
      lines.push(JSON.stringify(Logger.formatStructured.log(options)));
    });
    const value = yield* effect.pipe(Effect.provide(Logger.layer([collect])));
    return { value, lines };
  });

describe("the provider token", () => {
  it.effect("is an ES256 JWT with the key ID and team ID, signed by the key", () =>
    Effect.gen(function* () {
      const { setUp, publicKey } = yield* makeTestApnsSetUp();
      const apple = fakeApple();
      const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
      const client = makeApnsClient(setUp, {
        fetch: apple.fetch,
        now: () => nowMs,
        tokens: new Map(),
      });
      assert.deepStrictEqual(yield* client.send(alertOf()), { kind: "sent" });
      const authorization = apple.requests[0]?.headers.authorization ?? "";
      assert.isTrue(authorization.startsWith("bearer "));
      const [header = "", payload = "", signature = ""] = authorization
        .slice("bearer ".length)
        .split(".");
      assert.deepStrictEqual(decodePart(header), { alg: "ES256", kid: testKeyId });
      assert.deepStrictEqual(decodePart(payload), {
        iss: testTeamId,
        iat: Math.floor(nowMs / 1000),
      });
      const signatureBytes = fromBase64Url(signature);
      assert.strictEqual(signatureBytes.length, 64);
      const verified = yield* Effect.promise(() =>
        crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          publicKey,
          signatureBytes,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      assert.isTrue(verified);
    }),
  );

  it.effect("is kept for 50 minutes, and signed again for new credentials", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestApnsSetUp();
      const apple = fakeApple();
      const tokens: ProviderTokenCache = new Map();
      let nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
      const client = makeApnsClient(setUp, { fetch: apple.fetch, now: () => nowMs, tokens });
      const tokenOf = (index: number) => apple.requests[index]?.headers.authorization;

      yield* client.send(alertOf());
      nowMs += providerTokenMillis - 60_000;
      yield* client.send(alertOf());
      assert.strictEqual(tokenOf(1), tokenOf(0));
      nowMs += 60_000;
      yield* client.send(alertOf());
      assert.notStrictEqual(tokenOf(2), tokenOf(0));

      // Another key ID (or key) at the same moment never reuses the token.
      const { setUp: rotated } = yield* makeTestApnsSetUp({ keyId: "KEYID00002" });
      const rotatedClient = makeApnsClient(rotated, {
        fetch: apple.fetch,
        now: () => nowMs,
        tokens,
      });
      yield* rotatedClient.send(alertOf());
      const [header = ""] = (tokenOf(3) ?? "").slice("bearer ".length).split(".");
      assert.deepStrictEqual(decodePart(header), { alg: "ES256", kid: "KEYID00002" });
      assert.strictEqual(tokens.size, 2);
      // The cache keys are digests, never the key itself.
      for (const key of tokens.keys()) {
        assert.match(key, /^[0-9a-f]{64}$/);
      }
    }),
  );
});

describe("the request to APNs", () => {
  it.effect("goes to the environment's gateway, with Apple's headers and the alert", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestApnsSetUp();
      const apple = fakeApple();
      const client = makeApnsClient(setUp, { fetch: apple.fetch, tokens: new Map() });
      const token = newApnsToken();
      yield* client.send(alertOf({ token }));
      yield* client.send(
        alertOf({
          token,
          environment: "sandbox",
          body: "",
          playSound: false,
          badge: 0,
          collapseId: "react:message-1",
          target: {
            kind: "message",
            workspaceId: "workspace-1",
            channelId: "channel-1",
            messageId: "message-2",
            parentMessageId: "message-1",
          },
        }),
      );
      const [production, sandbox] = apple.requests;
      assert.strictEqual(production?.url, `https://api.push.apple.com/3/device/${token}`);
      assert.strictEqual(sandbox?.url, `https://api.sandbox.push.apple.com/3/device/${token}`);
      assert.deepStrictEqual(
        {
          topic: production?.headers["apns-topic"],
          type: production?.headers["apns-push-type"],
          priority: production?.headers["apns-priority"],
          collapse: production?.headers["apns-collapse-id"],
          contentType: production?.headers["content-type"],
        },
        {
          topic: mobileBundleId,
          type: "alert",
          priority: "10",
          collapse: "msg:message-1",
          contentType: "application/json",
        },
      );
      assert.deepStrictEqual(production?.body, {
        aps: {
          alert: { title: "Grace in # design", subtitle: "Acme", body: "Ship it" },
          "thread-id": "channel-1",
          badge: 3,
          sound: "default",
        },
        workspaceId: "workspace-1",
        channelId: "channel-1",
        messageId: "message-1",
      });
      // No sound when it is off, no empty body, a badge of 0 that clears the icon, and the
      // thread's parent for a reply.
      assert.deepStrictEqual(sandbox?.body, {
        aps: {
          alert: { title: "Grace in # design", subtitle: "Acme" },
          "thread-id": "channel-1",
          badge: 0,
        },
        workspaceId: "workspace-1",
        channelId: "channel-1",
        messageId: "message-2",
        parentMessageId: "message-1",
      });
      assert.strictEqual(sandbox?.headers["apns-collapse-id"], "react:message-1");

      // A badge that could not be read leaves the key out, and the icon as it is.
      yield* client.send(alertOf({ token, badge: null }));
      assert.notInclude(JSON.stringify(apple.requests[2]?.body), '"badge"');
    }),
  );

  it.effect(
    "writes a doc's target beside aps with kind doc and no channel, and its comment when it has one",
    () =>
      Effect.gen(function* () {
        const { setUp } = yield* makeTestApnsSetUp();
        const apple = fakeApple();
        const client = makeApnsClient(setUp, { fetch: apple.fetch, tokens: new Map() });
        const token = newApnsToken();
        yield* client.send(
          alertOf({
            token,
            title: "Priya commented on Launch plan",
            threadId: "doc:doc-1",
            collapseId: "doc-comment:comment-1",
            target: {
              kind: "doc",
              workspaceId: "workspace-1",
              docId: "doc-1",
              commentId: "comment-1",
            },
          }),
        );
        yield* client.send(
          alertOf({
            token,
            title: "Priya turned on a public link to Launch plan",
            threadId: "doc:doc-1",
            collapseId: "doc-link:doc-1",
            target: { kind: "doc", workspaceId: "workspace-1", docId: "doc-1", commentId: null },
          }),
        );
        const [commented, linked] = apple.requests;
        assert.deepStrictEqual(commented?.body, {
          aps: {
            alert: { title: "Priya commented on Launch plan", subtitle: "Acme", body: "Ship it" },
            "thread-id": "doc:doc-1",
            badge: 3,
            sound: "default",
          },
          kind: "doc",
          workspaceId: "workspace-1",
          docId: "doc-1",
          commentId: "comment-1",
        });
        assert.strictEqual(commented?.headers["apns-collapse-id"], "doc-comment:comment-1");
        assert.deepStrictEqual(linked?.body, {
          aps: {
            alert: {
              title: "Priya turned on a public link to Launch plan",
              subtitle: "Acme",
              body: "Ship it",
            },
            "thread-id": "doc:doc-1",
            badge: 3,
            sound: "default",
          },
          kind: "doc",
          workspaceId: "workspace-1",
          docId: "doc-1",
        });
      }),
  );

  it.effect(
    "sends each alert to its device's own bundle topic, and never to a topic not set up",
    () =>
      Effect.gen(function* () {
        const { setUp } = yield* makeTestApnsSetUp();
        const apple = fakeApple();
        const client = makeApnsClient(setUp, { fetch: apple.fetch, tokens: new Map() });
        assert.deepStrictEqual(client.bundleIds, [mobileBundleId, mobileDevelopmentBundleId]);
        assert.deepStrictEqual(yield* client.send(alertOf({ topic: mobileDevelopmentBundleId })), {
          kind: "sent",
        });
        assert.deepStrictEqual(yield* client.send(alertOf({ topic: "com.example.other" })), {
          kind: "drop",
        });
        assert.deepStrictEqual(
          apple.requests.map((request) => request.headers["apns-topic"]),
          [mobileDevelopmentBundleId],
        );

        const fork = yield* makeTestApnsSetUp({ bundleId: "com.example.acme" });
        const forkApple = fakeApple();
        const forkClient = makeApnsClient(fork.setUp, {
          fetch: forkApple.fetch,
          tokens: new Map(),
        });
        assert.deepStrictEqual(yield* forkClient.send(alertOf({ topic: mobileBundleId })), {
          kind: "drop",
        });
        yield* forkClient.send(alertOf({ topic: "com.example.acme" }));
        assert.deepStrictEqual(
          forkApple.requests.map((request) => request.headers["apns-topic"]),
          ["com.example.acme"],
        );
      }),
  );
});

const answerOf = (response: () => Response | Promise<Response>) =>
  Effect.gen(function* () {
    const { setUp } = yield* makeTestApnsSetUp();
    const client = makeApnsClient(setUp, { fetch: fakeApple(response).fetch, tokens: new Map() });
    const alert = alertOf();
    const { value, lines } = yield* withLogs(client.send(alert));
    // Whatever happened, the logs hold neither the token nor the words.
    const logged = lines.join("\n");
    assert.notInclude(logged, alert.token);
    assert.notInclude(logged, alert.body);
    assert.notInclude(logged, alert.title);
    return value;
  });
const reason = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ reason: text }), { status, headers });

describe("what an answer from APNs becomes", () => {
  it.effect("a dead token is deleted", () =>
    Effect.gen(function* () {
      for (const response of [
        () => reason(410, "Unregistered"),
        () => reason(400, "BadDeviceToken"),
        () => reason(400, "DeviceTokenNotForTopic"),
      ]) {
        assert.deepStrictEqual(yield* answerOf(response), { kind: "delete-token" });
      }
    }),
  );

  it.effect("a busy or failing gateway, or none, is tried again, honouring Retry-After", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* answerOf(() => reason(429, "TooManyRequests", { "retry-after": "120" })),
        { kind: "retry", retryInSeconds: 120 },
      );
      assert.deepStrictEqual(
        yield* answerOf(() => reason(503, "ServiceUnavailable", { "retry-after": "999999" })),
        { kind: "retry", retryInSeconds: maxRetrySeconds },
      );
      assert.deepStrictEqual(yield* answerOf(() => reason(500, "InternalServerError")), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
      assert.deepStrictEqual(yield* answerOf(() => Promise.reject(new Error("network down"))), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
    }),
  );

  it.effect("any other refusal is dropped", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* answerOf(() => reason(400, "PayloadTooLarge")), {
        kind: "drop",
      });
      assert.deepStrictEqual(yield* answerOf(() => reason(403, "InvalidProviderToken")), {
        kind: "drop",
      });
    }),
  );
});

const setUpWith = (input: {
  readonly key?: string;
  readonly keyId?: string;
  readonly teamId?: string;
  readonly bundleId?: string;
}) =>
  apnsSetUpOf({
    key: Option.map(Option.fromUndefinedOr(input.key), Redacted.make),
    keyId: Option.fromUndefinedOr(input.keyId),
    teamId: Option.fromUndefinedOr(input.teamId),
    bundleId: Option.fromUndefinedOr(input.bundleId),
  });

/** The sentence a refused start dies with. */
const refusal = (effect: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
    return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
  });

describe("the APNs credentials at start", () => {
  it.effect("are off with none of them set, or all blank", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* setUpWith({}));
      assert.isUndefined(yield* setUpWith({ key: " ", keyId: "", teamId: "  " }));
      assert.isUndefined(yield* setUpWith({ bundleId: mobileBundleId }));
    }),
  );

  it.effect(
    "take a key with real or escaped line breaks, and both of the app's bundle IDs by default",
    () =>
      Effect.gen(function* () {
        const { pem } = yield* makeTestApnsKey;
        const both = [mobileBundleId, mobileDevelopmentBundleId];
        const real = yield* setUpWith({ key: pem, keyId: testKeyId, teamId: testTeamId });
        assert.deepStrictEqual(real?.bundleIds, both);
        // Naming the App Store build's bundle keeps the development build's too.
        const named = yield* setUpWith({
          key: pem,
          keyId: testKeyId,
          teamId: testTeamId,
          bundleId: ` ${mobileBundleId} `,
        });
        assert.deepStrictEqual(named?.bundleIds, both);
        const developmentOnly = yield* setUpWith({
          key: pem,
          keyId: testKeyId,
          teamId: testTeamId,
          bundleId: mobileDevelopmentBundleId,
        });
        assert.deepStrictEqual(developmentOnly?.bundleIds, [mobileDevelopmentBundleId]);
        const escaped = yield* setUpWith({
          key: pem.replaceAll("\n", "\\n"),
          keyId: testKeyId,
          teamId: testTeamId,
          bundleId: "com.example.acme",
        });
        assert.deepStrictEqual(escaped?.bundleIds, ["com.example.acme"]);
        assert.strictEqual(escaped?.keyId, testKeyId);
        // Another set of topics is another provider token.
        assert.notStrictEqual(real?.fingerprint, developmentOnly?.fingerprint);
      }),
  );

  it.effect("refuse to start when partly set or malformed, never saying the key", () =>
    Effect.gen(function* () {
      const { pem } = yield* makeTestApnsKey;
      const body = pem.split("\n")[1] ?? "";
      const cases = [
        { key: pem, keyId: testKeyId },
        { keyId: testKeyId, teamId: testTeamId },
        { key: pem, keyId: "short", teamId: testTeamId },
        { key: pem, keyId: testKeyId, teamId: "lowercase1" },
        { key: "not a key", keyId: testKeyId, teamId: testTeamId },
        {
          key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
          keyId: testKeyId,
          teamId: testTeamId,
        },
        { key: pem, keyId: testKeyId, teamId: testTeamId, bundleId: "no dots" },
      ];
      for (const input of cases) {
        const sentence = yield* refusal(setUpWith(input));
        assert.include(sentence, "APNS_");
        assert.notInclude(sentence, body);
      }
    }),
  );
});
