import { postHogIngestPathPrefix } from "@zeke/shared/analyticsEvents";
import { Context, Duration, Effect, Option, Redacted, Result } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as ServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { PostHogAnalyticsSetUp } from "./analyticsSetUp.ts";
import { checkIngestToken, isOwnBearer, mediaTypeOf } from "./ingestToken.ts";
import type { AnalyticsFetch } from "./postHogAnalytics.ts";

/**
 * `/ingest/*`: a reverse proxy to PostHog's ingestion host, so the desktop
 * and mobile apps send product analytics, error tracking and session
 * replays through the server's own origin, which ad blockers and strict
 * networks leave alone.
 *
 * It is matched before anything asks `Auth` and never reads a session. It
 * forwards only PostHog's ingestion and flag paths, only a short list of
 * harmless request headers (never `cookie` or the caller's `authorization`,
 * so a session of this origin can never reach PostHog) and only the content
 * type and cache rules of the answer (never `set-cookie`). Without
 * `POSTHOG_PROJECT_TOKEN` (`analyticsSetUp.ts`) every path here is 404.
 *
 * It relays for our own project alone: every body must name our token and
 * no other (`ingestToken.ts`), or the answer is 403. The token is public, so
 * `allowsAddress` also limits how much one address may send.
 *
 * It also serves our own project's remote config (`GET /array/<token>/config`,
 * from PostHog's assets host). The apps never load PostHog's scripts
 * (`disable_external_dependency_loading`), but session replay and error
 * tracking only start once this JSON says they are on. Any other token, the
 * `config.js` script and `/static/*` stay 404, so this never proxies another
 * PostHog project.
 */

/** PostHog's ingestion paths whose body names the project, after `/ingest`. */
const forwardedPaths: ReadonlySet<string> = new Set(
  ["/e", "/i/v0/e", "/s", "/batch", "/capture", "/decide", "/flags", "/engage"].flatMap((path) => [
    path,
    `${path}/`,
  ]),
);

/**
 * PostHog's capture v1, which `posthog-react-native` sends its events to:
 * the project is named by `Authorization: Bearer <project token>`, and
 * nowhere in the body.
 */
const captureV1Path = "/i/v1/analytics/events";

/** Request headers PostHog needs to read a body; every other header stays here. */
const forwardedRequestHeaders = [
  "content-type",
  "content-encoding",
  "accept",
  "user-agent",
] as const;

/** What capture v1 needs besides: which SDK sent it, and which attempt of which request it is. */
const captureV1Headers = [
  "posthog-sdk-info",
  "posthog-attempt",
  "posthog-request-id",
  "posthog-request-timestamp",
] as const;

/** Answer headers passed back; `set-cookie`, `content-encoding` and the rest stay upstream. */
const forwardedResponseHeaders = ["content-type", "cache-control"] as const;

const ingestMethods = "POST, OPTIONS";
const remoteConfigMethods = "GET, OPTIONS";

/** Session replay batches are the largest bodies PostHog takes. */
export const maxIngestBodyBytes = 10 * 1024 * 1024;

/** PostHog's own answers (remote config, flags, ack JSON) are small; cap them too. */
export const maxIngestResponseBytes = 2 * 1024 * 1024;

const defaultUpstreamTimeout = Duration.seconds(10);

/**
 * No credentials ever cross this proxy, so any origin may call it: the
 * desktop app (`file://`, which sends `Origin: null`), the mobile app and
 * the server's own pages. `Access-Control-Allow-Credentials` is never sent.
 */
const corsHeaders = { "access-control-allow-origin": "*" } as const;

export interface IngestProxyService {
  /** `undefined` when analytics is off: every `/ingest` path answers 404. */
  readonly setUp: PostHogAnalyticsSetUp | undefined;
  readonly fetch: AnalyticsFetch;
  /** How long PostHog may take to answer in full; 10 seconds unless a test says otherwise. */
  readonly timeout?: Duration.Input;
  /**
   * Whether a network address may send now (`Server.ts` gives it Cloudflare's
   * rate limit). The address is only counted: never logged or forwarded.
   */
  readonly allowsAddress?: (address: string) => Effect.Effect<boolean>;
}

const none: IngestProxyService = {
  setUp: undefined,
  fetch: () => Promise.reject(new Error("The ingest proxy is off.")),
};

/** The proxy's set-up; off unless `Server.ts` provides one. */
export const IngestProxy = Object.assign(
  Context.Reference<IngestProxyService>("@zeke/server/IngestProxy", {
    defaultValue: () => none,
  }),
  { none },
);

/** Whether a path belongs to the proxy (`/ingest` or below it). */
export const isIngestPath = (pathname: string): boolean =>
  pathname === postHogIngestPathPrefix || pathname.startsWith(`${postHogIngestPathPrefix}/`);

