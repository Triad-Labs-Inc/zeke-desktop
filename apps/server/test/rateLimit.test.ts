import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Logger } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { Analytics } from "../src/analytics/Analytics.ts";
import { IngestProxy } from "../src/analytics/ingestProxy.ts";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { Docs } from "../src/Docs.ts";
import { Downloads } from "../src/Downloads.ts";
import { FileStore } from "../src/FileStore.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Inbox } from "../src/Inbox.ts";
import { Invites } from "../src/Invites.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Members } from "../src/Members.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Pins } from "../src/Pins.ts";
import { Push } from "../src/Push.ts";
import { PushDevices } from "../src/PushDevices.ts";
import {
  createLocalSlidingWindowLimiter,
  HttpRateLimit,
  type HttpRateLimitService,
  makeCloudflareHttpRateLimit,
  type RateLimitBindingLike,
  type RateLimitTier,
  trustedClientIp,
} from "../src/RateLimit.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { Search } from "../src/Search.ts";
import { Slack } from "../src/Slack.ts";
import { Spaces } from "../src/Spaces.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { fakeSignedInAuth, makeSignInServer } from "./testBetterAuth.ts";

const makeFetchWorker = (
  rateLimit: HttpRateLimitService,
  auth: Auth["Service"] = Auth.unavailable,
) =>
  HttpEffect.toWebHandler(
    handleRequest
      .pipe(
        Effect.provideService(Analytics, Analytics.disabled),
        Effect.provideService(HttpRateLimit, rateLimit),
        Effect.provideService(IngestProxy, IngestProxy.none),
        Effect.provideService(Docs, Docs.unavailable),
        Effect.provideService(Spaces, Spaces.unavailable),
        Effect.provideService(DocMedia, DocMedia.unavailable),
        Effect.provideService(DocRooms, DocRooms.none),
        Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
      )
      .pipe(
        Effect.provideService(DatabaseHealth, DatabaseHealth.of({ check: Effect.succeed("ok") })),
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

const makeMemoryBinding = (limit: number, periodSeconds = 60): RateLimitBindingLike => {
  const check = createLocalSlidingWindowLimiter(limit, periodSeconds);
  return {
    limit: ({ key }) => Effect.succeed({ success: check(key).allowed }),
  };
};

const makeFailingBinding = (): RateLimitBindingLike => ({
  limit: () => Effect.fail("binding_unavailable"),
});

const makeAuthReq = (spoofedXff: string) =>
  new Request("https://server.example/api/auth/get-session", {
    headers: {
      "cf-connecting-ip": "203.0.113.5",
      "x-forwarded-for": spoofedXff,
    },
  });

const makeUserAuth = (id: string): Auth["Service"] => ({
  ...fakeSignedInAuth,
  currentUser: Effect.succeed({ id, name: id, email: `${id}@example.test` }),
});

const makeSlackEventReq = () =>
  new Request("https://server.example/api/slack/events", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.99" },
    body: "{}",
  });

describe("trustedClientIp", () => {
  it("reads only cf-connecting-ip and ignores spoofed x-forwarded-for", () => {
    assert.strictEqual(
      trustedClientIp({
        "cf-connecting-ip": "203.0.113.10",
        "x-forwarded-for": "198.51.100.1",
      }),
      "203.0.113.10",
    );
    assert.strictEqual(
      trustedClientIp({
        "x-forwarded-for": "198.51.100.1",
        "x-real-ip": "198.51.100.2",
      }),
      "unknown",
    );
  });
});

describe("HTTP rate limiting in handleRequest", () => {
  it.effect("enforces auth tier per cf-connecting-ip and returns 429 with Retry-After", () =>
    Effect.gen(function* () {
      const seenKeys: Array<{ tier: RateLimitTier; key: string }> = [];
      const base = makeCloudflareHttpRateLimit({
        auth: makeMemoryBinding(2),
        public: makeMemoryBinding(10),
        apiIp: makeMemoryBinding(10),
        apiUser: makeMemoryBinding(10),
        webhook: makeMemoryBinding(10),
      });
      const rateLimit: HttpRateLimitService = {
        enforced: true,
        check: (tier, key) => {
          seenKeys.push({ tier, key });
          return base.check(tier, key);
        },
      };

      const fetch = makeFetchWorker(rateLimit, fakeSignedInAuth);

      const first = yield* Effect.promise(() => fetch(makeAuthReq("1.1.1.1")));
      const second = yield* Effect.promise(() => fetch(makeAuthReq("2.2.2.2")));
      const third = yield* Effect.promise(() => fetch(makeAuthReq("3.3.3.3")));

      assert.notStrictEqual(first.status, 429);
      assert.notStrictEqual(second.status, 429);
      assert.strictEqual(third.status, 429);
      assert.strictEqual(third.headers.get("retry-after"), "60");
      assert.strictEqual(third.headers.get("cache-control"), "no-store");
      assert.deepStrictEqual(
        seenKeys.map((entry) => entry.key),
        ["auth:ip:203.0.113.5", "auth:ip:203.0.113.5", "auth:ip:203.0.113.5"],
      );
    }),
  );

  it.effect("throttles public doc lookups and invite previews on the public tier", () =>
    Effect.gen(function* () {
      const rateLimit = makeCloudflareHttpRateLimit({
        auth: makeMemoryBinding(10),
        public: makeMemoryBinding(1),
        apiIp: makeMemoryBinding(10),
        apiUser: makeMemoryBinding(10),
        webhook: makeMemoryBinding(10),
      });
      const fetch = makeFetchWorker(rateLimit);

      const doc1 = yield* Effect.promise(() =>
        fetch(
          new Request("https://server.example/p/secret-token-value", {
            headers: { "cf-connecting-ip": "203.0.113.20" },
          }),
        ),
      );
      const doc2 = yield* Effect.promise(() =>
        fetch(
          new Request("https://server.example/p/secret-token-value", {
            headers: { "cf-connecting-ip": "203.0.113.20" },
          }),
        ),
      );
      assert.notStrictEqual(doc1.status, 429);
      assert.strictEqual(doc2.status, 429);
      assert.strictEqual(doc2.headers.get("retry-after"), "60");

      const invite1 = yield* Effect.promise(() =>
        fetch(
          new Request("https://server.example/api/invites/preview", {
            method: "POST",
            headers: {
              "cf-connecting-ip": "203.0.113.21",
              "content-type": "application/json",
            },
            body: JSON.stringify({ code: "ABCD1234" }),
          }),
        ),
      );
      const invite2 = yield* Effect.promise(() =>
        fetch(
          new Request("https://server.example/api/invites/preview", {
            method: "POST",
            headers: {
              "cf-connecting-ip": "203.0.113.21",
              "content-type": "application/json",
            },
            body: JSON.stringify({ code: "ABCD1234" }),
          }),
        ),
      );
      assert.notStrictEqual(invite1.status, 429);
      assert.strictEqual(invite2.status, 429);
      assert.strictEqual(invite2.headers.get("retry-after"), "60");
    }),
  );

  it.effect(
    "keys authenticated API routes by user ID so teammates behind one office NAT IP do not block each other",
    () =>
      Effect.gen(function* () {
        const rateLimit = makeCloudflareHttpRateLimit({
          auth: makeMemoryBinding(10),
          public: makeMemoryBinding(10),
          apiIp: makeMemoryBinding(100),
          apiUser: makeMemoryBinding(1),
          webhook: makeMemoryBinding(10),
        });

        const fetchAlice = makeFetchWorker(rateLimit, makeUserAuth("user-alice"));
        const fetchBob = makeFetchWorker(rateLimit, makeUserAuth("user-bob"));
        const officeHeaders = { "cf-connecting-ip": "198.51.100.77" };

        const alice1 = yield* Effect.promise(() =>
          fetchAlice(new Request("https://server.example/api/me", { headers: officeHeaders })),
        );
        const alice2 = yield* Effect.promise(() =>
          fetchAlice(new Request("https://server.example/api/me", { headers: officeHeaders })),
        );
        const bob1 = yield* Effect.promise(() =>
          fetchBob(new Request("https://server.example/api/me", { headers: officeHeaders })),
        );

        assert.strictEqual(alice1.status, 200);
        assert.strictEqual(alice2.status, 429);
        assert.strictEqual(alice2.headers.get("retry-after"), "60");
        assert.strictEqual(bob1.status, 200);
      }),
  );

  it.effect(
    "enforces generous webhook tier on /api/slack/events and returns 429 when exceeded",
    () =>
      Effect.gen(function* () {
        const rateLimit = makeCloudflareHttpRateLimit({
          auth: makeMemoryBinding(10),
          public: makeMemoryBinding(10),
          apiIp: makeMemoryBinding(10),
          apiUser: makeMemoryBinding(10),
          webhook: makeMemoryBinding(1),
        });
        const fetch = makeFetchWorker(rateLimit);

        const first = yield* Effect.promise(() => fetch(makeSlackEventReq()));
        const second = yield* Effect.promise(() => fetch(makeSlackEventReq()));
        assert.notStrictEqual(first.status, 429);
        assert.strictEqual(second.status, 429);
        assert.strictEqual(second.headers.get("retry-after"), "60");
      }),
  );

  it.effect(
    "fails open on authenticated APIs and falls back to local cap on auth/public when binding errors",
    () =>
      Effect.gen(function* () {
        const rateLimit = makeCloudflareHttpRateLimit({
          auth: makeFailingBinding(),
          public: makeFailingBinding(),
          apiIp: makeFailingBinding(),
          apiUser: makeFailingBinding(),
          webhook: makeFailingBinding(),
        });

        const warnings: Array<string> = [];
        const captureLogger = Logger.make(({ message }) => {
          warnings.push(String(message));
        });

        const apiDecision = yield* rateLimit
          .check("apiUser", "api:user:u1")
          .pipe(Effect.provide(Logger.layer([captureLogger])));
        assert.strictEqual(apiDecision.allowed, true);
        assert.isTrue(warnings.some((line) => line.includes('"policy":"fail-open"')));

        // Unauthenticated auth tier falls back to local sliding window (60/min)
        // and rejects the 61st request even while the Cloudflare binding is down.
        let lastAllowed = true;
        for (let i = 0; i < 61; i++) {
          const decision = yield* rateLimit
            .check("auth", "auth:ip:203.0.113.55")
            .pipe(Effect.provide(Logger.layer([captureLogger])));
          lastAllowed = decision.allowed;
        }
        assert.strictEqual(lastAllowed, false);
        assert.isTrue(warnings.some((line) => line.includes('"policy":"fallback-local"')));
      }),
  );
});

describe("Better Auth persistent database rate-limit storage", () => {
  it.live(
    "persists auth rate-limit counters in Postgres across separate Better Auth instances",
    () =>
      Effect.gen(function* () {
        const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
        const serverA = yield* makeSignInServer;
        const serverB = yield* makeSignInServer;

        // `/sign-in/social` custom rule allows 20 requests per 60s.
        // Split requests across two separate Better Auth instances (simulating
        // two Cloudflare Worker isolates) to prove counters are shared in Postgres.
        let saw429 = false;
        let retryAfterHeader: string | null = null;
        for (let i = 0; i < 22; i++) {
          const server = i % 2 === 0 ? serverA : serverB;
          const response = yield* server.fetch("/api/auth/sign-in/social", {
            method: "POST",
            headers: {
              "cf-connecting-ip": ip,
              "content-type": "application/json",
              origin: "http://localhost:1337",
            },
            body: JSON.stringify({ provider: "google" }),
          });
          if (response.status === 429) {
            saw429 = true;
            retryAfterHeader =
              response.headers.get("x-retry-after") ?? response.headers.get("retry-after");
            break;
          }
        }
        assert.isTrue(saw429, "expected HTTP 429 across separate Better Auth instances");
        assert.isNotNull(retryAfterHeader);
      }),
    15_000,
  );
});
