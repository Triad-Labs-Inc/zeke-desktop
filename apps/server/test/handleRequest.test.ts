import { assert, describe, it } from "@effect/vitest";
import { type DatabaseStatus, HealthReport, SignInUnavailable } from "@zeke/shared";
import { Effect, Schema } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { Downloads } from "../src/Downloads.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { Messages } from "../src/Messages.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { fakeSignedInAuth as fakeAvailableAuth } from "./testBetterAuth.ts";

/**
 * The Worker's handler with a database that always reports `status`, and
 * sign-in as `auth` (unavailable unless given).
 */
const makeFetchWorker = (status: DatabaseStatus, auth: Auth["Service"] = Auth.unavailable) =>
  HttpEffect.toWebHandler(
    handleRequest.pipe(
      Effect.provideService(DatabaseHealth, DatabaseHealth.of({ check: Effect.succeed(status) })),
      Effect.provideService(Auth, auth),
      Effect.provideService(Workspaces, Workspaces.unavailable),
      Effect.provideService(Members, Members.unavailable),
      Effect.provideService(Invites, Invites.unavailable),
      Effect.provideService(Channels, Channels.unavailable),
      Effect.provideService(Conversations, Conversations.unavailable),
      Effect.provideService(Messages, Messages.unavailable),
      Effect.provideService(RoutingNotes, RoutingNotes.unavailable),
      Effect.provideService(Rooms, Rooms.unavailable),
      Effect.provideService(Downloads, Downloads.unavailable),
    ),
  );

const fetchFrom = (auth: Auth["Service"], path: string, init?: RequestInit) =>
  Effect.promise(() =>
    makeFetchWorker("ok", auth)(new Request(`https://server.example${path}`, init)),
  );

const fetchHealthReport = Effect.fn(function* (status: DatabaseStatus) {
  const response = yield* Effect.promise(() =>
    makeFetchWorker(status)(new Request("https://server.example/health")),
  );
  // The body carries the database status, so the HTTP status is always 200.
  assert.strictEqual(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);

  const body: unknown = yield* Effect.promise(() => response.json());
  return yield* Schema.decodeUnknownEffect(HealthReport)(body);
});

describe("handleRequest", () => {
  it.effect("answers GET /health with a HealthReport from the server", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("ok");
      assert.strictEqual(report.service, "server");
      assert.strictEqual(report.status, "ok");
      assert.strictEqual(report.database, "ok");
    }),
  );

  it.effect("reports an unreachable database with a 200", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("unreachable");
      assert.strictEqual(report.database, "unreachable");
    }),
  );

  it.effect("reports a server without a database with a 200", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("none");
      assert.strictEqual(report.database, "none");
    }),
  );

  it.effect("answers any other path with 404", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/nope");
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("answers a POST to /health with 404", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/health", { method: "POST" });
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("hands every method under /api/auth/ to Auth", () =>
    Effect.gen(function* () {
      for (const method of ["GET", "POST"]) {
        const response = yield* fetchFrom(fakeAvailableAuth, "/api/auth/anything", { method });
        assert.strictEqual(yield* Effect.promise(() => response.text()), "Better Auth");
      }
      // A path that only starts with the same letters is not Better Auth's.
      const lookalike = yield* fetchFrom(fakeAvailableAuth, "/api/authx");
      assert.strictEqual(lookalike.status, 404);
    }),
  );
});

const expectUnavailable = (response: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, 503);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body: unknown = yield* Effect.promise(() => response.json());
    yield* Schema.decodeUnknownEffect(SignInUnavailable)(body);
  });

describe("a server without sign-in (Auth.unavailable)", () => {
  it.effect("answers /api/auth/* with 503 JSON", () =>
    Effect.gen(function* () {
      yield* expectUnavailable(yield* fetchFrom(Auth.unavailable, "/api/auth/get-session"));
      yield* expectUnavailable(
        yield* fetchFrom(Auth.unavailable, "/api/auth/sign-in/social", {
          method: "POST",
          body: JSON.stringify({ provider: "google" }),
        }),
      );
    }),
  );

  it.effect("answers /api/me with 503 JSON", () =>
    Effect.gen(function* () {
      yield* expectUnavailable(yield* fetchFrom(Auth.unavailable, "/api/me"));
    }),
  );

  it.effect("serves a sign-in page that says sign-in is unavailable, with no button", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(Auth.unavailable, "/sign-in");
      assert.strictEqual(response.status, 200);
      const html = yield* Effect.promise(() => response.text());
      assert.include(html, "Sign-in is not available on this server.");
      assert.notInclude(html, "Continue with Google");
      assert.notInclude(html, "<script");
    }),
  );
});

const expectSecurityHeaders = (response: Response) => {
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.include(csp, "default-src 'none'");
  assert.include(csp, "script-src 'self'");
  assert.include(csp, "style-src 'self'");
  assert.include(csp, "frame-ancestors 'none'");
  assert.notInclude(csp, "unsafe-inline");
  assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
  assert.strictEqual(response.headers.get("referrer-policy"), "no-referrer");
  assert.strictEqual(response.headers.get("cache-control"), "no-store");
};

describe("the sign-in page", () => {
  it.effect("serves the page with the security headers and no inline script or style", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/sign-in?client_id=electron");
      assert.strictEqual(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
      expectSecurityHeaders(response);

      const html = yield* Effect.promise(() => response.text());
      assert.include(html, "<title>Sign in to Zeke</title>");
      assert.include(html, "Continue with Google");
      assert.include(html, "The app did not open?");
      assert.include(html, 'aria-live="polite"');
      assert.include(html, '<script type="module" src="/sign-in/script.js"></script>');
      assert.include(html, '<link rel="stylesheet" href="/sign-in/style.css" />');
      // The only script tag loads a file, and no element carries a style.
      assert.strictEqual(html.split("<script").length - 1, 1);
      assert.notInclude(html, "<style");
      assert.notInclude(html, "style=");
      // Nothing from the address is written into the page.
      assert.notInclude(html, "electron");
    }),
  );

  it.effect("serves its script and stylesheet with their types and the same headers", () =>
    Effect.gen(function* () {
      const script = yield* fetchFrom(fakeAvailableAuth, "/sign-in/script.js");
      assert.strictEqual(script.status, 200);
      assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
      expectSecurityHeaders(script);

      const style = yield* fetchFrom(fakeAvailableAuth, "/sign-in/style.css");
      assert.strictEqual(style.status, 200);
      assert.match(style.headers.get("content-type") ?? "", /^text\/css/);
      expectSecurityHeaders(style);
      assert.include(yield* Effect.promise(() => style.text()), "prefers-color-scheme: dark");
    }),
  );

  it.effect("answers a POST to the page with 404", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/sign-in", { method: "POST" });
      assert.strictEqual(response.status, 404);
    }),
  );
});
