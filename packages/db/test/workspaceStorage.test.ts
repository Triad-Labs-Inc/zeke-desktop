import { assert, describe, it } from "@effect/vitest";
import { storagePoolBytesPerMember, storagePoolMinimumBytes } from "@zeke/shared/storagePool";
import { drizzle as drizzleOnClient } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { Effect, Predicate, Result } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  forgetFiles,
  listChannelsOf,
  markFileReady,
  markUnsentFilesRemoving,
  readWorkspaceStorage,
  recordPiece,
  recordUploadId,
  sendMessage,
  startFileUpload,
  startRemovingUpload,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  deletedForTests,
  refuseDevelopmentDatabase,
  setWorkspaceStorageForTests,
  testDatabaseUrl,
  testDatabaseUrlFor,
  workspaceStorageForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, planTestTimeout, timeout } from "./testDatabase.ts";

/**
 * A workspace's file storage against the real local Postgres
 * (`workspaceStorage.ts`): the triggers' total through every way a file
 * row comes and goes, the pool's refusal at an upload's start (guests not
 * counted), two starts at once that only fit one, the owners' and admins'
 * read, and the migration's backfill on a database that already holds
 * files, twice to the same total.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Fernhill", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string) =>
    Effect.gen(function* () {
      const member = yield* memberOf(userId);
      const generalId = (yield* listChannelsOf(member))[0]?.id ?? "";
      return yield* findChannelAccess(member, generalId);
    });
  const start = (userId: string, size: number) =>
    Effect.flatMap(accessOf(userId), (access) =>
      startFileUpload(access, {
        name: "photo.png",
        size,
        width: null,
        height: null,
        installationId: null,
      }),
    );
  /** A started upload of `size` bytes by `userId`, completed: its id. */
  const upload = (userId: string, size: number) =>
    Effect.gen(function* () {
      const access = yield* accessOf(userId);
      const { fileId } = yield* start(userId, size);
      yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
      yield* recordPiece(access, { fileId, piece: 1, tag: "tag-1", kind: null });
      yield* markFileReady(access, fileId);
      return fileId;
    });
  const used = workspaceStorageForTests(workspace.id);
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    add,
    memberOf,
    accessOf,
    start,
    upload,
    used,
  };
});

const failsWith = <A, E, R>(effect: Effect.Effect<A, E, R>, tag: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(effect);
    assert.isTrue(
      Result.isFailure(result) && Predicate.isTagged(result.failure, tag),
      `expected a failure tagged ${tag}`,
    );
    return result;
  });

