import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  AcceptedInvite,
  ChangeMemberRequest,
  CreatedInvite,
  CreateInviteRequest,
  desktopInviteLink,
  desktopLinkScheme,
  InviteCodeRequest,
  inviteCodeMaxLength,
  InviteList,
  InviteNotFound,
  invitePageLink,
  InvitePreview,
  MemberList,
  MemberNotFound,
  workspaceInvitePath,
  workspaceInvitesPath,
  workspaceMemberPath,
  workspaceMembersPath,
  leaveWorkspacePath,
} from "../src/index.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const inviteId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

describe("the member and invite paths", () => {
  it("name the routes under one workspace", () => {
    assert.strictEqual(workspaceMembersPath(workspaceId), `/api/workspaces/${workspaceId}/members`);
    assert.strictEqual(
      workspaceMemberPath(workspaceId, "user 1/2"),
      `/api/workspaces/${workspaceId}/members/user%201%2F2`,
    );
    assert.strictEqual(leaveWorkspacePath(workspaceId), `/api/workspaces/${workspaceId}/leave`);
    assert.strictEqual(workspaceInvitesPath(workspaceId), `/api/workspaces/${workspaceId}/invites`);
    assert.strictEqual(
      workspaceInvitePath(workspaceId, inviteId),
      `/api/workspaces/${workspaceId}/invites/${inviteId}`,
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

describe("MemberList", () => {
  it.effect("decodes dates and encodes back unchanged", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "MemberList",
        members: [
          {
            _tag: "Member",
            userId: "u1",
            name: "Ada",
            email: "ada@example.com",
            image: null,
            role: "guest",
            accessEndsAt: "2026-12-01T00:00:00.000Z",
            joinedAt: "2026-11-01T10:00:00.000Z",
          },
        ],
      } as const;
      const list = yield* Schema.decodeEffect(MemberList)(encoded);
      assert.strictEqual(list.members[0]?.role, "guest");
      assert.deepStrictEqual(yield* Schema.encodeEffect(MemberList)(list), encoded);
    }),
  );
});

describe("ChangeMemberRequest", () => {
  const decode = Schema.decodeUnknownEffect(ChangeMemberRequest);

  it.effect("accepts exactly one change", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decode({ role: "admin" }), { role: "admin" });
      const cleared = yield* decode({ accessEndsAt: null });
      assert.deepStrictEqual(cleared, { accessEndsAt: null });
      const set = yield* decode({ accessEndsAt: "2026-12-01T00:00:00Z" });
      assert.isTrue("accessEndsAt" in set && set.accessEndsAt !== null);
    }),
  );

  it.effect("refuses no change, two changes, the owner role and a bad date", () =>
    Effect.gen(function* () {
      yield* fails(decode({}));
      yield* fails(decode({ role: "member", accessEndsAt: null }));
      yield* fails(decode({ role: "owner" }));
      yield* fails(decode({ role: "superuser" }));
      yield* fails(decode({ accessEndsAt: "next tuesday" }));
    }),
  );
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

  it.effect("encode the errors as their tag and message", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(InviteNotFound)(new InviteNotFound({ message: "Gone." })),
        { _tag: "InviteNotFound", message: "Gone." },
      );
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(MemberNotFound)(new MemberNotFound({ message: "Gone." })),
        { _tag: "MemberNotFound", message: "Gone." },
      );
    }),
  );
});
