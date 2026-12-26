import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Option, Redacted } from "effect";
import {
  defaultPostHogHost,
  emailSetUpOf,
  normalizeEmailFrom,
  normalizePostHogHost,
} from "../src/email/emailSetUp.ts";
import {
  renderInviteEmail,
  workspaceInviteIdempotencyKey,
  workspaceInviteTemplateKey,
} from "../src/email/inviteEmailTemplate.ts";
import { emailLogoPath } from "../src/email/emailLogo.ts";
import { makePostHogEmail } from "../src/email/postHogEmail.ts";

/** The address of every picture in `html`; one without an address shows as `undefined`. */
const pictures = (html: string) =>
  [...html.matchAll(/<img\b[^>]*>/gi)].map(([tag]) => / src="([^"]*)"/i.exec(tag)?.[1]);

describe("emailSetUp", () => {
  it.effect("returns undefined when POSTHOG_PROJECT_SECRET_API_KEY is unset or blank", () =>
    Effect.gen(function* () {
      assert.isUndefined(
        yield* emailSetUpOf({
          secretKey: Option.none(),
          host: Option.none(),
          from: Option.none(),
        }),
      );
      assert.isUndefined(
        yield* emailSetUpOf({
          secretKey: Option.some(Redacted.make("   ")),
          host: Option.none(),
          from: Option.none(),
        }),
      );
    }),
  );

  it.effect("normalizes PostHog cloud ingestion hosts and defaults to US app host", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* normalizePostHogHost(Option.none()), defaultPostHogHost);
      assert.strictEqual(
        yield* normalizePostHogHost(Option.some("https://US.I.POSTHOG.COM/")),
        "https://us.posthog.com",
      );
      assert.strictEqual(
        yield* normalizePostHogHost(Option.some("https://eu.i.posthog.com")),
        "https://eu.posthog.com",
      );
      assert.strictEqual(
        yield* normalizePostHogHost(Option.some("https://eu.posthog.com/")),
        "https://eu.posthog.com",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(normalizePostHogHost(Option.some("http://us.posthog.com"))),
        ),
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(normalizePostHogHost(Option.some("https://us.posthog.com/api"))),
        ),
      );
    }),
  );

  it.effect("rejects a project token (phc_) passed as secret key, and validates EMAIL_FROM", () =>
    Effect.gen(function* () {
      const wrongPrefix = yield* Effect.exit(
        emailSetUpOf({
          secretKey: Option.some(Redacted.make("phc_not_a_secret")),
          host: Option.none(),
          from: Option.none(),
        }),
      );
      assert.isTrue(Exit.isFailure(wrongPrefix));

      const withNewline = yield* Effect.exit(
        emailSetUpOf({
          secretKey: Option.some(Redacted.make("phs_good\ninjected")),
          host: Option.none(),
          from: Option.none(),
        }),
      );
      assert.isTrue(Exit.isFailure(withNewline));

      const valid = yield* emailSetUpOf({
        secretKey: Option.some(Redacted.make("  phs_test_secret  ")),
        host: Option.some("https://eu.posthog.com"),
        from: Option.some("Zeke <invites@mail.zeke.so>"),
      });
      assert.isDefined(valid);
      assert.strictEqual(Redacted.value(valid.secretKey), "phs_test_secret");
      assert.strictEqual(valid.host, "https://eu.posthog.com");
      assert.strictEqual(valid.from, "Zeke <invites@mail.zeke.so>");

      assert.isUndefined(yield* normalizeEmailFrom(Option.none()));
      assert.isUndefined(yield* normalizeEmailFrom(Option.some("  ")));
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(normalizeEmailFrom(Option.some("bad\nheader@example.com"))),
        ),
      );
    }),
  );
});

describe("inviteEmailTemplate", () => {
  it("renders quiet HTML and plain text, escapes untrusted text, and includes guest end date", () => {
    const rendered = renderInviteEmail({
      workspaceName: 'Acme <Labs> & "Co"',
      inviterName: "Ada <O'Connor>",
      role: "guest",
      guestAccessEndsAt: new Date("2026-12-31T23:59:59.000Z"),
      link: "https://work.zeke.so/invite#abc_123",
    });

    assert.strictEqual(rendered.templateKey, workspaceInviteTemplateKey);
    assert.strictEqual(rendered.subject, 'You\'re invited to Acme <Labs> & "Co" on Zeke');
    assert.include(rendered.html, "Acme &lt;Labs&gt; &amp; &quot;Co&quot;");
    assert.include(rendered.html, "Ada &lt;O&#39;Connor&gt; invited you");
    assert.include(rendered.html, "as a guest.");
    assert.include(rendered.html, "Guest access ends December 31, 2026 (UTC).");
    assert.include(rendered.html, "https://work.zeke.so/invite#abc_123");
    assert.include(rendered.html, "This link works once and expires in 7 days.");
    assert.deepStrictEqual(pictures(rendered.html), [`https://work.zeke.so${emailLogoPath}`]);

    assert.include(
      rendered.text,
      'Ada <O\'Connor> invited you to join Acme <Labs> & "Co" on Zeke as a guest.',
    );
    assert.include(rendered.text, "Guest access ends December 31, 2026 (UTC).");
    assert.include(rendered.text, "https://work.zeke.so/invite#abc_123");
    assert.strictEqual(workspaceInviteIdempotencyKey("1234"), "workspace-invite-1234");
  });

  it("has one picture, from the invite's own server, whose address names nobody", () => {
    const [one, other] = [
      { workspaceName: "Acme", code: "abc_123" },
      { workspaceName: "Team", code: "xyz_789" },
    ].map(({ workspaceName, code }) =>
      renderInviteEmail({
        workspaceName,
        inviterName: "Ada",
        role: "member",
        guestAccessEndsAt: null,
        link: `https://zeke.example.org:8443/invite#${code}`,
      }),
    );
    const logo = [`https://zeke.example.org:8443${emailLogoPath}`];
    assert.deepStrictEqual(pictures(one?.html ?? ""), logo);
    assert.deepStrictEqual(pictures(other?.html ?? ""), logo);
  });

  it("handles missing inviter name cleanly", () => {
    const rendered = renderInviteEmail({
      workspaceName: "Team",
      inviterName: null,
      role: "member",
      guestAccessEndsAt: null,
      link: "https://work.zeke.so/invite#xyz",
    });
    assert.include(rendered.text, "You've been invited to join Team on Zeke as a member.");
    assert.notInclude(rendered.text, "Guest access ends");
  });
});

