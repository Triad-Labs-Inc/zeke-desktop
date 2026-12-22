import { assert, describe, it } from "@effect/vitest";
import { type DatabaseStatus, HealthReport, SignInUnavailable } from "@zeke/shared";
import { Context, Effect, Redacted, Schema } from "effect";
import { createHash } from "node:crypto";
import * as HttpEffect from "effect/http/HttpEffect";
import { Analytics, type AnalyticsService } from "../src/analytics/Analytics.ts";
import { IngestProxy, type IngestProxyService } from "../src/analytics/ingestProxy.ts";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { iconStyle, iconStyleHash } from "../src/pageIcon.ts";
import { pageFontPath } from "../src/pageFonts/pageFonts.ts";
import { defaultSecurityHeaders } from "../src/securityHeaders.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { FileStore } from "../src/FileStore.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { fakeSignedInAuth as fakeAvailableAuth } from "./testBetterAuth.ts";

/**
 * The Worker's handler with a database that always reports `status`, and
 * sign-in as `auth` (unavailable unless given).
 */
const makeFetchWorker = (
  status: DatabaseStatus,
  auth: Auth["Service"] = Auth.unavailable,
  analytics: AnalyticsService = Analytics.disabled,
  ingestProxy: IngestProxyService = IngestProxy.none,
) =>
  HttpEffect.toWebHandler(
    handleRequest
      .pipe(
        Effect.provideService(Analytics, analytics),
        Effect.provideService(IngestProxy, ingestProxy),
        Effect.provideService(Docs, Docs.unavailable),
        Effect.provideService(Spaces, Spaces.unavailable),
        Effect.provideService(DocMedia, DocMedia.unavailable),
        Effect.provideService(DocRooms, DocRooms.none),
        Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
      )
      .pipe(
        Effect.provideService(DatabaseHealth, DatabaseHealth.of({ check: Effect.succeed(status) })),
        Effect.provideService(Auth, auth),
        Effect.provideService(Workspaces, Workspaces.unavailable),
        Effect.provideService(Members, Members.unavailable),
        Effect.provideService(Invites, Invites.unavailable),
        Effect.provideService(Channels, Channels.unavailable),
        Effect.provideService(Conversations, Conversations.unavailable),
        Effect.provideService(Messages, Messages.unavailable),
        Effect.provideService(MessageFiles, MessageFiles.unavailable),
        Effect.provideService(FileStore, FileStore.unavailable),
        Effect.provideService(CustomEmoji, CustomEmoji.unavailable),
        // One provide for the account's services: a pipe takes at most 20 steps.
        Effect.provide(
          Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
            Context.add(PushDevices, PushDevices.unavailable),
            Context.add(Push, Push.none),
            Context.add(Pins, Pins.unavailable),
            Context.add(SavedItems, SavedItems.unavailable),
          ),
        ),
        Effect.provideService(Inbox, Inbox.unavailable),
        Effect.provideService(Search, Search.unavailable),
        Effect.provideService(RoutingNotes, RoutingNotes.unavailable),
        Effect.provideService(Rooms, Rooms.unavailable),
        Effect.provideService(Downloads, Downloads.none),
        Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
        Effect.provideService(Slack, Slack.unavailable),
        Effect.provideService(LinkPreviews, LinkPreviews.none),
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

  it.effect("answers /ingest with 404 when analytics is off, even without sign-in", () =>
    Effect.gen(function* () {
      for (const path of ["/ingest/e/", "/ingest/static/array.js", "/ingest"]) {
        const response = yield* fetchFrom(Auth.unavailable, path, { method: "POST", body: "{}" });
        assert.strictEqual(response.status, 404, path);
      }
    }),
  );

  it.effect("serves /ingest before Auth, and never forwards a session", () =>
    Effect.gen(function* () {
      const forwarded: Array<{ readonly url: string; readonly headers: Headers }> = [];
      const ingestProxy: IngestProxyService = {
        setUp: {
          projectToken: Redacted.make("phc_testtoken"),
          ingestHost: "https://us.i.posthog.com",
          assetsHost: "https://us-assets.i.posthog.com",
        },
        fetch: (url, init) => {
          forwarded.push({ url, headers: new Headers(init?.headers) });
          return Promise.resolve(new Response('{"status":1}', { status: 200 }));
        },
      };
      // Any question to Auth here would fail the request with a 500.
      const askAuth = Effect.die(new Error("Auth must not be asked for /ingest"));
      const dyingAuth: Auth["Service"] = {
        ...fakeAvailableAuth,
        handleAuthRequest: askAuth,
        currentUser: askAuth,
        currentSession: askAuth,
      };
      for (const auth of [Auth.unavailable, dyingAuth]) {
        const worker = makeFetchWorker("ok", auth, Analytics.disabled, ingestProxy);
        const capture = yield* Effect.promise(() =>
          worker(
            new Request("https://server.example/ingest/e/", {
              method: "POST",
              body: '{"api_key":"phc_testtoken"}',
              headers: {
                "content-type": "application/json",
                cookie: "better-auth.session_token=very-secret",
                authorization: "Bearer very-secret",
              },
            }),
          ),
        );
        assert.strictEqual(capture.status, 200);
        const config = yield* Effect.promise(() =>
          worker(new Request("https://server.example/ingest/array/phc_testtoken/config")),
        );
        assert.strictEqual(config.status, 200);
      }
      assert.deepStrictEqual(
        forwarded.map(({ url }) => url),
        [
          "https://us.i.posthog.com/e/",
          "https://us-assets.i.posthog.com/array/phc_testtoken/config",
          "https://us.i.posthog.com/e/",
          "https://us-assets.i.posthog.com/array/phc_testtoken/config",
        ],
      );
      for (const { headers } of forwarded) {
        assert.isNull(headers.get("cookie"));
        assert.isNull(headers.get("authorization"));
      }
    }),
  );

  it.effect("tells error tracking of a defect and still fails the request", () =>
    Effect.gen(function* () {
      const reported: Array<{ readonly error: unknown; readonly properties: unknown }> = [];
      const analytics: AnalyticsService = {
        enabled: true,
        capture: () => Effect.void,
        captureException: (input) =>
          Effect.sync(() => {
            reported.push({ error: input.error, properties: input.properties });
          }),
      };
      const dyingAuth: Auth["Service"] = {
        ...fakeAvailableAuth,
        currentUser: Effect.die(new Error("boom")),
      };
      const response = yield* Effect.promise(() =>
        makeFetchWorker(
          "ok",
          dyingAuth,
          analytics,
        )(new Request("https://server.example/api/me?secret=1")),
      );
      assert.strictEqual(response.status, 500);
      assert.strictEqual(reported.length, 1);
      assert.deepStrictEqual(reported[0]?.properties, { route: "/api/me", method: "GET" });

      // An answer the routes chose, such as a 404, is no defect.
      yield* Effect.promise(() =>
        makeFetchWorker(
          "ok",
          fakeAvailableAuth,
          analytics,
        )(new Request("https://server.example/nope")),
      );
      assert.strictEqual(reported.length, 1);
    }),
  );

  it.effect("answers a POST to /health with 404", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/health", { method: "POST" });
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("sets global security headers on /health, /api/*, and 404 responses", () =>
    Effect.gen(function* () {
      const responses = [
        yield* fetchFrom(fakeAvailableAuth, "/health"),
        yield* fetchFrom(Auth.unavailable, "/api/me"),
        yield* fetchFrom(fakeAvailableAuth, "/api/auth/anything"),
        yield* fetchFrom(fakeAvailableAuth, "/nope"),
      ];
      for (const response of responses) {
        assert.strictEqual(
          response.headers.get("strict-transport-security"),
          defaultSecurityHeaders["strict-transport-security"],
        );
        assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
        assert.strictEqual(response.headers.get("x-frame-options"), "DENY");
        assert.strictEqual(response.headers.get("referrer-policy"), "no-referrer");
        assert.strictEqual(
          response.headers.get("content-security-policy"),
          defaultSecurityHeaders["content-security-policy"],
        );
      }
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
      // With no script, no picker that would do nothing: it follows the system.
      assert.notInclude(html, "theme-picker");
    }),
  );
});

