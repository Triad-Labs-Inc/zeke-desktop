import { assert, describe, it } from "@effect/vitest";
import { type Duration, Effect, Redacted } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { gzipSync } from "node:zlib";
import type { PostHogAnalyticsSetUp } from "../src/analytics/analyticsSetUp.ts";
import {
  forwardedPathOf,
  handleIngestRequest,
  IngestProxy,
  isIngestPath,
  maxIngestBodyBytes,
  maxIngestResponseBytes,
  readCappedBody,
  remoteConfigTokenOf,
} from "../src/analytics/ingestProxy.ts";
import { maxInflatedIngestBytes } from "../src/analytics/ingestToken.ts";

const setUp: PostHogAnalyticsSetUp = {
  projectToken: Redacted.make("phc_testtoken"),
  ingestHost: "https://us.i.posthog.com",
  assetsHost: "https://us-assets.i.posthog.com",
};

/** The smallest body that names our project. */
const ownBody = '{"api_key":"phc_testtoken","event":"x"}';

interface Forwarded {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly redirect: RequestRedirect | undefined;
  readonly body: Uint8Array | undefined;
}

const makeProxy = (
  options: {
    readonly on?: boolean;
    readonly respond?: (signal: AbortSignal | null | undefined) => Promise<Response>;
    readonly timeout?: Duration.Input;
    readonly allowsAddress?: (address: string) => Effect.Effect<boolean>;
  } = {},
) => {
  const forwarded: Array<Forwarded> = [];
  const handler = HttpEffect.toWebHandler(
    handleIngestRequest.pipe(
      Effect.provideService(
        IngestProxy,
        options.on === false
          ? IngestProxy.none
          : {
              setUp,
              ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
              ...(options.allowsAddress === undefined
                ? {}
                : { allowsAddress: options.allowsAddress }),
              fetch: (url, init) => {
                const body = init?.body;
                forwarded.push({
                  url,
                  method: init?.method,
                  headers: Object.fromEntries(new Headers(init?.headers).entries()),
                  redirect: init?.redirect,
                  body: body instanceof Uint8Array ? body : undefined,
                });
                return (
                  options.respond?.(init?.signal) ??
                  Promise.resolve(
                    new Response('{"status":1}', {
                      status: 200,
                      headers: {
                        "content-type": "application/json",
                        "cache-control": "private, max-age=0",
                        "set-cookie": "ph_session=abc; Domain=work.zeke.so",
                        "x-upstream-internal": "yes",
                        "access-control-allow-credentials": "true",
                      },
                    }),
                  )
                );
              },
            },
      ),
    ),
  );
  const send = (path: string, init?: RequestInit) =>
    Effect.promise(() => handler(new Request(`https://work.zeke.so${path}`, init)));
  return { forwarded, send };
};

describe("ingest paths", () => {
  it("knows its own paths and forwards only PostHog's ingestion paths", () => {
    assert.isTrue(isIngestPath("/ingest"));
    assert.isTrue(isIngestPath("/ingest/e/"));
    assert.isFalse(isIngestPath("/ingestion"));
    assert.isFalse(isIngestPath("/api/ingest"));
    for (const path of ["e", "i/v0/e", "s", "batch", "capture", "decide", "flags", "engage"]) {
      assert.strictEqual(forwardedPathOf(`/ingest/${path}`), `/${path}`);
      assert.strictEqual(forwardedPathOf(`/ingest/${path}/`), `/${path}/`);
    }
    for (const path of [
      "/ingest",
      "/ingest/",
      "/ingest/static/array.js",
      "/ingest/api/projects/1",
      "/ingest/e/x",
      "/ingest//e",
      "/ingest/e%2F",
      "/ingest/%2e%2e/api",
      "/ingest/E",
      "/ingest/../api/me",
      "/ingest/i/v1/analytics/events/",
      "/ingest/i/v1/ai/events",
      "/ingest/i/v1/logs",
    ]) {
      assert.isUndefined(forwardedPathOf(path), path);
    }
  });
});

describe("remote config paths", () => {
  it("reads the token of /ingest/array/<token>/config and nothing else", () => {
    assert.strictEqual(remoteConfigTokenOf("/ingest/array/phc_testtoken/config"), "phc_testtoken");
    for (const path of [
      "/ingest/array/phc_testtoken/config.js",
      "/ingest/array/phc_testtoken/config/",
      "/ingest/array/phc_testtoken",
      "/ingest/array//config",
      "/ingest/array/phc_a%2Fb/config",
      "/ingest/array/../config",
      "/array/phc_testtoken/config",
      "/ingest/static/array.js",
    ]) {
      assert.isUndefined(remoteConfigTokenOf(path), path);
    }
  });
});

