import { assert, describe, it } from "@effect/vitest";
import { type Duration, Effect, Redacted } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import type { PostHogAnalyticsSetUp } from "../src/analytics/analyticsSetUp.ts";
import {
  forwardedPathOf,
  handleIngestRequest,
  IngestProxy,
  isIngestPath,
  maxIngestBodyBytes,
  remoteConfigTokenOf,
} from "../src/analytics/ingestProxy.ts";

const setUp: PostHogAnalyticsSetUp = {
  projectToken: Redacted.make("phc_testtoken"),
  ingestHost: "https://us.i.posthog.com",
  assetsHost: "https://us-assets.i.posthog.com",
};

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
      const body = new TextEncoder().encode('{"event":"x"}');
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

  it.effect("forwards a GET with no body, to its own ingestion host only", () =>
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
            headers: { host: "evil.example" },
          }),
        ),
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(forwarded[0]?.url, "https://us.i.posthog.com/flags/?v=2");
      assert.strictEqual(forwarded[0]?.method, "GET");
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

  it.effect("allows only GET, POST and OPTIONS", () =>
    Effect.gen(function* () {
      const { forwarded, send } = makeProxy();
      for (const method of ["PUT", "DELETE", "PATCH"]) {
        const response = yield* send("/ingest/e/", { method, body: "{}" });
        assert.strictEqual(response.status, 405, method);
        assert.strictEqual(response.headers.get("allow"), "GET, POST, OPTIONS");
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
      assert.strictEqual(
        response.headers.get("access-control-allow-methods"),
        "GET, POST, OPTIONS",
      );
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
        body: new Uint8Array(maxIngestBodyBytes),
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
        const response = yield* send("/ingest/e/", { method: "POST", body: "{}" });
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
      const response = yield* send("/ingest/e/", { method: "POST", body: "{}" });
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
      for (const path of ["/ingest/array/phc_testtoken/config", "/ingest/flags/?v=2"]) {
        const response = yield* send(path);
        assert.strictEqual(response.status, 504, path);
        assert.strictEqual(response.headers.get("cache-control"), "no-store");
      }
      assert.strictEqual(forwarded.length, 2);
      assert.isTrue(aborted);
    }),
  );
});
