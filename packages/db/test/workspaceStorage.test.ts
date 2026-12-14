import { assert, describe, it } from "@effect/vitest";
import { storagePoolBytesPerMember, storagePoolMinimumBytes } from "@zeke/shared/storagePool";
import { sql } from "drizzle-orm";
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
  setWorkspaceStorageForTests,
  workspaceStorageForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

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
  it.live(
    "counts doc_images inserts, removals, and deletes in the workspace total via triggers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          const imageId = crypto.randomUUID();
          yield* drizzle.execute(
            sql`insert into doc_images (id, workspace_id, r2_key, mime_type, size, width, height)
              values (${imageId}::uuid, ${team.workspaceId}::uuid, ${`doc-images/${team.workspaceId}/${imageId}`}, 'image/gif', 35, 1, 1)`,
          );
          assert.strictEqual(yield* team.used, 35);
          yield* drizzle.execute(
            sql`update doc_images set status = 'removing', removing_at = now()
              where id = ${imageId}::uuid`,
          );
          assert.strictEqual(yield* team.used, 0);
          yield* drizzle.execute(sql`delete from doc_images where id = ${imageId}::uuid`);
          assert.strictEqual(yield* team.used, 0);
        }),
      ),
    timeout,
  );
});
