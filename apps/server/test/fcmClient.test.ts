import { assert, describe, it } from "@effect/vitest";
import { mobileBundleId, mobileDevelopmentBundleId } from "@zeke/shared";
import { Cause, ConfigProvider, Effect, Exit, Logger, Option, Redacted } from "effect";
import { defaultRetrySeconds, maxRetrySeconds } from "../src/push/apnsClient.ts";
import {
  type FcmAlert,
  fcmApiOrigin,
  fcmAssertionSeconds,
  fcmMessagesChannelId,
  fcmScope,
  fcmSilentMessagesChannelId,
  type FcmTokenCache,
  fcmTokenEndpoint,
  fcmTokenRefreshBufferMillis,
  makeFcmClient,
} from "../src/push/fcmClient.ts";
import {
  fcmBundleIdConfigName,
  fcmClientEmailConfigName,
  fcmPrivateKeyConfigName,
  fcmProjectIdConfigName,
  fcmSetUpOf,
  readFcmSetUp,
} from "../src/push/fcmSetUp.ts";
import { makeTestApnsKey, requestJsonOf, requestUrlOf } from "./apnsTestKeys.ts";
import {
  makeTestFcmKey,
  makeTestFcmSetUp,
  newFcmToken,
  testFcmClientEmail,
  testFcmProjectId,
} from "./fcmTestKeys.ts";

interface SentRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
  readonly json: unknown;
}