describe("a workspace's file storage", () => {
  it.live(
    "counts a file from its start until it is removing or deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // A workspace's row is made by its first file.
          assert.strictEqual(yield* team.used, null);
          const access = yield* team.accessOf(team.ada);
          // An upload counts the size it declared from its start.
          const removed = yield* team.start(team.ada, 100);
          assert.strictEqual(yield* team.used, 100);
          const sent = yield* team.upload(team.ada, 20);
          assert.strictEqual(yield* team.used, 120);
          // Sending it changes nothing.
          const message = yield* sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text: "",
            reply: null,
            fileIds: [sent],
          });
          assert.strictEqual(yield* team.used, 120);
          // The uploader's removal frees it at once, and forgetting the row
          // changes nothing more.
          yield* startRemovingUpload(access, removed.fileId);
          assert.strictEqual(yield* team.used, 20);
          // Deleting the message frees its files.
          const deleted = yield* deleteMessage(access, { messageId: message.message.id }).pipe(
            Effect.flatMap(deletedForTests),
          );
          assert.lengthOf(deleted.removedFiles, 1);
          assert.strictEqual(yield* team.used, 0);
          // The sweep's mark of an old unsent upload frees it.
          const old = yield* team.upload(team.linus, 7);
          assert.strictEqual(yield* team.used, 7);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update message_files set created_at = now() - interval '25 hours' where id = ${old}`,
          );
          yield* markUnsentFilesRemoving(100, { workspaceId: team.workspaceId });
          assert.strictEqual(yield* team.used, 0);
          yield* drizzle.execute(
            sql`update message_files set removing_at = now() - interval '2 hours'
              where workspace_id = ${team.workspaceId}`,
          );
          yield* forgetFiles([removed.fileId, sent, old]);
          assert.strictEqual(yield* team.used, 0);
          // A row deleted before it was removing frees its size too, and the
          // total never goes below 0.
          const dropped = yield* team.upload(team.linus, 9);
          yield* setWorkspaceStorageForTests(team.workspaceId, 4);
          yield* drizzle.execute(sql`delete from message_files where id = ${dropped}`);
          assert.strictEqual(yield* team.used, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an upload the pool cannot take, counting owners, admins and members, not guests",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.add("Guest", "guest");
          // Three who count: the owner, Ada and Linus.
          const limit = Math.max(storagePoolMinimumBytes, 3 * storagePoolBytesPerMember);
          yield* setWorkspaceStorageForTests(team.workspaceId, limit - 10);
          // Exactly to the limit is taken.
          yield* team.start(team.ada, 10);
          assert.strictEqual(yield* team.used, limit);
          const refused = yield* failsWith(team.start(team.linus, 1), "StoragePoolFull");
          if (Result.isFailure(refused) && Predicate.isTagged(refused.failure, "StoragePoolFull")) {
            assert.deepInclude(refused.failure, { workspaceName: "Fernhill" });
          }
          assert.strictEqual(yield* team.used, limit);
          // A new member grows the pool.
          const grace = yield* team.add("Grace", "admin");
          yield* team.start(grace, 1);
          assert.strictEqual(yield* team.used, limit + 1);

          // The owner's and admins' read; a member's is refused.
          const owner = yield* team.memberOf(team.owner);
          assert.deepStrictEqual(yield* readWorkspaceStorage(owner), {
            usedBytes: limit + 1,
            limitBytes: 4 * storagePoolBytesPerMember,
            members: 4,
          });
          yield* failsWith(
            Effect.flatMap(team.memberOf(team.ada), readWorkspaceStorage),
            "WorkspaceRoleNotAllowed",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps the minimum for a small workspace, and answers 0 for one with no file",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Solo");
          const workspace = yield* createWorkspace({ name: "Solo", userId: owner });
          const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: owner });
          assert.deepStrictEqual(yield* readWorkspaceStorage(member), {
            usedBytes: 0,
            limitBytes: storagePoolMinimumBytes,
            members: 1,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "lets only one of two starts at once through when the pool takes one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const limit = 3 * storagePoolBytesPerMember;
          yield* setWorkspaceStorageForTests(team.workspaceId, limit - 15);
          // Two people, so the person's upload lock does not order them:
          // only the storage row does.
          const results = yield* Effect.all(
            [Effect.result(team.start(team.ada, 10)), Effect.result(team.start(team.linus, 10))],
            { concurrency: 2 },
          );
          assert.strictEqual(results.filter(Result.isSuccess).length, 1);
          const failure = results.find(Result.isFailure);
          assert.isTrue(
            failure !== undefined && Predicate.isTagged(failure.failure, "StoragePoolFull"),
          );
          assert.strictEqual(yield* team.used, limit - 5);
        }),
      ),
    timeout,
  );
});

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));
const isStorageMigration = (name: string) => name.includes("_workspace_storage");
const scratchName = () => `zeke_plan_${Date.now()}_${crypto.randomUUID().replaceAll("-", "")}`;
const withClient = async <A>(url: string, run: (client: Client) => Promise<A>) => {
  const client = new Client({ connectionString: refuseDevelopmentDatabase(url) });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
};
const totals = (client: Client) =>
  client
    .query<{ workspace_id: string; used_bytes: string }>(
      "select workspace_id, used_bytes::text from workspace_storage order by workspace_id",
    )
    .then((answer) => answer.rows);

/** One raw `doc_images` row's values, for the migration's tests. */
const imageValues = (workspaceId: string, size: number, removing = false) => {
  const id = crypto.randomUUID();
  return `('${id}', '${workspaceId}', 'doc-images/${workspaceId}/${id}', 'image/png', ${size}, 10, 10, '${removing ? "removing" : "ready"}', ${removing ? "now()" : "null"})`;
};

describe("the migration of workspace storage", () => {
  it.live(
    "fills every workspace's total from the rows that count, and runs twice to the same totals",
    () =>
      Effect.promise(async () => {
        const name = scratchName();
        const url = testDatabaseUrlFor(name);
        const before = mkdtempSync(join(tmpdir(), "zeke-storage-"));
        await withClient(testDatabaseUrl, (admin) => admin.query(`create database "${name}"`));
        try {
          for (const entry of readdirSync(migrationsFolder)) {
            if (!isStorageMigration(entry)) {
              cpSync(join(migrationsFolder, entry), join(before, entry), { recursive: true });
            }
          }
          await withClient(url, (client) =>
            migrate(drizzleOnClient({ client }), { migrationsFolder: before }),
          );
          const [busy = "", empty = ""] = [crypto.randomUUID(), crypto.randomUUID()].toSorted();
          const channel = crypto.randomUUID();
          await withClient(url, async (client) => {
            // Raw rows: their foreign keys are not the point.
            await client.query("set session_replication_role = replica");
            await client.query(
              `insert into workspaces (id, name, created_by) values
                ('${busy}', 'Busy', 'nobody'), ('${empty}', 'Empty', 'nobody')`,
            );
            await client.query(
              `insert into message_files (workspace_id, channel_id, name, size, status, removing_at)
              values
                ('${busy}', '${channel}', 'a', 100, 'uploading', null),
                ('${busy}', '${channel}', 'b', 20, 'ready', null),
                ('${busy}', '${channel}', 'c', 5000, 'removing', now())`,
            );
          });

          await withClient(url, (client) =>
            migrate(drizzleOnClient({ client }), { migrationsFolder }),
          );

          const result = await withClient(url, async (client) => {
            const first = await totals(client);
            const trigger = readFileSync(
              join(
                migrationsFolder,
                readdirSync(migrationsFolder).find((entry) =>
                  entry.endsWith("_workspace_storage_trigger"),
                ) ?? "",
                "migration.sql",
              ),
              "utf8",
            );
            // In one transaction, as a migration runs (its lock needs one).
            await client.query("begin");
            for (const statement of trigger.split("--> statement-breakpoint")) {
              await client.query(statement);
            }
            await client.query("commit");
            const again = await totals(client);
            // The triggers count from then on.
            await client.query(
              `insert into message_files (workspace_id, channel_id, name, size) values
                ('${empty}', '${channel}', 'd', 3)`,
            );
            const after = await totals(client);
            return { first, again, after };
          });
          assert.deepStrictEqual(result.first, [
            { workspace_id: busy, used_bytes: "120" },
            { workspace_id: empty, used_bytes: "0" },
          ]);
          assert.deepStrictEqual(result.again, result.first);
          assert.deepStrictEqual(result.after, [
            { workspace_id: busy, used_bytes: "120" },
            { workspace_id: empty, used_bytes: "3" },
          ]);
        } finally {
          rmSync(before, { recursive: true, force: true });
          await withClient(testDatabaseUrl, (admin) =>
            admin.query(`drop database if exists "${name}" with (force)`),
          );
        }
      }),
    planTestTimeout,
  );

  it.live(
    "counts doc images too: the backfill adds both tables' rows, and the triggers count from then on",
    () =>
      Effect.promise(async () => {
        const name = scratchName();
        const url = testDatabaseUrlFor(name);
        await withClient(testDatabaseUrl, (admin) => admin.query(`create database "${name}"`));
        try {
          await withClient(url, (client) =>
            migrate(drizzleOnClient({ client }), { migrationsFolder }),
          );
          const [busy = "", other = ""] = [crypto.randomUUID(), crypto.randomUUID()].toSorted();
          const channel = crypto.randomUUID();
          const result = await withClient(url, async (client) => {
            // Raw rows: their foreign keys are not the point.
            await client.query("set session_replication_role = replica");
            await client.query(
              `insert into workspaces (id, name, created_by) values
                ('${busy}', 'Busy', 'nobody'), ('${other}', 'Other', 'nobody')`,
            );
            await client.query(
              `insert into message_files (workspace_id, channel_id, name, size, status, removing_at)
              values ('${busy}', '${channel}', 'a', 100, 'ready', null)`,
            );
            await client.query(
              `insert into doc_images
                (id, workspace_id, r2_key, mime_type, size, width, height, status, removing_at)
              values ${imageValues(busy, 7)}, ${imageValues(busy, 4000, true)}, ${imageValues(other, 30)}`,
            );
            // Replica mode fires no trigger: the totals are wrong until the backfill.
            await client.query("set session_replication_role = origin");
            await client.query(
              `insert into workspace_storage (workspace_id, used_bytes)
              values ('${busy}', 999), ('${other}', 999)`,
            );
            const trigger = readFileSync(
              join(
                migrationsFolder,
                readdirSync(migrationsFolder).find((entry) =>
                  entry.endsWith("_doc_images_workspace_storage"),
                ) ?? "",
                "migration.sql",
              ),
              "utf8",
            );
            const runTrigger = async () => {
              await client.query("begin");
              for (const statement of trigger.split("--> statement-breakpoint")) {
                await client.query(statement);
              }
              await client.query("commit");
            };
            await runTrigger();
            const first = await totals(client);
            await runTrigger();
            const again = await totals(client);
            const added = crypto.randomUUID();
            await client.query(
              `insert into doc_images (id, workspace_id, r2_key, mime_type, size, width, height)
              values ('${added}', '${other}', 'doc-images/${other}/${added}', 'image/gif', 5, 1, 1)`,
            );
            const inserted = await totals(client);
            await client.query(
              `update doc_images set status = 'removing', removing_at = now()
              where workspace_id = '${other}'`,
            );
            const marked = await totals(client);
            await client.query(`delete from doc_images where workspace_id = '${other}'`);
            const deleted = await totals(client);
            return { first, again, inserted, marked, deleted };
          });
          assert.deepStrictEqual(result.first, [
            { workspace_id: busy, used_bytes: "107" },
            { workspace_id: other, used_bytes: "30" },
          ]);
          assert.deepStrictEqual(result.again, result.first);
          assert.deepStrictEqual(result.inserted[1], { workspace_id: other, used_bytes: "35" });
          assert.deepStrictEqual(result.marked[1], { workspace_id: other, used_bytes: "0" });
          assert.deepStrictEqual(result.deleted[1], { workspace_id: other, used_bytes: "0" });
        } finally {
          await withClient(testDatabaseUrl, (admin) =>
            admin.query(`drop database if exists "${name}" with (force)`),
          );
        }
      }),
    planTestTimeout,
  );
});
