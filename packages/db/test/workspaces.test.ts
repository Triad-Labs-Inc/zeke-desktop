import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Cause, Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  DatabaseError,
  findWorkspaceMember,
  listWorkspacesOf,
  NotAWorkspaceMember,
  renameWorkspace,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { users, workspaceMembers, workspaces } from "../src/schema.ts";
import { addWorkspaceMemberForTests, testDatabaseUrl } from "../src/testing.ts";
import { atDatabase, atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * These tests use the test database of the real local Postgres, so they fail
 * when it is down. Start it first: `pnpm db:up`. They run
 * on the real clock (`it.live`) and delete the users and workspaces they
 * create.
 */

/** The stored name of a workspace, read straight from the table. */
const storedName = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return rows[0]?.name;
  });

/** When a workspace was last updated, read straight from the table. */
const storedUpdatedAt = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ updatedAt: workspaces.updatedAt })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return rows[0]?.updatedAt;
  });

describe("createWorkspace", () => {
  it.live(
    "writes the workspace and the creator's owner row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Analytical Engines", userId: ada });
          assert.strictEqual(created.name, "Analytical Engines");
          assert.strictEqual(created.role, "owner");

          const drizzle = drizzleOf(yield* Database);
          const workspaceRows = yield* drizzle
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, created.id));
          assert.strictEqual(workspaceRows.length, 1);
          assert.strictEqual(workspaceRows[0]?.createdBy, ada);

          const memberRows = yield* drizzle
            .select()
            .from(workspaceMembers)
            .where(eq(workspaceMembers.workspaceId, created.id));
          assert.deepStrictEqual(
            memberRows.map((row) => ({ userId: row.userId, role: row.role })),
            [{ userId: ada, role: "owner" }],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "writes neither row when the member insert fails",
    () =>
      Effect.gen(function* () {
        // To fail the second insert after the first one succeeded, the
        // operation runs with a search path that finds `workspaces` in a
        // throwaway schema, a copy without foreign keys, and
        // `workspace_members` in the real one. The new workspace then exists
        // only in the copy, so the member row's foreign key to the real
        // `workspaces` fails.
        const schema = `zeke_test_${crypto.randomUUID().replaceAll("-", "")}`;
        yield* atLocalDatabase(
          Effect.gen(function* () {
            const drizzle = drizzleOf(yield* Database);
            yield* drizzle.execute(`create schema ${schema}`);
            yield* drizzle.execute(
              `create table ${schema}.workspaces (like public.workspaces including defaults)`,
            );
          }),
        );

        const searchPath = `-c search_path=${schema},public`;
        const splitUrl = `${testDatabaseUrl}&options=${encodeURIComponent(searchPath)}`;
        const name = `Rolled back ${crypto.randomUUID()}`;

        const result = yield* atDatabase(
          splitUrl,
          Effect.gen(function* () {
            const ada = yield* insertUser("Ada");
            const error = yield* Effect.flip(createWorkspace({ name, userId: ada }));
            const drizzle = drizzleOf(yield* Database);
            // Unqualified, so this reads the copy the first insert wrote to.
            const left = yield* drizzle.select().from(workspaces).where(eq(workspaces.name, name));
            yield* drizzle.delete(users).where(eq(users.id, ada));
            return { error, left };
          }),
        ).pipe(
          Effect.ensuring(
            atLocalDatabase(
              Effect.gen(function* () {
                const drizzle = drizzleOf(yield* Database);
                yield* drizzle.execute(`drop schema ${schema} cascade`);
              }),
            ).pipe(Effect.orDie),
          ),
        );

        assert.instanceOf(result.error, DatabaseError);
        assert.strictEqual(result.error.reason, "query");
        // The second insert ran and failed, so the first one had succeeded.
        assert.include(
          Cause.pretty(Cause.fail(result.error)),
          "workspace_members_workspace_id_workspaces_id_fkey",
        );
        // And the first insert's row was rolled back with it.
        assert.strictEqual(result.left.length, 0);
      }),
    timeout,
  );
});

describe("listWorkspacesOf", () => {
  it.live(
    "returns only the person's own workspaces, with their role, oldest first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const first = yield* createWorkspace({ name: "First", userId: ada });
          const second = yield* createWorkspace({ name: "Second", userId: ada });
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          yield* addWorkspaceMemberForTests({ workspaceId: graces.id, userId: ada, role: "guest" });

          assert.deepStrictEqual(yield* listWorkspacesOf(ada), [
            {
              id: first.id,
              name: "First",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
            },
            {
              id: second.id,
              name: "Second",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
            },
            {
              id: graces.id,
              name: "Grace's",
              role: "guest",
              linkPreviews: true,
              messageRetention: "forever",
            },
          ]);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), [
            {
              id: graces.id,
              name: "Grace's",
              role: "owner",
              linkPreviews: true,
              messageRetention: "forever",
            },
          ]);
        }),
      ),
    timeout,
  );
});