/**
 * The pages' policy: this origin only, for scripts, the stylesheet, fetches,
 * fonts and the favicon, and nothing inline.
 */
const pagePolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const expectSecurityHeaders = (response: Response) => {
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.strictEqual(csp, pagePolicy);
  assert.notInclude(csp, "unsafe-inline");
  assert.notInclude(csp, "data:");
  assert.notInclude(csp, "http");
  assert.strictEqual(
    response.headers.get("strict-transport-security"),
    defaultSecurityHeaders["strict-transport-security"],
  );
  assert.strictEqual(response.headers.get("x-frame-options"), "DENY");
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
      assert.include(html, '<link rel="icon" href="/sign-in/icon.svg" type="image/svg+xml" />');
      // The two script tags load files: the theme script, as a classic
      // script before the stylesheet so it runs before the first paint, and
      // the page's own. No element carries a style.
      assert.strictEqual(html.split("<script").length - 1, 2);
      const themeScript = html.indexOf('<script src="/sign-in/theme.js"></script>');
      assert.isAbove(themeScript, -1);
      assert.isBelow(themeScript, html.indexOf('rel="stylesheet"'));
      assert.include(html, '<fieldset id="theme-picker" class="theme-picker" hidden>');
      for (const choice of ["system", "light", "dark"]) {
        assert.include(html, `name="theme" value="${choice}"`);
      }
      assert.notInclude(html, "<style");
      assert.notInclude(html, "style=");
      // Nothing from the address is written into the page.
      assert.notInclude(html, "electron");
      for (const words of [
        "After you sign in, your browser opens the Zeke app.",
        "Signed in as",
        "Sign out",
        "Paste this code into the app. It works once, within five minutes.",
        "Sign-in code",
        "This page needs JavaScript to sign in.",
      ]) {
        assert.include(html, words);
      }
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

describe("the files every page shares", () => {
  it.effect("serves the theme script with the pages' headers, also without sign-in", () =>
    Effect.gen(function* () {
      for (const auth of [fakeAvailableAuth, Auth.unavailable]) {
        const script = yield* fetchFrom(auth, "/sign-in/theme.js");
        assert.strictEqual(script.status, 200);
        assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
        expectSecurityHeaders(script);
        assert.include(yield* Effect.promise(() => script.text()), "zeke-theme");
      }
    }),
  );

  it.effect("serves the favicon with a policy that allows its one style block by hash", () =>
    Effect.gen(function* () {
      const icon = yield* fetchFrom(fakeAvailableAuth, "/sign-in/icon.svg");
      assert.strictEqual(icon.status, 200);
      assert.strictEqual(icon.headers.get("content-type"), "image/svg+xml");
      assert.strictEqual(icon.headers.get("x-content-type-options"), "nosniff");
      const hash = `sha256-${createHash("sha256").update(iconStyle).digest("base64")}`;
      assert.strictEqual(iconStyleHash, hash);
      assert.strictEqual(
        icon.headers.get("content-security-policy"),
        `default-src 'none'; style-src '${hash}'`,
      );
      const svg = yield* Effect.promise(() => icon.text());
      // The block in the file is exactly the hashed text, and the only one.
      assert.include(svg, `<style>${iconStyle}</style>`);
      assert.strictEqual(svg.split("<style").length - 1, 1);
      assert.notInclude(svg, "<script");
    }),
  );

  it.effect("serves each font as woff2 under its content hash, cached for a year", () =>
    Effect.gen(function* () {
      for (const font of ["geist", "geistMono", "manrope"] as const) {
        const path = pageFontPath(font);
        const response = yield* fetchFrom(Auth.unavailable, path);
        assert.strictEqual(response.status, 200, path);
        assert.strictEqual(response.headers.get("content-type"), "font/woff2");
        assert.strictEqual(
          response.headers.get("cache-control"),
          "public, max-age=31536000, immutable",
        );
        assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
        const bytes = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
        // Every woff2 file starts with "wOF2".
        assert.strictEqual(new TextDecoder().decode(bytes.slice(0, 4)), "wOF2");
        const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
        assert.match(path, new RegExp(`^/sign-in/fonts/[a-z-]+-${hash}\\.woff2$`));
      }
    }),
  );

  it.effect("answers an unknown font name with 404", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(Auth.unavailable, "/sign-in/fonts/geist-00000000.woff2");
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("names every font in the stylesheet, which the policy lets the page load", () =>
    Effect.gen(function* () {
      const style = yield* fetchFrom(fakeAvailableAuth, "/sign-in/style.css");
      const css = yield* Effect.promise(() => style.text());
      for (const font of ["geist", "geistMono", "manrope"] as const) {
        assert.include(css, `url("${pageFontPath(font)}")`);
      }
      // The light and dark themes: the system's, and the picker's choice.
      assert.include(css, ':root:not([data-theme="light"])');
      assert.include(css, ':root[data-theme="dark"]');
    }),
  );
});

describe("the pages and their scripts", () => {
  // The script tests run each script against fake elements, so only this
  // test notices a page that lost an element its script looks up at load.
  it.effect("give every element a script looks up by id", () =>
    Effect.gen(function* () {
      for (const page of ["/sign-in", "/invite"]) {
        const htmlResponse = yield* fetchFrom(fakeAvailableAuth, page);
        const html = yield* Effect.promise(() => htmlResponse.text());
        const scriptResponse = yield* fetchFrom(fakeAvailableAuth, `${page}/script.js`);
        const script = yield* Effect.promise(() => scriptResponse.text());
        const ids = [...script.matchAll(/element\("([^"]+)"\)/g)].map((match) => match[1]);
        assert.isAbove(ids.length, 0, page);
        for (const id of ids) {
          assert.strictEqual(html.split(`id="${id}"`).length - 1, 1, `${page} #${id}`);
        }
      }
    }),
  );

  it.effect("serve the same font bytes on a second request", () =>
    Effect.gen(function* () {
      const path = pageFontPath("geist");
      const read = Effect.gen(function* () {
        const response = yield* fetchFrom(Auth.unavailable, path);
        return new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
      });
      const first = yield* read;
      const second = yield* read;
      assert.isAbove(first.length, 0);
      assert.deepStrictEqual(second, first);
    }),
  );
});

describe("the invite page", () => {
  it.effect("serves its words, its script after the theme script, and the picker", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(fakeAvailableAuth, "/invite");
      assert.strictEqual(response.status, 200);
      expectSecurityHeaders(response);
      const html = yield* Effect.promise(() => response.text());
      for (const words of [
        "<title>Join a workspace on Zeke</title>",
        "You are invited to join",
        "Open in the Zeke app",
        "The app did not open?",
        'Paste this code into "Join with a code" in the app.',
        "Invite code",
        "This page needs JavaScript to read the invite.",
      ]) {
        assert.include(html, words);
      }
      assert.strictEqual(html.split("<script").length - 1, 2);
      assert.include(html, '<script src="/sign-in/theme.js"></script>');
      assert.include(html, '<script type="module" src="/invite/script.js"></script>');
      assert.include(html, 'id="theme-picker"');
      assert.notInclude(html, "<style");
      assert.notInclude(html, "style=");
    }),
  );

  it.effect("has no script and no picker on a server without invites", () =>
    Effect.gen(function* () {
      const response = yield* fetchFrom(Auth.unavailable, "/invite");
      const html = yield* Effect.promise(() => response.text());
      assert.include(html, "Invites are not available on this server.");
      assert.notInclude(html, "<script");
      assert.notInclude(html, "theme-picker");
    }),
  );
});
