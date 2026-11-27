import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  ChangeMemberRequest,
  leaveWorkspacePath,
  MemberList,
  MemberNotFound,
  workspaceMemberPath,
  workspaceMembersPath,
  workspacePath,
} from "../src/index.ts";
import { storableEdgeDates, unstorableDates } from "./guestAccessDates.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";

describe("the workspace and member paths", () => {
  it("name the routes under one workspace", () => {
    assert.strictEqual(workspacePath(workspaceId), `/api/workspaces/${workspaceId}`);
    assert.strictEqual(workspaceMembersPath(workspaceId), `/api/workspaces/${workspaceId}/members`);
    assert.strictEqual(
      workspaceMemberPath(workspaceId, "user1"),
      `/api/workspaces/${workspaceId}/members/user1`,
    );
    assert.strictEqual(leaveWorkspacePath(workspaceId), `/api/workspaces/${workspaceId}/leave`);
  });

  it("percent-encode every value into its own segment", () => {
    assert.strictEqual(workspacePath("a/b?c"), "/api/workspaces/a%2Fb%3Fc");
    assert.strictEqual(workspaceMembersPath("a/b"), "/api/workspaces/a%2Fb/members");
    assert.strictEqual(
      workspaceMemberPath("a/b", "user 1/2"),
      "/api/workspaces/a%2Fb/members/user%201%2F2",
    );
    assert.strictEqual(leaveWorkspacePath("../x"), "/api/workspaces/..%2Fx/leave");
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

  it.effect("refuses an end date whose year Postgres cannot store", () =>
    Effect.gen(function* () {
      for (const accessEndsAt of unstorableDates) {
        yield* fails(decode({ accessEndsAt }));
      }
      for (const accessEndsAt of storableEdgeDates) {
        yield* decode({ accessEndsAt });
      }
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

describe("MemberNotFound", () => {
  it.effect("encodes as its tag and message", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(MemberNotFound)(new MemberNotFound({ message: "Gone." })),
        { _tag: "MemberNotFound", message: "Gone." },
      );
    }),
  );
});