describe("makePostHogEmail", () => {
  const baseMessage = {
    templateKey: "workspace-invite",
    to: "alice@example.com",
    subject: "You're invited to Team on Zeke",
    html: "<p>Join</p>",
    text: "Join",
    idempotencyKey: "workspace-invite-row-1",
    sensitive: true,
  } as const;

  it.effect(
    "sends the verified PostHog payload with Bearer auth, Idempotency-Key, sensitive and tracking disabled",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
        const email = makePostHogEmail(
          {
            secretKey: Redacted.make("phs_secret_key"),
            host: "https://us.posthog.com",
            from: "Zeke <invites@mail.zeke.so>",
          },
          async (url, init) => {
            seen.push({ url, init });
            return new Response(JSON.stringify({ message_id: "msg-123", replayed: false }), {
              status: 202,
              headers: { "content-type": "application/json" },
            });
          },
        );

        assert.isTrue(email.enabled);
        const result = yield* email.send(baseMessage);
        assert.deepStrictEqual(result, { id: "msg-123" });
        assert.strictEqual(seen.length, 1);
        assert.strictEqual(seen[0]?.url, "https://us.posthog.com/api/messaging/send/email/");
        const headers = new Headers(seen[0]?.init?.headers);
        assert.strictEqual(headers.get("authorization"), "Bearer phs_secret_key");
        assert.strictEqual(headers.get("idempotency-key"), "workspace-invite-row-1");
        const rawBody = seen[0]?.init?.body;
        assert.strictEqual(typeof rawBody, "string");
        const body: unknown = JSON.parse(typeof rawBody === "string" ? rawBody : "");
        assert.deepStrictEqual(body, {
          template_key: "workspace-invite",
          to: "alice@example.com",
          subject: "You're invited to Team on Zeke",
          html: "<p>Join</p>",
          text: "Join",
          from: "Zeke <invites@mail.zeke.so>",
          sensitive: true,
          tracking: { opens: false, clicks: false },
        });
      }),
  );

  it.effect("omits from when EMAIL_FROM is not configured", () =>
    Effect.gen(function* () {
      let sentBody: unknown;
      const email = makePostHogEmail(
        {
          secretKey: Redacted.make("phs_secret_key"),
          host: "https://eu.posthog.com",
          from: undefined,
        },
        async (_url, init) => {
          const rawBody = init?.body;
          sentBody = JSON.parse(typeof rawBody === "string" ? rawBody : "");
          return new Response(JSON.stringify({ message_id: "msg-eu" }), { status: 200 });
        },
      );

      yield* email.send(baseMessage);
      assert.isObject(sentBody);
      assert.isFalse(typeof sentBody === "object" && sentBody !== null && "from" in sentBody);
    }),
  );

  it.effect(
    "maps 429, suppression, invalid recipient, 3xx redirects, 5xx, and network errors cleanly",
    () =>
      Effect.gen(function* () {
        const cases = [
          {
            status: 429,
            body: { code: "quota_limited" },
            expectedKind: "rate-limited",
          },
          {
            status: 400,
            body: { code: "recipient_suppressed" },
            expectedKind: "suppressed",
          },
          {
            status: 400,
            body: { code: "invalid_recipient", attr: "to" },
            expectedKind: "invalid-recipient",
          },
          {
            status: 302,
            body: {},
            expectedKind: "unavailable",
          },
          {
            status: 503,
            body: { code: "service_unavailable" },
            expectedKind: "unavailable",
          },
        ] as const;

        for (const testCase of cases) {
          let sawRedirect: RequestRedirect | undefined;
          const email = makePostHogEmail(
            { secretKey: Redacted.make("phs_secret"), host: defaultPostHogHost, from: undefined },
            async (_url, init) => {
              sawRedirect = init?.redirect;
              return new Response(JSON.stringify(testCase.body), { status: testCase.status });
            },
          );
          const error = yield* Effect.flip(email.send(baseMessage));
          assert.strictEqual(sawRedirect, "manual");
          assert.strictEqual(error.kind, testCase.expectedKind);
        }

        const broken = makePostHogEmail(
          { secretKey: Redacted.make("phs_secret"), host: defaultPostHogHost, from: undefined },
          async () => {
            throw new Error("connection reset");
          },
        );
        const netError = yield* Effect.flip(broken.send(baseMessage));
        assert.strictEqual(netError.kind, "unavailable");
      }),
  );
});