const fakeGoogle = (
  options: {
    readonly tokenAnswer?: () => Response | Promise<Response>;
    readonly fcmAnswer?: () => Response | Promise<Response>;
  } = {},
) => {
  const tokenRequests: Array<SentRequest> = [];
  const fcmRequests: Array<SentRequest> = [];
  let tokenCounter = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = requestUrlOf(input);
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (url === fcmTokenEndpoint) {
      tokenRequests.push({
        url,
        headers: Object.fromEntries(headers.entries()),
        bodyText,
        json: undefined,
      });
      if (options.tokenAnswer !== undefined) {
        return options.tokenAnswer();
      }
      tokenCounter += 1;
      return new Response(
        JSON.stringify({
          access_token: `ya29.fake-access-token-${tokenCounter}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    fcmRequests.push({
      url,
      headers: Object.fromEntries(headers.entries()),
      bodyText,
      json: requestJsonOf(init),
    });
    return options.fcmAnswer?.() ?? new Response(JSON.stringify({ name: "projects/p/messages/1" }));
  };
  return { fetch, tokenRequests, fcmRequests };
};

const alertOf = (overrides: Partial<FcmAlert> = {}): FcmAlert => ({
  token: newFcmToken(),
  bundleId: mobileBundleId,
  title: "Grace in # design",
  subtitle: "Acme",
  body: "Ship it",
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

const withLogs = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const collect = Logger.make((options) => {
      lines.push(JSON.stringify(Logger.formatStructured.log(options)));
    });
    const value = yield* effect.pipe(Effect.provide(Logger.layer([collect])));
    return { value, lines };
  });

const fcmError = (
  status: number,
  grpcStatus: string,
  errorCode?: string,
  headers: Record<string, string> = {},
) =>
  new Response(
    JSON.stringify({
      error: {
        code: status,
        message: "sensitive message that must never appear in logs",
        status: grpcStatus,
        ...(errorCode === undefined
          ? {}
          : {
              details: [
                {
                  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode,
                },
              ],
            }),
      },
    }),
    { status, headers },
  );

describe("the FCM OAuth2 access token", () => {
  it.effect("mints a verified RS256 JWT assertion and exchanges it for a cached access token", () =>
    Effect.gen(function* () {
      const { setUp, publicKey } = yield* makeTestFcmSetUp();
      const google = fakeGoogle();
      const tokens: FcmTokenCache = new Map();
      let nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
      const client = makeFcmClient(setUp, { fetch: google.fetch, now: () => nowMs, tokens });

      assert.deepStrictEqual(yield* client.send(alertOf()), { kind: "sent" });
      assert.strictEqual(google.tokenRequests.length, 1);
      const params = new URLSearchParams(google.tokenRequests[0]?.bodyText ?? "");
      assert.strictEqual(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const assertion = params.get("assertion") ?? "";
      const [header = "", payload = "", signature = ""] = assertion.split(".");
      assert.deepStrictEqual(decodePart(header), { alg: "RS256", typ: "JWT" });
      const iat = Math.floor(nowMs / 1000);
      assert.deepStrictEqual(decodePart(payload), {
        iss: testFcmClientEmail,
        scope: fcmScope,
        aud: fcmTokenEndpoint,
        iat,
        exp: iat + fcmAssertionSeconds,
      });
      const verified = yield* Effect.promise(() =>
        crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          publicKey,
          fromBase64Url(signature),
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      assert.isTrue(verified);
      assert.strictEqual(
        google.fcmRequests[0]?.headers.authorization,
        "Bearer ya29.fake-access-token-1",
      );

      // Reused while before the refresh buffer.
      nowMs += 3600_000 - fcmTokenRefreshBufferMillis - 1000;
      yield* client.send(alertOf());
      assert.strictEqual(google.tokenRequests.length, 1);

      // Refreshed once inside the refresh buffer.
      nowMs += 1000;
      yield* client.send(alertOf());
      assert.strictEqual(google.tokenRequests.length, 2);
      assert.strictEqual(
        google.fcmRequests[2]?.headers.authorization,
        "Bearer ya29.fake-access-token-2",
      );

      // Rotated credentials do not share the cached token.
      const { setUp: rotated } = yield* makeTestFcmSetUp({ projectId: "zeke-other-999" });
      const rotatedClient = makeFcmClient(rotated, {
        fetch: google.fetch,
        now: () => nowMs,
        tokens,
      });
      yield* rotatedClient.send(alertOf());
      assert.strictEqual(google.tokenRequests.length, 3);
      assert.strictEqual(tokens.size, 2);
      for (const key of tokens.keys()) {
        assert.match(key, /^[0-9a-f]{64}$/);
      }
    }),
  );

  it.effect("evicts the cached OAuth token and retries on 401 from FCM", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestFcmSetUp();
      let calls = 0;
      const google = fakeGoogle({
        fcmAnswer: () => {
          calls += 1;
          return calls === 1
            ? fcmError(401, "UNAUTHENTICATED")
            : new Response(JSON.stringify({ name: "projects/p/messages/2" }));
        },
      });
      const tokens: FcmTokenCache = new Map();
      const client = makeFcmClient(setUp, { fetch: google.fetch, tokens });

      assert.deepStrictEqual(yield* client.send(alertOf()), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
      assert.strictEqual(tokens.size, 0);
      assert.deepStrictEqual(yield* client.send(alertOf()), { kind: "sent" });
      assert.strictEqual(google.tokenRequests.length, 2);

      // A stale 401 never evicts a newer token already cached meanwhile.
      const staleTokens: FcmTokenCache = new Map([
        [setUp.fingerprint, { accessToken: "ya29.stale", expiresAtMs: Date.now() + 3600_000 }],
      ]);
      const raceClient = makeFcmClient(setUp, {
        fetch: async () => {
          staleTokens.set(setUp.fingerprint, {
            accessToken: "ya29.fresh",
            expiresAtMs: Date.now() + 3600_000,
          });
          return fcmError(401, "UNAUTHENTICATED");
        },
        tokens: staleTokens,
      });
      assert.deepStrictEqual(yield* raceClient.send(alertOf()), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
      assert.strictEqual(staleTokens.get(setUp.fingerprint)?.accessToken, "ya29.fresh");
    }),
  );

  it.effect("coalesces concurrent cold-start OAuth2 exchanges and passes redirect manual", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestFcmSetUp();
      const redirects: Array<RequestRedirect | undefined> = [];
      let tokenCalls = 0;
      const client = makeFcmClient(setUp, {
        fetch: async (input, init) => {
          redirects.push(init?.redirect);
          const url = requestUrlOf(input);
          if (url === fcmTokenEndpoint) {
            tokenCalls += 1;
            await Promise.resolve();
            return new Response(
              JSON.stringify({ access_token: "ya29.coalesced", expires_in: 3600 }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ name: "projects/p/messages/ok" }));
        },
        tokens: new Map(),
      });
      const outcomes = yield* Effect.forEach(
        [alertOf(), alertOf(), alertOf(), alertOf()],
        (alert) => client.send(alert),
        { concurrency: 4 },
      );
      assert.deepStrictEqual(outcomes, [
        { kind: "sent" },
        { kind: "sent" },
        { kind: "sent" },
        { kind: "sent" },
      ]);
      assert.strictEqual(tokenCalls, 1);
      assert.isTrue(redirects.every((mode) => mode === "manual"));
    }),
  );

  it.effect(
    "retries OAuth2 network/5xx failures and drops OAuth2 4xx failures without leaking secrets",
    () =>
      Effect.gen(function* () {
        const { setUp } = yield* makeTestFcmSetUp();
        const retryClient = makeFcmClient(setUp, {
          fetch: fakeGoogle({
            tokenAnswer: () =>
              new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
                status: 503,
                headers: { "retry-after": "45" },
              }),
          }).fetch,
          tokens: new Map(),
        });
        assert.deepStrictEqual(yield* retryClient.send(alertOf()), {
          kind: "retry",
          retryInSeconds: 45,
        });

        const dropClient = makeFcmClient(setUp, {
          fetch: fakeGoogle({
            tokenAnswer: () =>
              new Response(
                JSON.stringify({
                  error: "invalid_grant",
                  error_description: "SECRET_OAUTH_DETAIL",
                }),
                { status: 400 },
              ),
          }).fetch,
          tokens: new Map(),
        });
        const { value, lines } = yield* withLogs(dropClient.send(alertOf()));
        assert.deepStrictEqual(value, { kind: "drop" });
        assert.notInclude(lines.join("\n"), "SECRET_OAUTH_DETAIL");

        const networkDownClient = makeFcmClient(setUp, {
          fetch: fakeGoogle({
            tokenAnswer: () => Promise.reject(new Error("oauth network down")),
          }).fetch,
          tokens: new Map(),
        });
        assert.deepStrictEqual(yield* networkDownClient.send(alertOf()), {
          kind: "retry",
          retryInSeconds: defaultRetrySeconds,
        });

        const malformedTokenClient = makeFcmClient(setUp, {
          fetch: fakeGoogle({
            tokenAnswer: () => new Response(JSON.stringify({ access_token: "", expires_in: 0 })),
          }).fetch,
          tokens: new Map(),
        });
        assert.deepStrictEqual(yield* malformedTokenClient.send(alertOf()), {
          kind: "retry",
          retryInSeconds: defaultRetrySeconds,
        });
      }),
  );
});

describe("the request to FCM HTTP v1", () => {
  it.effect("sends message and doc payloads with notification, data, and android config", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestFcmSetUp();
      const google = fakeGoogle();
      const client = makeFcmClient(setUp, { fetch: google.fetch, tokens: new Map() });
      const token = newFcmToken();

      yield* client.send(alertOf({ token }));
      yield* client.send(
        alertOf({
          token,
          subtitle: "",
          body: "",
          playSound: false,
          badge: null,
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
      yield* client.send(
        alertOf({
          token,
          title: "Priya commented on Launch plan",
          subtitle: "Acme",
          body: "Looks good",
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
          subtitle: "Acme",
          body: "Anyone with the link can read this doc.",
          collapseId: "doc-link:doc-1",
          target: {
            kind: "doc",
            workspaceId: "workspace-1",
            docId: "doc-1",
            commentId: null,
          },
        }),
      );

      const [first, silent, docComment, docLink] = google.fcmRequests;
      assert.strictEqual(
        first?.url,
        `${fcmApiOrigin}/v1/projects/${testFcmProjectId}/messages:send`,
      );
      assert.deepStrictEqual(first?.json, {
        message: {
          token,
          notification: {
            title: "Grace in # design · Acme",
            body: "Ship it",
          },
          data: {
            workspaceId: "workspace-1",
            channelId: "channel-1",
            messageId: "message-1",
          },
          android: {
            priority: "HIGH",
            collapse_key: "msg:message-1",
            notification: {
              tag: "msg:message-1",
              channel_id: fcmMessagesChannelId,
              default_sound: true,
              notification_count: 3,
            },
          },
        },
      });
      assert.deepStrictEqual(silent?.json, {
        message: {
          token,
          notification: {
            title: "Grace in # design",
          },
          data: {
            workspaceId: "workspace-1",
            channelId: "channel-1",
            messageId: "message-2",
            parentMessageId: "message-1",
          },
          android: {
            priority: "HIGH",
            collapse_key: "react:message-1",
            notification: {
              tag: "react:message-1",
              channel_id: fcmSilentMessagesChannelId,
              default_sound: false,
            },
          },
        },
      });
      assert.deepStrictEqual(docComment?.json, {
        message: {
          token,
          notification: {
            title: "Priya commented on Launch plan · Acme",
            body: "Looks good",
          },
          data: {
            kind: "doc",
            workspaceId: "workspace-1",
            docId: "doc-1",
            commentId: "comment-1",
          },
          android: {
            priority: "HIGH",
            collapse_key: "doc-comment:comment-1",
            notification: {
              tag: "doc-comment:comment-1",
              channel_id: fcmMessagesChannelId,
              default_sound: true,
              notification_count: 3,
            },
          },
        },
      });
      assert.deepStrictEqual(docLink?.json, {
        message: {
          token,
          notification: {
            title: "Priya turned on a public link to Launch plan · Acme",
            body: "Anyone with the link can read this doc.",
          },
          data: {
            kind: "doc",
            workspaceId: "workspace-1",
            docId: "doc-1",
          },
          android: {
            priority: "HIGH",
            collapse_key: "doc-link:doc-1",
            notification: {
              tag: "doc-link:doc-1",
              channel_id: fcmMessagesChannelId,
              default_sound: true,
              notification_count: 3,
            },
          },
        },
      });
    }),
  );

  it.effect("respects configured bundleIds and drops alerts for other bundles", () =>
    Effect.gen(function* () {
      const { setUp } = yield* makeTestFcmSetUp();
      const google = fakeGoogle();
      const client = makeFcmClient(setUp, { fetch: google.fetch, tokens: new Map() });
      assert.deepStrictEqual(client.bundleIds, [mobileBundleId, mobileDevelopmentBundleId]);
      assert.deepStrictEqual(yield* client.send(alertOf({ bundleId: mobileDevelopmentBundleId })), {
        kind: "sent",
      });
      assert.deepStrictEqual(yield* client.send(alertOf({ bundleId: "com.example.other" })), {
        kind: "drop",
      });
      assert.strictEqual(google.fcmRequests.length, 1);
    }),
  );
});

const answerOf = (fcmAnswer: () => Response | Promise<Response>) =>
  Effect.gen(function* () {
    const { setUp } = yield* makeTestFcmSetUp();
    const google = fakeGoogle({ fcmAnswer });
    const client = makeFcmClient(setUp, { fetch: google.fetch, tokens: new Map() });
    const alert = alertOf();
    const { value, lines } = yield* withLogs(client.send(alert));
    const logged = lines.join("\n");
    assert.notInclude(logged, alert.token);
    assert.notInclude(logged, alert.body);
    assert.notInclude(logged, alert.title);
    assert.notInclude(logged, "ya29.fake-access-token");
    assert.notInclude(logged, "sensitive message");
    return value;
  });

describe("what an answer from FCM becomes", () => {
  it.effect("deletes an UNREGISTERED token", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* answerOf(() => fcmError(404, "NOT_FOUND", "UNREGISTERED")), {
        kind: "delete-token",
      });
    }),
  );

  it.effect("retries 429, 5xx, and network errors while honoring Retry-After", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* answerOf(() =>
          fcmError(429, "RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED", { "retry-after": "120" }),
        ),
        { kind: "retry", retryInSeconds: 120 },
      );
      assert.deepStrictEqual(
        yield* answerOf(() =>
          fcmError(503, "UNAVAILABLE", "UNAVAILABLE", { "retry-after": "999999" }),
        ),
        { kind: "retry", retryInSeconds: maxRetrySeconds },
      );
      assert.deepStrictEqual(yield* answerOf(() => fcmError(500, "INTERNAL", "INTERNAL")), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
      assert.deepStrictEqual(yield* answerOf(() => Promise.reject(new Error("network down"))), {
        kind: "retry",
        retryInSeconds: defaultRetrySeconds,
      });
    }),
  );

  it.effect("drops other 4xx refusals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* answerOf(() => fcmError(400, "INVALID_ARGUMENT")), {
        kind: "drop",
      });
      assert.deepStrictEqual(
        yield* answerOf(() => fcmError(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH")),
        {
          kind: "drop",
        },
      );
    }),
  );
});

const setUpWith = (input: {
  readonly projectId?: string;
  readonly clientEmail?: string;
  readonly privateKey?: string;
  readonly bundleId?: string;
}) =>
  fcmSetUpOf({
    projectId: Option.fromUndefinedOr(input.projectId),
    clientEmail: Option.fromUndefinedOr(input.clientEmail),
    privateKey: Option.map(Option.fromUndefinedOr(input.privateKey), Redacted.make),
    bundleId: Option.fromUndefinedOr(input.bundleId),
  });

const refusal = (effect: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
    return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
  });

describe("the FCM credentials at start", () => {
  it.effect("are off when none of the three required values is set, or all blank", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* setUpWith({}));
      assert.isUndefined(yield* setUpWith({ projectId: " ", clientEmail: "", privateKey: "  " }));
      assert.isUndefined(yield* setUpWith({ bundleId: mobileBundleId }));
      const fromConfig = yield* readFcmSetUp.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: {}, preserveEmptyStrings: true }),
        ),
      );
      assert.isUndefined(fromConfig);
    }),
  );

  it.effect("take a key with real or escaped line breaks and default to both app bundle IDs", () =>
    Effect.gen(function* () {
      const { pem } = yield* makeTestFcmKey;
      const both = [mobileBundleId, mobileDevelopmentBundleId];
      const real = yield* setUpWith({
        projectId: testFcmProjectId,
        clientEmail: testFcmClientEmail,
        privateKey: pem,
      });
      assert.deepStrictEqual(real?.bundleIds, both);
      const escaped = yield* setUpWith({
        projectId: ` ${testFcmProjectId} `,
        clientEmail: ` ${testFcmClientEmail} `,
        privateKey: pem.replaceAll("\n", "\\n"),
        bundleId: "com.example.acme",
      });
      assert.deepStrictEqual(escaped?.bundleIds, ["com.example.acme"]);
      assert.strictEqual(escaped?.projectId, testFcmProjectId);
      assert.notStrictEqual(real?.fingerprint, escaped?.fingerprint);

      const fromConfig = yield* readFcmSetUp.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              [fcmProjectIdConfigName]: testFcmProjectId,
              [fcmClientEmailConfigName]: testFcmClientEmail,
              [fcmPrivateKeyConfigName]: pem.replaceAll("\n", "\\n"),
              [fcmBundleIdConfigName]: mobileDevelopmentBundleId,
            },
            preserveEmptyStrings: true,
          }),
        ),
      );
      assert.deepStrictEqual(fromConfig?.bundleIds, [mobileDevelopmentBundleId]);
    }),
  );

  it.effect("refuse to start when partly set or malformed, never logging the key or values", () =>
    Effect.gen(function* () {
      const { pem } = yield* makeTestFcmKey;
      const { pem: ecPem } = yield* makeTestApnsKey;
      const body = pem.split("\n")[1] ?? "";
      const cases = [
        { projectId: testFcmProjectId, clientEmail: testFcmClientEmail },
        { clientEmail: testFcmClientEmail, privateKey: pem },
        { projectId: "BAD/PROJECT", clientEmail: testFcmClientEmail, privateKey: pem },
        { projectId: "short", clientEmail: testFcmClientEmail, privateKey: pem },
        { projectId: testFcmProjectId, clientEmail: "not-an-email", privateKey: pem },
        { projectId: testFcmProjectId, clientEmail: testFcmClientEmail, privateKey: "not a key" },
        {
          projectId: testFcmProjectId,
          clientEmail: testFcmClientEmail,
          privateKey: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
        },
        // EC key is rejected when RS256 is required.
        { projectId: testFcmProjectId, clientEmail: testFcmClientEmail, privateKey: ecPem },
        {
          projectId: testFcmProjectId,
          clientEmail: testFcmClientEmail,
          privateKey: pem,
          bundleId: "no dots",
        },
      ];
      for (const input of cases) {
        const sentence = yield* refusal(setUpWith(input));
        assert.include(sentence, "FCM_");
        assert.notInclude(sentence, body);
        assert.notInclude(sentence, "BAD/PROJECT");
        assert.notInclude(sentence, "not-an-email");
      }
    }),
  );
});
