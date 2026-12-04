import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  AcceptedInvite,
  CreatedInvite,
  CreateInviteRequest,
  desktopInviteLink,
  desktopLinkScheme,
  EmailInvitesSent,
  InviteCodeRequest,
  inviteCodeMaxLength,
  InviteList,
  InviteNotFound,
  invitePageLink,
  InvitePreview,
  InviteResent,
  maxEmailInvitesPerBatch,
  SendEmailInvitesRequest,
  workspaceEmailInvitesPath,
  workspaceInvitePath,
  workspaceInviteResendPath,
  workspaceInvitesPath,
} from "../src/index.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

import { storableEdgeDates, unstorableDates } from "./guestAccessDates.ts";

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const inviteId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

describe("the invite paths", () => {
  it("name the routes under one workspace", () => {
    assert.strictEqual(workspaceInvitesPath(workspaceId), `/api/workspaces/${workspaceId}/invites`);
    assert.strictEqual(
      workspaceInvitePath(workspaceId, inviteId),
      `/api/workspaces/${workspaceId}/invites/${inviteId}`,
    );
    assert.strictEqual(
      workspaceEmailInvitesPath(workspaceId),
      `/api/workspaces/${workspaceId}/invites/email`,
    );
    assert.strictEqual(
      workspaceInviteResendPath(workspaceId, inviteId),
      `/api/workspaces/${workspaceId}/invites/${inviteId}/resend`,
    );
  });

  it("percent-encode every value into its own segment", () => {
    assert.strictEqual(workspaceInvitesPath("a/b?c"), "/api/workspaces/a%2Fb%3Fc/invites");
    assert.strictEqual(
      workspaceInvitePath("a/b", "../x#y"),
      "/api/workspaces/a%2Fb/invites/..%2Fx%23y",
    );
  });

  it("build the page link with the code in the fragment, and the app link", () => {
    assert.strictEqual(
      invitePageLink("https://zeke.example", "abc_-1"),
      "https://zeke.example/invite#abc_-1",
    );
    assert.strictEqual(
      desktopInviteLink(desktopLinkScheme.installed, "abc_-1"),
      "zeke-desktop://invite#code=abc_-1",
    );
    assert.strictEqual(
      desktopInviteLink(desktopLinkScheme.development, "abc_-1"),
      "zeke-desktop-dev://invite#code=abc_-1",
    );
  });
});

describe("CreateInviteRequest", () => {
  const decode = Schema.decodeUnknownEffect(CreateInviteRequest);

  it.effect("accepts the three grantable roles, and an end date on a guest link", () =>
    Effect.gen(function* () {
      for (const role of ["admin", "member", "guest"]) {
        assert.strictEqual((yield* decode({ role })).role, role);
      }
      const guest = yield* decode({ role: "guest", guestAccessEndsAt: "2026-12-01T00:00:00Z" });
      assert.isDefined(guest.guestAccessEndsAt);
      yield* decode({ role: "member", guestAccessEndsAt: null });
    }),
  );

  it.effect("refuses the owner role and an end date on any other link", () =>
    Effect.gen(function* () {
      yield* fails(decode({ role: "owner" }));
      yield* fails(decode({}));
      yield* fails(decode({ role: "member", guestAccessEndsAt: "2026-12-01T00:00:00Z" }));
      yield* fails(decode({ role: "admin", guestAccessEndsAt: "2026-12-01T00:00:00Z" }));
    }),
  );

  it.effect("refuses an end date whose year Postgres cannot store", () =>
    Effect.gen(function* () {
      for (const guestAccessEndsAt of unstorableDates) {
        yield* fails(decode({ role: "guest", guestAccessEndsAt }));
      }
      for (const guestAccessEndsAt of storableEdgeDates) {
        yield* decode({ role: "guest", guestAccessEndsAt });
      }
    }),
  );
});

describe("InviteCodeRequest", () => {
  const decode = Schema.decodeUnknownEffect(InviteCodeRequest);

  it.effect("trims the code and bounds its length", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decode({ code: "  abc  " }), { code: "abc" });
      const longest = "a".repeat(inviteCodeMaxLength);
      assert.strictEqual((yield* decode({ code: longest })).code, longest);
      yield* fails(decode({ code: "" }));
      yield* fails(decode({ code: "   " }));
      yield* fails(decode({ code: `${longest}a` }));
      yield* fails(decode({ code: 42 }));
    }),
  );
});