describe("findWorkspaceMember", () => {
  it.live(
    "returns the member with their role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          assert.strictEqual(member.workspaceId, created.id);
          assert.strictEqual(member.userId, ada);
          assert.strictEqual(member.role, "owner");
        }),
      ),
    timeout,
  );

  it.live(
    "fails the same way for a non-member, a workspace that does not exist and a malformed id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const adas = yield* createWorkspace({ name: "Ada's", userId: ada });

          const errors = [
            yield* Effect.flip(findWorkspaceMember({ workspaceId: adas.id, userId: grace })),
            yield* Effect.flip(
              findWorkspaceMember({ workspaceId: crypto.randomUUID(), userId: grace }),
            ),
            yield* Effect.flip(findWorkspaceMember({ workspaceId: "not-a-uuid", userId: grace })),
          ];
          for (const error of errors) {
            assert.instanceOf(error, NotAWorkspaceMember);
            // The error holds only its tag, so nothing in it tells the cases apart.
            assert.deepStrictEqual(Object.keys(error), ["_tag"]);
          }
        }),
      ),
    timeout,
  );
});

describe("a guest's end date", () => {
  it.live(
    "makes findWorkspaceMember and listWorkspacesOf treat an expired guest as not a member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const linus = yield* insertUser("Linus");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const past = new Date(Date.now() - 60_000);
          const future = new Date(Date.now() + 60 * 60_000);
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: grace,
            role: "guest",
            accessEndsAt: past,
          });
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: linus,
            role: "guest",
            accessEndsAt: future,
          });

          const error = yield* Effect.flip(
            findWorkspaceMember({ workspaceId: created.id, userId: grace }),
          );
          assert.instanceOf(error, NotAWorkspaceMember);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), []);

          // An end date still ahead changes nothing yet.
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: linus });
          assert.strictEqual(member.role, "guest");
          assert.deepStrictEqual(yield* listWorkspacesOf(linus), [
            {
              id: created.id,
              name: "Engines",
              role: "guest",
              linkPreviews: true,
              messageRetention: "forever",
            },
          ]);
        }),
      ),
    timeout,
  );
});

describe("renameWorkspace", () => {
  it.live(
    "renames for the owner, and moves updated_at forward",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Old", userId: ada });
          const before = yield* storedUpdatedAt(created.id);
          // `created_at` and `updated_at` have microseconds; the rename's
          // stamp has milliseconds. Let at least one pass.
          yield* Effect.sleep("10 millis");
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const renamed = yield* renameWorkspace(member, "New");
          assert.deepStrictEqual(renamed, {
            id: created.id,
            name: "New",
            role: "owner",
            linkPreviews: true,
            messageRetention: "forever",
          });
          assert.strictEqual(yield* storedName(created.id), "New");
          const after = yield* storedUpdatedAt(created.id);
          assert.isAbove(after?.getTime() ?? 0, before?.getTime() ?? Number.POSITIVE_INFINITY);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an admin, a member and a guest, and leaves the name",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Kept", userId: ada });
          const others: Array<string> = [];
          for (const role of ["admin", "member", "guest"] as const) {
            const other = yield* insertUser(role);
            others.push(other);
            yield* addWorkspaceMemberForTests({ workspaceId: created.id, userId: other, role });
            const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: other });
            assert.strictEqual(member.role, role);
            const error = yield* Effect.flip(renameWorkspace(member, "Taken over"));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.strictEqual(yield* storedName(created.id), "Kept");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an owner whose row was removed after the check",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Kept", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .delete(workspaceMembers)
            .where(
              and(eq(workspaceMembers.workspaceId, created.id), eq(workspaceMembers.userId, ada)),
            );
          const error = yield* Effect.flip(renameWorkspace(member, "Too late"));
          assert.instanceOf(error, NotAWorkspaceMember);
          assert.strictEqual(yield* storedName(created.id), "Kept");
        }),
      ),
    timeout,
  );
});

describe("the workspace tables", () => {
  it.live(
    "refuse a role outside the four",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Roles", userId: ada });
          // The column's TypeScript type allows only the four roles, so this
          // insert is plain SQL.
          const drizzle = drizzleOf(yield* Database);
          const exit = yield* Effect.exit(
            drizzle.execute(
              sql`insert into workspace_members (workspace_id, user_id, role) values (${created.id}, ${grace}, 'superuser')`,
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a second row for the same person in the same workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Once", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({ workspaceId: created.id, userId: ada, role: "member" }),
          );
          assert.isTrue(Exit.isFailure(exit));
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a second owner in the same workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "One owner", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({ workspaceId: created.id, userId: grace, role: "owner" }),
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "workspace_members_one_owner_idx");
          // Owners of different workspaces are fine.
          yield* createWorkspace({ name: "Grace's own", userId: grace });
        }),
      ),
    timeout,
  );

  it.live(
    "refuse an end date on anyone but a guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Dates", userId: ada });
          const exit = yield* Effect.exit(
            addWorkspaceMemberForTests({
              workspaceId: created.id,
              userId: grace,
              role: "member",
              accessEndsAt: new Date(Date.now() + 60_000),
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "workspace_members_access_ends_at_check");
        }),
      ),
    timeout,
  );

  it.live(
    "keep a workspace when the user who created it is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const created = yield* createWorkspace({ name: "Team", userId: ada });
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: grace,
            role: "admin",
          });

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, ada));

          const rows = yield* drizzle
            .select({ createdBy: workspaces.createdBy })
            .from(workspaces)
            .where(eq(workspaces.id, created.id));
          assert.deepStrictEqual(rows, [{ createdBy: null }]);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), [
            {
              id: created.id,
              name: "Team",
              role: "admin",
              linkPreviews: true,
              messageRetention: "forever",
            },
          ]);
        }),
      ),
    timeout,
  );
});
