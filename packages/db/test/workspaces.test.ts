import { assert, describe, it } from "@effect/vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Cause, Effect, Exit, Redacted } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  DatabaseError,
  findWorkspaceMember,
  listWorkspacesOf,
  localDatabaseUrl,
  makeDatabase,
  NotAWorkspaceMember,
  renameWorkspace,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { users, workspaceMembers, workspaces } from "../src/schema.ts";
import { addWorkspaceMemberForTests, deleteWorkspacesOfUserForTests } from "../src/testing.ts";

/**
 * These tests use the real local Postgres, so they fail when it is down. Start
 * it and apply the migrations first: `pnpm db:up && pnpm db:migrate`. They run
 * on the real clock (`it.live`) and delete the users and workspaces they
 * create.
 */

const timeout = 10_000;

/** Builds the database at `url` and provides it to `effect`. */
const atDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, Database>) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    return yield* effect.pipe(Effect.provideService(Database, database));
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

const atLocalDatabase = <A, E>(effect: Effect.Effect<A, E, Database>) =>
  atDatabase(localDatabaseUrl, effect);

/**
 * Inserts a user straight into `users`, as the foreign keys need one. The
 * server's tests create users through Better Auth; this package has no
 * Better Auth.
 */
const insertUser = (name: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const id = `test-${crypto.randomUUID()}`;
    yield* drizzle
      .insert(users)
      .values({ id, name, email: `${name.toLowerCase()}-${id}@test.invalid` });
    return id;
  });

/** Deletes test users and every workspace they created or belong to. */
const deleteUsers = (...userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const userId of userIds) {
      yield* deleteWorkspacesOfUserForTests(userId);
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.delete(users).where(inArray(users.id, [...userIds]));
  });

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

          yield* deleteUsers(ada);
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
        const splitUrl = `${localDatabaseUrl}&options=${encodeURIComponent(searchPath)}`;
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
            { id: first.id, name: "First", role: "owner" },
            { id: second.id, name: "Second", role: "owner" },
            { id: graces.id, name: "Grace's", role: "guest" },
          ]);
          assert.deepStrictEqual(yield* listWorkspacesOf(grace), [
            { id: graces.id, name: "Grace's", role: "owner" },
          ]);

          yield* deleteUsers(ada, grace);
        }),
      ),
    timeout,
  );
});

describe("findWorkspaceMember", () => {
  it.live(
    "returns the member with their role and the workspace's name",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          assert.strictEqual(member.workspaceId, created.id);
          assert.strictEqual(member.userId, ada);
          assert.strictEqual(member.role, "owner");
          assert.strictEqual(member.workspaceName, "Engines");
          yield* deleteUsers(ada);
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

          yield* deleteUsers(ada, grace);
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
          assert.deepStrictEqual(renamed, { id: created.id, name: "New", role: "owner" });
          assert.strictEqual(yield* storedName(created.id), "New");
          const after = yield* storedUpdatedAt(created.id);
          assert.isAbove(after?.getTime() ?? 0, before?.getTime() ?? Number.POSITIVE_INFINITY);
          yield* deleteUsers(ada);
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
          yield* deleteUsers(ada, ...others);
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
          yield* deleteUsers(ada);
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
          yield* deleteUsers(ada, grace);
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
          yield* deleteUsers(ada);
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
            { id: created.id, name: "Team", role: "admin" },
          ]);

          yield* deleteUsers(grace);
        }),
      ),
    timeout,
  );
});