describe("handleIngestRequest", () => {
  it.effect("answers 404 when analytics is off", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy({ on: false });
      const response = yield* send("/ingest/e/", { method: "POST", body: "{}" });
      assert.strictEqual(response.status, 404);
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("forwards a POST with its body, query and only harmless headers", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const body = new Uint8Array(gzipSync(ownBody));
      const response = yield* send("/ingest/e/?compression=gzip-js&ver=1.2", {
        method: "POST",
        body,
        headers: {
          "content-type": "text/plain",
          "content-encoding": "gzip",
          "user-agent": "Zeke/1.0",
          accept: "*/*",
          cookie: "better-auth.session_token=very-secret",
          authorization: "Bearer very-secret",
          "proxy-authorization": "Basic very-secret",
          "x-zeke-session": "very-secret",
          origin: "null",
        },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded.length, 1);
      const [request] = forwarded;
      assert.strictEqual(request?.url, "https://us.i.posthog.com/e/?compression=gzip-js&ver=1.2");
      assert.strictEqual(request?.method, "POST");
      assert.strictEqual(request?.redirect, "manual");
      assert.deepStrictEqual(request?.headers, {
        "accept-encoding": "identity",
        "content-type": "text/plain",
        "content-encoding": "gzip",
        accept: "*/*",
        "user-agent": "Zeke/1.0",
      });
      assert.deepStrictEqual([...(request?.body ?? [])], [...body]);
      assert.notInclude(JSON.stringify(request?.headers), "very-secret");

      // Only the content type and cache rules come back, never a cookie.
      assert.isNull(response.headers.get("set-cookie"));
      assert.isNull(response.headers.get("x-upstream-internal"));
      assert.isNull(response.headers.get("access-control-allow-credentials"));
      assert.strictEqual(response.headers.get("content-type"), "application/json");
      assert.strictEqual(response.headers.get("cache-control"), "private, max-age=0");
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
      assert.strictEqual(yield* Effect.promise(() => response.text()), '{"status":1}');
    }),
  );

  it.effect("forwards to its own ingestion host only, whatever the request's host", () =>
    Effect.gen(function* () {
      const forwarded: Array<Forwarded> = [];
      const response = yield* Effect.promise(() =>
        HttpEffect.toWebHandler(
          handleIngestRequest.pipe(
            Effect.provideService(IngestProxy, {
              setUp,
              fetch: (url, init) => {
                forwarded.push({
                  url,
                  method: init?.method,
                  headers: {},
                  redirect: init?.redirect,
                  body: undefined,
                });
                return Promise.resolve(new Response("{}", { status: 200 }));
              },
            }),
          ),
        )(
          new Request("http://evil.example:8080/ingest/flags/?v=2", {
            method: "POST",
            body: '{"token":"phc_testtoken"}',
            headers: { host: "evil.example" },
          }),
        ),
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded[0]?.url, "https://us.i.posthog.com/flags/?v=2");
      assert.strictEqual(forwarded[0]?.method, "POST");
    }),
  );

  it.effect("answers 404 for every other path and never calls PostHog", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      for (const path of [
        "/ingest",
        "/ingest/",
        "/ingest/static/array.js",
        "/ingest/api/projects/1/",
        "/ingest/e%2F",
        "/ingest/%2e%2e/api/me",
        "/ingest//e",
        "/ingest/decide/extra",
      ]) {
        const response = yield* send(path, { method: "POST", body: "{}" });
        assert.strictEqual(response.status, 404, path);
      }
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("allows only POST and OPTIONS, which is all our apps send", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const response = yield* send("/ingest/e/?token=phc_testtoken", {
          method,
          ...(method === "GET" ? {} : { body: ownBody }),
        });
        assert.strictEqual(response.status, 405, method);
        assert.strictEqual(response.headers.get("allow"), "POST, OPTIONS");
      }
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("answers a preflight without credentials", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const response = yield* send("/ingest/e/", {
        method: "OPTIONS",
        headers: {
          origin: "null",
          "access-control-request-method": "POST",
          "access-control-request-headers": "Content-Type, Authorization, X-Custom",
        },
      });
      assert.strictEqual(response.status, 204);
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
      assert.strictEqual(response.headers.get("access-control-allow-methods"), "POST, OPTIONS");
      assert.strictEqual(response.headers.get("access-control-allow-headers"), "content-type");
      assert.isNull(response.headers.get("access-control-allow-credentials"));
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("refuses a body over the cap, declared or streamed", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const streamed = yield* send("/ingest/s/", {
        method: "POST",
        body: new Uint8Array(maxIngestBodyBytes + 1),
      });
      assert.strictEqual(streamed.status, 413);

      const declared = yield* send("/ingest/batch/", {
        method: "POST",
        body: "{}",
        headers: { "content-length": String(maxIngestBodyBytes + 1) },
      });
      assert.strictEqual(declared.status, 413);
      assert.strictEqual(forwarded.length, 0);

      const atCap = yield* send("/ingest/s/", {
        method: "POST",
        body: ownBody.padEnd(maxIngestBodyBytes, " "),
      });
      assert.strictEqual(atCap.status, 200);
      assert.strictEqual(forwarded[0]?.body?.byteLength, maxIngestBodyBytes);
    }),
  );

  it.effect("answers 502 when PostHog redirects or cannot be reached", () =>
    Effect.gen(function* () {
      for (const respond of [
        () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }),
          ),
        () => Promise.reject(new Error("network down")),
      ]) {
        const { send } = makeProxy({ respond });
        const response = yield* send("/ingest/e/", { method: "POST", body: ownBody });
        assert.strictEqual(response.status, 502);
        assert.isNull(response.headers.get("location"));
      }
    }),
  );

  it.effect("asks PostHog for identity encoding and strips content-encoding on replies", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy({
        respond: () =>
          Promise.resolve(
            new Response('{"sessionRecording":true}', {
              status: 200,
              headers: {
                "content-type": "application/json",
                "content-encoding": "gzip",
              },
            }),
          ),
      });
      const response = yield* send("/ingest/array/phc_testtoken/config", {
        method: "GET",
        headers: { "accept-encoding": "gzip, deflate, br" },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded[0]?.headers["accept-encoding"], "identity");
      assert.isNull(response.headers.get("content-encoding"));
      assert.strictEqual(yield* Effect.promise(() => response.text()), '{"sessionRecording":true}');
    }),
  );

  it.effect("passes PostHog's own status through", () =>
    Effect.gen(function* () {
      const { send } = makeProxy({
        respond: () => Promise.resolve(new Response("bad", { status: 400 })),
      });
      const response = yield* send("/ingest/e/", { method: "POST", body: ownBody });
      assert.strictEqual(response.status, 400);
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
    }),
  );

  it.effect("forwards our own project's remote config to PostHog's assets host", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const response = yield* send("/ingest/array/phc_testtoken/config?ignored=1", {
        headers: {
          accept: "application/json",
          cookie: "better-auth.session_token=very-secret",
          authorization: "Bearer very-secret",
        },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded.length, 1);
      const [request] = forwarded;
      assert.strictEqual(
        request?.url,
        "https://us-assets.i.posthog.com/array/phc_testtoken/config",
      );
      assert.strictEqual(request?.method, "GET");
      assert.strictEqual(request?.redirect, "manual");
      assert.isUndefined(request?.body);
      assert.deepStrictEqual(request?.headers, {
        accept: "application/json",
        "accept-encoding": "identity",
      });
      assert.isNull(response.headers.get("set-cookie"));
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*");
      assert.strictEqual(response.headers.get("content-type"), "application/json");
    }),
  );

  it.effect("answers a remote config preflight for GET only", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const preflight = yield* send("/ingest/array/phc_testtoken/config", {
        method: "OPTIONS",
        headers: { origin: "null", "access-control-request-method": "GET" },
      });
      assert.strictEqual(preflight.status, 204);
      assert.strictEqual(preflight.headers.get("access-control-allow-methods"), "GET, OPTIONS");

      const post = yield* send("/ingest/array/phc_testtoken/config", {
        method: "POST",
        body: "{}",
      });
      assert.strictEqual(post.status, 405);
      assert.strictEqual(post.headers.get("allow"), "GET, OPTIONS");
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("never proxies another project's config, its script or PostHog's static files", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      for (const path of [
        "/ingest/array/phc_someoneelse/config",
        "/ingest/array/phc_testtoken/config.js",
        "/ingest/array/phc_testtoken/config/",
        "/ingest/array/PHC_TESTTOKEN/config",
        "/ingest/static/array.js",
        "/ingest/static/recorder.js",
      ]) {
        for (const method of ["GET", "OPTIONS"]) {
          const response = yield* send(path, { method });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("answers 504 when PostHog does not answer in time, and aborts the request", () =>
    Effect.gen(function* () {
      let aborted = false;
      const { forwarded, send } = makeProxy({
        timeout: "20 millis",
        respond: (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      });
      const responses = [
        yield* send("/ingest/array/phc_testtoken/config"),
        yield* send("/ingest/flags/?v=2", { method: "POST", body: ownBody }),
      ];
      for (const response of responses) {
        assert.strictEqual(response.status, 504);
        assert.strictEqual(response.headers.get("cache-control"), "no-store");
      }
      assert.strictEqual(forwarded.length, 2);
      assert.isTrue(aborted);
    }),
  );

  it.effect("answers 504 when PostHog answers 200 and then stalls mid-body", () =>
    Effect.gen(function* () {
      let aborted = false;
      let cancelled = false;
      const { send } = makeProxy({
        timeout: "20 millis",
        respond: (signal) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
          });
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => controller.enqueue(new TextEncoder().encode('{"status":')),
                // Never enqueues again and never closes.
                cancel: () => {
                  cancelled = true;
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        },
      });
      const response = yield* send("/ingest/e/", { method: "POST", body: ownBody });
      assert.strictEqual(response.status, 504);
      assert.isTrue(aborted, "the request to PostHog is aborted");
      assert.isTrue(cancelled, "its body is let go");
    }),
  );

  it.effect("answers 502 when PostHog's answer breaks off or is oversized", () =>
    Effect.gen(function* () {
      for (const body of [
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.error(new Error("connection reset")),
        }),
        new Uint8Array(maxIngestResponseBytes + 1),
      ]) {
        const { send } = makeProxy({ respond: () => Promise.resolve(new Response(body)) });
        const response = yield* send("/ingest/e/", { method: "POST", body: ownBody });
        assert.strictEqual(response.status, 502);
      }
    }),
  );

  it.effect("relays only for our own project, on every path", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      for (const path of ["e", "i/v0/e", "s", "batch", "capture", "decide", "flags", "engage"]) {
        for (const body of ['{"api_key":"phc_someoneelse","event":"x"}', '{"event":"x"}']) {
          const response = yield* send(`/ingest/${path}/`, { method: "POST", body });
          assert.strictEqual(response.status, 403, path);
        }
      }
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("checks a body the way PostHog is told to read it", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const theirs = encodeURIComponent(btoa('{"api_key":"phc_someoneelse","event":"x"}'));
      const form = "application/x-www-form-urlencoded";
      const smuggled = `{"api_key":"phc_testtoken","x":"&data=${theirs}&y="}`;
      for (const [path, type, body] of [
        ["/ingest/e/?compression=base64", form, smuggled],
        ["/ingest/e/", form, smuggled],
        ["/ingest/e/", "multipart/form-data; boundary=x", ownBody],
        ["/ingest/e/?compression=lz64", "text/plain", ownBody],
      ] as const) {
        const response = yield* send(path, {
          method: "POST",
          body,
          headers: { "content-type": type },
        });
        assert.strictEqual(response.status, 403, `${path} ${type}`);
      }
      assert.strictEqual(forwarded.length, 0);

      // PostHog gets the type the check went by, and no parameter besides.
      const response = yield* send("/ingest/flags/", {
        method: "POST",
        body: ownBody,
        headers: { "content-type": `Application/JSON; x="${form}"` },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded[0]?.headers["content-type"], "application/json");
    }),
  );

  it.effect("refuses a body that inflates past the cap", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const bomb = new Uint8Array(gzipSync(ownBody.padEnd(maxInflatedIngestBytes + 1, " ")));
      assert.isBelow(bomb.byteLength, 100_000);
      const response = yield* send("/ingest/s/", { method: "POST", body: bomb });
      assert.strictEqual(response.status, 413);
      assert.strictEqual(forwarded.length, 0);
    }),
  );

  it.effect("sends capture v1, the mobile SDK's events, with our own token set anew", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      const path = "/ingest/i/v1/analytics/events";
      const headers = {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "posthog-sdk-info": "posthog-react-native/5.5.0",
        "posthog-attempt": "1",
        "posthog-request-id": "request-1",
        "posthog-request-timestamp": "2026-12-22T00:00:00.000Z",
        cookie: "better-auth.session_token=very-secret",
      };
      const body = new Uint8Array(gzipSync('{"created_at":"","batch":[]}'));
      for (const authorization of [undefined, "Bearer phc_someoneelse", "Bearer very-secret"]) {
        const refused = yield* send(path, {
          method: "POST",
          body,
          headers: { ...headers, ...(authorization === undefined ? {} : { authorization }) },
        });
        assert.strictEqual(refused.status, 403);
      }
      assert.strictEqual(forwarded.length, 0);

      const response = yield* send(`${path}?token=phc_someoneelse`, {
        method: "POST",
        body,
        headers: { ...headers, authorization: "Bearer phc_testtoken" },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded[0]?.url, "https://us.i.posthog.com/i/v1/analytics/events");
      const { cookie: _cookie, ...sent } = headers;
      assert.deepStrictEqual(forwarded[0]?.headers, {
        ...sent,
        "accept-encoding": "identity",
        authorization: "Bearer phc_testtoken",
      });
    }),
  );

  it.effect("refuses an address that sends too much, before reading its body", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const { forwarded, send } = makeProxy({
        allowsAddress: (address) =>
          Effect.sync(() => {
            asked.push(address);
            return address !== "203.0.113.9";
          }),
      });
      const from = (address: string) =>
        send("/ingest/e/", {
          method: "POST",
          body: ownBody,
          headers: { "cf-connecting-ip": address },
        });
      const refused = yield* from("203.0.113.9");
      assert.strictEqual(refused.status, 429);
      assert.strictEqual(refused.headers.get("retry-after"), "60");
      assert.strictEqual((yield* from("203.0.113.10")).status, 200);
      assert.deepStrictEqual(asked, ["203.0.113.9", "203.0.113.10"]);
      assert.strictEqual(forwarded.length, 1);
      assert.notInclude(JSON.stringify(forwarded[0]?.headers), "203.0.113.10");
    }),
  );
});