/**
 * The PostHog path a proxy path forwards to, or `undefined` when it is not
 * one we forward. Exact matches only: encoded slashes, `..`, doubled
 * slashes and `/static/*` all miss.
 */
export const forwardedPathOf = (pathname: string): string | undefined => {
  if (!pathname.startsWith(`${postHogIngestPathPrefix}/`)) {
    return undefined;
  }
  const rest = pathname.slice(postHogIngestPathPrefix.length);
  return forwardedPaths.has(rest) || rest === captureV1Path ? rest : undefined;
};

const remoteConfigPattern = /^\/array\/([A-Za-z0-9_-]+)\/config$/;

/**
 * The project token of a remote config path (`/ingest/array/<token>/config`),
 * or `undefined` for any other path. The caller still checks the token is ours.
 */
export const remoteConfigTokenOf = (pathname: string): string | undefined => {
  if (!pathname.startsWith(`${postHogIngestPathPrefix}/`)) {
    return undefined;
  }
  return remoteConfigPattern.exec(pathname.slice(postHogIngestPathPrefix.length))?.[1];
};

interface Target {
  /** Where the project is named: in the body, in `Authorization`, or in the path (checked already). */
  readonly kind: "ingest" | "capture-v1" | "remote-config";
  readonly url: string;
  readonly methods: string;
}

/** Where a proxy path goes, built only from our own PostHog origins, never the request's host. */
const targetOf = (setUp: PostHogAnalyticsSetUp, url: URL): Target | undefined => {
  const path = forwardedPathOf(url.pathname);
  if (path === captureV1Path) {
    return { kind: "capture-v1", url: `${setUp.ingestHost}${path}`, methods: ingestMethods };
  }
  if (path !== undefined) {
    return {
      kind: "ingest",
      url: `${setUp.ingestHost}${path}${url.search}`,
      methods: ingestMethods,
    };
  }
  const token = remoteConfigTokenOf(url.pathname);
  if (token !== undefined && token === Redacted.value(setUp.projectToken)) {
    // The config needs no query: PostHog answers the same JSON for any.
    return {
      kind: "remote-config",
      url: `${setUp.assetsHost}/array/${token}/config`,
      methods: remoteConfigMethods,
    };
  }
  return undefined;
};

const notFound = () =>
  HttpServerResponse.text("Not found", {
    status: 404,
    headers: { "cache-control": "no-store" },
  });

const plainStatus = (status: number, text: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(text, {
    status,
    headers: { ...corsHeaders, "cache-control": "no-store", ...headers },
  });

type BodyRead =
  | { readonly kind: "ok"; readonly bytes: Uint8Array<ArrayBuffer> | undefined }
  | { readonly kind: "too-large" };

/**
 * Reads a stream's body, stopping as soon as it passes `limit` bytes. Rejects
 * once `signal` aborts: a body cut short is never taken for a whole one.
 */
export const readCappedBody = async (
  body: ReadableStream<Uint8Array> | null,
  limit: number = maxIngestBodyBytes,
  signal?: AbortSignal,
): Promise<BodyRead> => {
  if (body === null) {
    return { kind: "ok", bytes: undefined };
  }
  const throwIfAborted = () => {
    if (signal?.aborted === true) {
      throw signal.reason ?? new Error("Aborted");
    }
  };
  if (signal?.aborted === true) {
    await body.cancel().catch(() => {});
    throwIfAborted();
  }
  const reader = body.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // Cancelling ends the pending read as if the body were done.
      throwIfAborted();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return { kind: "too-large" };
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
};

/** `OPTIONS`: answers a browser's preflight for the methods and headers we forward. */
const preflight = (requested: string | undefined, methods: string) => {
  const asked = (requested ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name): name is (typeof forwardedRequestHeaders)[number] =>
      (forwardedRequestHeaders as ReadonlyArray<string>).includes(name),
    );
  return HttpServerResponse.empty({
    status: 204,
    headers: {
      ...corsHeaders,
      "access-control-allow-methods": methods,
      "access-control-allow-headers": (asked.length > 0
        ? asked
        : ["content-type", "content-encoding"]
      ).join(", "),
      "access-control-max-age": "86400",
      "cache-control": "no-store",
    },
  });
};