describe("the invite responses", () => {
  it.effect("decode and encode back unchanged", () =>
    Effect.gen(function* () {
      const invite = {
        id: inviteId,
        role: "guest",
        createdAt: "2026-11-27T10:00:00.000Z",
        expiresAt: "2026-12-04T10:00:00.000Z",
        guestAccessEndsAt: "2026-12-31T00:00:00.000Z",
        createdByName: "Ada",
      } as const;
      const created = {
        _tag: "CreatedInvite",
        ...invite,
        link: "https://x.example/invite#c",
      } as const;
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(CreatedInvite)(
          yield* Schema.decodeEffect(CreatedInvite)(created),
        ),
        created,
      );
      const list = { _tag: "InviteList", invites: [{ _tag: "Invite", ...invite }] } as const;
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(InviteList)(yield* Schema.decodeEffect(InviteList)(list)),
        list,
      );
      const preview = { _tag: "InvitePreview", workspaceName: "Acme", role: "member" } as const;
      assert.deepStrictEqual(yield* Schema.decodeEffect(InvitePreview)(preview), preview);
      const accepted = {
        _tag: "AcceptedInvite",
        workspace: { _tag: "Workspace", id: workspaceId, name: "Acme", role: "member" },
        alreadyMember: false,
      } as const;
      assert.deepStrictEqual(yield* Schema.decodeEffect(AcceptedInvite)(accepted), accepted);
    }),
  );

  it.effect("refuse an invite that gives the owner role", () =>
    fails(
      Schema.decodeUnknownEffect(InvitePreview)({
        _tag: "InvitePreview",
        workspaceName: "Acme",
        role: "owner",
      }),
    ),
  );

  it.effect("encode the error as its tag and message", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(InviteNotFound)(new InviteNotFound({ message: "Gone." })),
        { _tag: "InviteNotFound", message: "Gone." },
      );
    }),
  );

  it.effect(
    "round-trip email invite fields, InviteList emailEnabled, EmailInvitesSent and InviteResent",
    () =>
      Effect.gen(function* () {
        const emailInvite = {
          _tag: "Invite",
          id: inviteId,
          role: "member",
          createdAt: "2026-11-27T10:00:00.000Z",
          expiresAt: "2026-12-04T10:00:00.000Z",
          guestAccessEndsAt: null,
          createdByName: "Ada",
          email: "alice@example.com",
        } as const;
        const list = {
          _tag: "InviteList",
          invites: [emailInvite],
          emailEnabled: true,
        } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(InviteList)(yield* Schema.decodeEffect(InviteList)(list)),
          list,
        );
        const sent = {
          _tag: "EmailInvitesSent",
          sent: [emailInvite],
          alreadyMembers: ["bob@example.com"],
          failed: [{ email: "carol@example.com", message: "Couldn't send now, try again later." }],
          invites: [emailInvite],
        } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(EmailInvitesSent)(
            yield* Schema.decodeEffect(EmailInvitesSent)(sent),
          ),
          sent,
        );
        const resent = {
          _tag: "InviteResent",
          invite: emailInvite,
          invites: [emailInvite],
        } as const;
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(InviteResent)(
            yield* Schema.decodeEffect(InviteResent)(resent),
          ),
          resent,
        );
      }),
  );
});

describe("SendEmailInvitesRequest", () => {
  const decode = Schema.decodeUnknownEffect(SendEmailInvitesRequest);

  it.effect("accepts 1 to 50 valid emails with a grantable role and optional guest end date", () =>
    Effect.gen(function* () {
      const decoded = yield* decode({
        emails: ["  alice@example.com  ", "bob@example.org"],
        role: "member",
      });
      assert.deepStrictEqual(decoded.emails, ["alice@example.com", "bob@example.org"]);
      const maxBatch = Array.from(
        { length: maxEmailInvitesPerBatch },
        (_, i) => `user${i}@example.com`,
      );
      assert.strictEqual((yield* decode({ emails: maxBatch, role: "admin" })).emails.length, 50);
      yield* decode({
        emails: ["guest@example.com"],
        role: "guest",
        guestAccessEndsAt: "2026-12-01T00:00:00Z",
      });
    }),
  );

  it.effect(
    "refuses empty, oversized, malformed emails, owner role, or end date on non-guest",
    () =>
      Effect.gen(function* () {
        yield* fails(decode({ emails: [], role: "member" }));
        const overMax = Array.from(
          { length: maxEmailInvitesPerBatch + 1 },
          (_, i) => `user${i}@example.com`,
        );
        yield* fails(decode({ emails: overMax, role: "member" }));
        yield* fails(decode({ emails: ["not-an-email"], role: "member" }));
        yield* fails(decode({ emails: ["alice@example.com"], role: "owner" }));
        yield* fails(
          decode({
            emails: ["alice@example.com"],
            role: "member",
            guestAccessEndsAt: "2026-12-01T00:00:00Z",
          }),
        );
      }),
  );
});