/** A body that sends one piece and then stalls. */
const stalling = () => {
  const seen = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode("half")),
    cancel: () => {
      seen.cancelled = true;
    },
  });
  return { body, seen };
};
const failureOf = (reading: Promise<unknown>) =>
  Effect.promise(() =>
    reading.then(
      () => undefined,
      (error: unknown) => error,
    ),
  );

describe("readCappedBody", () => {
  it.effect("rejects, and lets the body go, when the signal aborted before or while reading", () =>
    Effect.gen(function* () {
      const reason = new Error("too late");
      const before = stalling();
      const early = readCappedBody(before.body, 100, AbortSignal.abort(reason));
      assert.strictEqual(yield* failureOf(early), reason);
      assert.isTrue(before.seen.cancelled);
      assert.isFalse(before.body.locked);

      const during = stalling();
      const controller = new AbortController();
      const reading = failureOf(readCappedBody(during.body, 100, controller.signal));
      const failed = yield* Effect.all(
        [reading, Effect.sync(() => setTimeout(() => controller.abort(reason), 1))],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(failed[0], reason, "never half a body");
      assert.isTrue(during.seen.cancelled);
      assert.isFalse(during.body.locked);
    }),
  );

  it.effect("leaves nothing behind once it is done", () =>
    Effect.gen(function* () {
      const { signal } = new AbortController();
      const listeners = new Set<unknown>();
      const add = signal.addEventListener.bind(signal);
      const remove = signal.removeEventListener.bind(signal);
      signal.addEventListener = (type: string, listener: EventListener) => {
        listeners.add(listener);
        add(type, listener);
      };
      signal.removeEventListener = (type: string, listener: EventListener) => {
        listeners.delete(listener);
        remove(type, listener);
      };
      for (const [limit, kind] of [
        [100, "ok"],
        [2, "too-large"],
      ] as const) {
        const { body } = new Response("whole");
        assert.isNotNull(body);
        const read = yield* Effect.promise(() => readCappedBody(body, limit, signal));
        assert.strictEqual(read.kind, kind);
        assert.isFalse(body?.locked);
        assert.strictEqual(listeners.size, 0);
      }
    }),
  );
});