/** Handles every `/ingest` path (see {@link isIngestPath}). */
export const handleIngestRequest = Effect.gen(function* () {
  const proxy = yield* IngestProxy;
  if (proxy.setUp === undefined) {
    return notFound();
  }
  const request = yield* HttpServerRequest;
  const url = new URL(request.originalUrl);
  const target = targetOf(proxy.setUp, url);
  if (target === undefined) {
    return notFound();
  }
  const method = request.method;
  if (method === "OPTIONS") {
    return preflight(request.headers["access-control-request-headers"], target.methods);
  }
  if (method !== (target.kind === "remote-config" ? "GET" : "POST")) {
    return plainStatus(405, "Method not allowed", { allow: target.methods });
  }
  if (proxy.allowsAddress !== undefined) {
    const address = request.headers["cf-connecting-ip"] ?? "unknown";
    if (!(yield* proxy.allowsAddress(address))) {
      return plainStatus(429, "Too many requests", { "retry-after": "60" });
    }
  }
  const projectToken = Redacted.value(proxy.setUp.projectToken);
  if (
    target.kind === "capture-v1" &&
    !isOwnBearer(request.headers["authorization"], projectToken)
  ) {
    return plainStatus(403, "Forbidden");
  }

  const declared = request.headers["content-length"];
  if (
    declared !== undefined &&
    /^[0-9]+$/.test(declared) &&
    Number(declared) > maxIngestBodyBytes
  ) {
    return plainStatus(413, "Payload too large");
  }

  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    const web = yield* ServerRequest.toWeb(request).pipe(Effect.option);
    const read = yield* Effect.tryPromise(() =>
      readCappedBody(Option.match(web, { onNone: () => null, onSome: (value) => value.body })),
    ).pipe(Effect.option);
    if (Option.isNone(read)) {
      return plainStatus(400, "Bad request");
    }
    if (read.value.kind === "too-large") {
      return plainStatus(413, "Payload too large");
    }
    bytes = read.value.bytes;
  }
  if (target.kind === "ingest") {
    const body = bytes;
    const check = yield* Effect.promise(() =>
      checkIngestToken(
        {
          query: url.searchParams,
          contentType: request.headers["content-type"],
          contentEncoding: request.headers["content-encoding"],
          body,
        },
        projectToken,
      ),
    );
    if (check !== "ours") {
      return check === "too-large"
        ? plainStatus(413, "Payload too large")
        : plainStatus(403, "Forbidden");
    }
  }

  // Ask PostHog for uncompressed responses so we never pass raw gzip/Brotli
  // bytes back without `content-encoding` (Cloudflare Workers can stream
  // compressed bytes unchanged if `response.body` is forwarded directly).
  const headers: Record<string, string> = { "accept-encoding": "identity" };
  for (const name of forwardedRequestHeaders) {
    const value = request.headers[name];
    if (value !== undefined) {
      headers[name] = value;
    }
  }
  if (target.kind === "ingest" && headers["content-type"] !== undefined) {
    // Exactly the type the check went by: parameters could make PostHog read another.
    headers["content-type"] = mediaTypeOf(headers["content-type"]);
  }
  if (target.kind === "capture-v1") {
    for (const name of captureV1Headers) {
      const value = request.headers[name];
      if (value !== undefined) {
        headers[name] = value;
      }
    }
    // Set anew from our own token, never copied from the request.
    headers["authorization"] = `Bearer ${projectToken}`;
  }
  const fetchFn = proxy.fetch;

  // One deadline for the whole answer: PostHog may send its headers and then
  // stall. Passing it interrupts this, which aborts `signal`, and with it
  // both the request and the body still being read.
  const upstream = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchFn(target.url, {
        method,
        headers,
        ...(bytes === undefined ? {} : { body: bytes }),
        redirect: "manual",
        signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        return undefined;
      }
      // Read here so Fetch decodes any compression even if PostHog ignored
      // `accept-encoding: identity`, matching the omitted `content-encoding`
      // header on our answer.
      const read = await readCappedBody(response.body, maxIngestResponseBytes, signal);
      return read.kind === "ok" ? { response, bytes: read.bytes } : undefined;
    },
    catch: () => "unreachable" as const,
  }).pipe(
    Effect.timeoutOrElse({
      duration: proxy.timeout ?? defaultUpstreamTimeout,
      orElse: () => Effect.fail("timeout" as const),
    }),
    Effect.result,
  );
  if (Result.isFailure(upstream)) {
    if (upstream.failure === "timeout") {
      yield* Effect.logWarning("The PostHog ingest proxy timed out waiting for PostHog.");
      return plainStatus(504, "Gateway timeout");
    }
    yield* Effect.logWarning("The PostHog ingest proxy could not reach PostHog.");
    return plainStatus(502, "Bad gateway");
  }
  if (upstream.success === undefined) {
    yield* Effect.logWarning("The PostHog ingest proxy received a redirect or an oversized reply.");
    return plainStatus(502, "Bad gateway");
  }
  const { response, bytes: responseBytes } = upstream.success;

  const answerHeaders: Record<string, string> = { ...corsHeaders };
  for (const name of forwardedResponseHeaders) {
    const value = response.headers.get(name);
    if (value !== null) {
      answerHeaders[name] = value;
    }
  }
  if (answerHeaders["cache-control"] === undefined) {
    answerHeaders["cache-control"] = "no-store";
  }
  if (responseBytes === undefined) {
    return HttpServerResponse.empty({
      status: response.status,
      headers: answerHeaders,
    });
  }
  return HttpServerResponse.uint8Array(responseBytes, {
    status: response.status,
    headers: answerHeaders,
  });
});
