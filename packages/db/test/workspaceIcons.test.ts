import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  clearWorkspaceIcon,
  createWorkspace,
  deleteWorkspace,
  findWorkspaceIcon,
  findWorkspaceMember,
  listWorkspacesOf,
  renameWorkspace,
  setWorkspaceIcon,
  setWorkspaceIconFromSlack,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * A workspace's picture: the key, version and removal mark on its row.
 * These tests use the real local Postgres (`pnpm db:up`).
 */

/** A new workspace owned by a new person, with that person's membership. */
const ownedWorkspace = Effect.gen(function* () {
  const ada = yield* insertUser("Ada");
  const created = yield* createWorkspace({ name: "Engines", userId: ada });
  const owner = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
  return { created, owner, ada };
});

const key = (name: string) => `workspaces/test/icon/${name}.png`;

describe("A workspace's picture", () => {
  it.live(
    "starts with none, and a new workspace says so",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { created, owner, ada } = yield* ownedWorkspace;
          assert.strictEqual(created.iconVersion, null);
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: null,
            version: 0,
            dismissed: false,
          });
          const [listed] = yield* listWorkspacesOf(ada);
          assert.strictEqual(listed?.iconVersion, null);
        }),
      ),
    timeout,
  );

  it.live(
    "is set by an owner or admin, with a new version each time and the old key handed back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { created, owner, ada } = yield* ownedWorkspace;
          const first = yield* setWorkspaceIcon(owner, key("first"));
          assert.strictEqual(first.workspace.iconVersion, 1);
          assert.strictEqual(first.workspace.role, "owner");
          assert.strictEqual(first.replacedKey, null);
          assert.isTrue(first.changed);

          const grace = yield* insertUser("Grace");
          yield* addWorkspaceMemberForTests({
            workspaceId: created.id,
            userId: grace,
            role: "admin",
          });
          const admin = yield* findWorkspaceMember({ workspaceId: created.id, userId: grace });
          const second = yield* setWorkspaceIcon(admin, key("second"));
          assert.strictEqual(second.workspace.iconVersion, 2);
          assert.strictEqual(second.replacedKey, key("first"));

          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: key("second"),
            version: 2,
            dismissed: false,
          });
          const [listed] = yield* listWorkspacesOf(ada);
          assert.strictEqual(listed?.iconVersion, 2);
          // Every answer that carries the workspace carries its picture.
          const renamed = yield* renameWorkspace(owner, "Renamed");
          assert.strictEqual(renamed.iconVersion, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "is removed by an owner or admin, marked removed, with a version past every earlier one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { owner, ada } = yield* ownedWorkspace;
          yield* setWorkspaceIcon(owner, key("first"));
          const cleared = yield* clearWorkspaceIcon(owner);
          assert.strictEqual(cleared.workspace.iconVersion, null);
          assert.strictEqual(cleared.replacedKey, key("first"));
          assert.isTrue(cleared.changed);
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: null,
            version: 2,
            dismissed: true,
          });
          const [listed] = yield* listWorkspacesOf(ada);
          assert.strictEqual(listed?.iconVersion, null);

          // A picture added after the removal clears the mark, at a new version.
          const again = yield* setWorkspaceIcon(owner, key("again"));
          assert.strictEqual(again.workspace.iconVersion, 3);
          assert.strictEqual(again.replacedKey, null);
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: key("again"),
            version: 3,
            dismissed: false,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "removed while there is none, is marked removed but keeps its version",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { owner } = yield* ownedWorkspace;
          const cleared = yield* clearWorkspaceIcon(owner);
          assert.isFalse(cleared.changed);
          assert.strictEqual(cleared.replacedKey, null);
          assert.strictEqual(cleared.workspace.iconVersion, null);
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: null,
            version: 0,
            dismissed: true,
          });
          // Slack never brings one back after it.
          assert.isFalse(yield* setWorkspaceIconFromSlack(owner, key("slack")));

          yield* setWorkspaceIcon(owner, key("first"));
          yield* clearWorkspaceIcon(owner);
          const again = yield* clearWorkspaceIcon(owner);
          assert.isFalse(again.changed);
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: null,
            version: 2,
            dismissed: true,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a member and a guest, and changes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { created, owner } = yield* ownedWorkspace;
          yield* setWorkspaceIcon(owner, key("kept"));
          for (const role of ["member", "guest"] as const) {
            const other = yield* insertUser(role);
            yield* addWorkspaceMemberForTests({ workspaceId: created.id, userId: other, role });
            const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: other });
            assert.instanceOf(
              yield* Effect.flip(setWorkspaceIcon(member, key("taken"))),
              WorkspaceRoleNotAllowed,
            );
            assert.instanceOf(
              yield* Effect.flip(clearWorkspaceIcon(member)),
              WorkspaceRoleNotAllowed,
            );
            // Anyone in it reads it.
            assert.strictEqual((yield* findWorkspaceIcon(member)).key, key("kept"));
          }
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: key("kept"),
            version: 1,
            dismissed: false,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "comes from Slack only while the workspace has none and nobody removed one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { owner } = yield* ownedWorkspace;
          assert.isTrue(yield* setWorkspaceIconFromSlack(owner, key("slack")));
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: key("slack"),
            version: 1,
            dismissed: false,
          });
          // Never over a picture it already has, Slack's or someone's.
          assert.isFalse(yield* setWorkspaceIconFromSlack(owner, key("slack-again")));
          yield* setWorkspaceIcon(owner, key("chosen"));
          assert.isFalse(yield* setWorkspaceIconFromSlack(owner, key("slack-again")));
          assert.strictEqual((yield* findWorkspaceIcon(owner)).key, key("chosen"));
          // Never back after a removal.
          yield* clearWorkspaceIcon(owner);
          assert.isFalse(yield* setWorkspaceIconFromSlack(owner, key("slack-again")));
          assert.deepStrictEqual(yield* findWorkspaceIcon(owner), {
            key: null,
            version: 3,
            dismissed: true,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "is handed back when the workspace is deleted, so its bytes can go",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { owner } = yield* ownedWorkspace;
          yield* setWorkspaceIcon(owner, key("doomed"));
          const deleted = yield* deleteWorkspace(owner);
          assert.strictEqual(deleted.iconKey, key("doomed"));
        }),
      ),
    timeout,
  );
});
