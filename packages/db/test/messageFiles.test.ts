import { assert, describe, it } from "@effect/vitest";
import {
  filePieceSize,
  fileUploadsPerMinute,
  fileWritesPerPiece,
  maxOpenUploads,
  maxPreviewWrites,
} from "@zeke/shared/messageFileRules";
import { eq, inArray, sql } from "drizzle-orm";
import { Effect, Predicate, Result } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addConversationPeople,
  type ChannelAccess,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  EditEmptiesMessage,
  editMessage,
  findChannelAccess,
  findOwnUpload,
  findReadableFile,
  findWorkspaceMember,
  forgetFiles,
  forgetUploadIds,
  listChannelsOf,
  listFilesToForget,
  listMessagesAfter,
  listMessagesBefore,
  listMessagesChangedAfter,
  listThreadReplies,
  markFileReady,
  markFilesOfDeletedRemoving,
  markUnsentFilesRemoving,
  MessageFileNotFound,
  MessageFileNotReady,
  NoChannelAccess,
  recordPiece,
  recordPreview,
  recordUploadId,
  sendMessage,
  startConversation,
  startFileUpload,
  startPieceWrite,
  startPreviewWrite,
  startRemovingUpload,
  UploadLimitReached,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  filesOfDeletedStatement,
  slackCopiesOfDeletedStatement,
  filesToForgetQuery,
  unsentFilesQuery,
  uploadCountsStatement,
} from "../src/messageFiles.ts";
import { copyEntriesStatement } from "../src/historyCopy.ts";
import { pageQuery } from "../src/messageRows.ts";
import { mainListPageFilter } from "../src/messages.ts";
import { messageFiles, messages, type WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  deletedForTests,
  deleteMessageAsBeforeFilesForTests,
  insertRemovingFilesForTests,
} from "../src/testing.ts";
import {
  atLocalDatabase,
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The rows of message files against the real local Postgres: starting an
 * upload and its limits, pieces, completing, sending with files, reading
 * them in pages, who may download, deleting a message's files, the
 * sweep's steps, and the plans of their statements. The bytes are the
 * server's (its tests use an in-memory store); here only the rows.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  /** A complete upload of `size` bytes by `userId` in `channelId`: its id. */
  const upload = (
    userId: string,
    channelId: string,
    input: { readonly kind?: "png" | null; readonly size?: number; readonly ready?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const access = yield* accessOf(userId, channelId);
      const { fileId } = yield* startFileUpload(access, {
        name: "photo.png",
        size: input.size ?? 10,
        width: 4,
        height: 3,
        installationId: null,
      });
      yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
      yield* recordPiece(access, {
        fileId,
        piece: 1,
        tag: "tag-1",
        kind: input.kind === undefined ? "png" : input.kind,
      });
      if (input.ready !== false) {
        yield* markFileReady(access, fileId);
      }
      return fileId;
    });
  const send = (userId: string, channelId: string, text: string, fileIds: Array<string>) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null, fileIds }),
    );
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    upload,
    send,
  };
});

/** Runs `effect`, expecting it to fail with an error tagged `tag`. */
const failsWith = <A, E, R>(effect: Effect.Effect<A, E, R>, tag: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(effect);
    assert.isTrue(
      Result.isFailure(result) && Predicate.isTagged(result.failure, tag),
      `expected a failure tagged ${tag}`,
    );
  });

const rowOf = (fileId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle.select().from(messageFiles).where(eq(messageFiles.id, fileId));
    return row;
  });

/** Moves the rows' clocks back by `interval`, as if they were that old. */
const age = (
  fileIds: ReadonlyArray<string>,
  column: "created_at" | "removing_at",
  interval: string,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.execute(
      sql`update message_files set ${sql.raw(column)} = ${sql.raw(column)} - ${interval}::interval
        where id in ${fileIds}`,
    );
  });

describe("starting an upload", () => {
  it.live(
    "writes the row first, for someone who may post, and limits starts and open uploads",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const { fileId } = yield* startFileUpload(access, {
            name: "notes.txt",
            size: 5,
            width: null,
            height: null,
            installationId: null,
          });
          const row = yield* rowOf(fileId);
          assert.strictEqual(row?.status, "uploading");
          assert.strictEqual(row?.uploadId, null);
          assert.strictEqual(row?.workspaceId, team.workspaceId);
          assert.strictEqual(row?.channelId, team.generalId);
          assert.isTrue(yield* recordUploadId(access, { fileId, uploadId: "u-1" }));
          // Only once: a second id is never written over the first.
          assert.isFalse(yield* recordUploadId(access, { fileId, uploadId: "u-2" }));

          // Someone who only sees a public channel may read it, not upload.
          const owner = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.owner,
          });
          const open = yield* createChannel(owner, { name: "open", visibility: "public" });
          const viewer = yield* team.accessOf(team.linus, open.id);
          const refused = yield* Effect.result(
            startFileUpload(viewer, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            }),
          );
          assert.isTrue(Result.isFailure(refused));
          if (Result.isFailure(refused)) {
            assert.instanceOf(refused.failure, WorkspaceRoleNotAllowed);
          }

          // Open uploads: `maxOpenUploads` at once (one is open already),
          // counting complete uploads not sent yet as open too.
          const completed: Array<string> = [];
          for (let index = 1; index < maxOpenUploads; index += 1) {
            if (index % 2 === 0) {
              yield* startFileUpload(access, {
                name: "a",
                size: 1,
                width: null,
                height: null,
                installationId: null,
              });
            } else {
              completed.push(yield* team.upload(team.ada, team.generalId, { kind: null }));
            }
          }
          const startOne = Effect.result(
            startFileUpload(access, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            }),
          );
          const tooMany = yield* startOne;
          assert.isTrue(Result.isFailure(tooMany));
          if (Result.isFailure(tooMany)) {
            assert.instanceOf(tooMany.failure, UploadLimitReached);
            assert.propertyVal(tooMany.failure, "reason", "open");
          }
          // Sending a complete upload frees its place, and so does removing one.
          yield* team.send(team.ada, team.generalId, "", [completed[0] ?? ""]);
          assert.isTrue(Result.isSuccess(yield* startOne));
          yield* failsWith(
            startFileUpload(access, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            }),
            "UploadLimitReached",
          );
          yield* startRemovingUpload(access, completed[1] ?? "");
          assert.isTrue(Result.isSuccess(yield* startOne));

          // Starts per minute: Linus starts and removes until the limit, so
          // only the starts count, not the open uploads.
          const linusAccess = yield* team.accessOf(team.linus, team.generalId);
          for (let index = 0; index < fileUploadsPerMinute; index += 1) {
            const started = yield* startFileUpload(linusAccess, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            });
            yield* startRemovingUpload(linusAccess, started.fileId);
          }
          const tooFast = yield* Effect.result(
            startFileUpload(linusAccess, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            }),
          );
          assert.isTrue(Result.isFailure(tooFast));
          if (Result.isFailure(tooFast)) {
            assert.propertyVal(tooFast.failure, "reason", "per-minute");
          }

          // Starts sent and deleted at once still count: their rows stay
          // for the minute after their start.
          const grace = yield* team.add("Grace");
          const graceAccess = yield* team.accessOf(grace, team.generalId);
          for (let index = 0; index < fileUploadsPerMinute; index += 1) {
            const sentFile = yield* team.upload(grace, team.generalId, { kind: null });
            const sent = yield* team.send(grace, team.generalId, "", [sentFile]);
            const deleted = yield* deleteMessage(graceAccess, { messageId: sent.message.id }).pipe(
              Effect.flatMap(deletedForTests),
            );
            yield* forgetFiles(deleted.removedFiles.map((file) => file.fileId));
          }
          const stillCounted = yield* Effect.result(
            startFileUpload(graceAccess, {
              name: "a",
              size: 1,
              width: null,
              height: null,
              installationId: null,
            }),
          );
          assert.isTrue(Result.isFailure(stillCounted));
          if (Result.isFailure(stillCounted)) {
            assert.propertyVal(stillCounted.failure, "reason", "per-minute");
          }
        }),
      ),
    // Every start up to the limits, one after another: under a second alone,
    // several times that under `pnpm check` beside the desktop tests (AGENTS.md).
    timeout * 3,
  );
});

describe("pieces, the preview and completing", () => {
  it.live(
    "keeps every piece's tag, the kind of the first piece, and only while uploading",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const { fileId } = yield* startFileUpload(access, {
            name: "page.png",
            size: 20,
            width: 10,
            height: 10,
            installationId: null,
          });
          // Pieces stored at the same moment keep each other's tags.
          yield* Effect.all(
            [2, 3, 4, 5].map((piece) =>
              recordPiece(access, { fileId, piece, tag: `tag-${piece}`, kind: null }),
            ),
            { concurrency: "unbounded" },
          );
          // A piece sent again replaces its tag; the first decides the kind.
          yield* recordPiece(access, { fileId, piece: 2, tag: "tag-2b", kind: null });
          const first = yield* recordPiece(access, { fileId, piece: 1, tag: "tag-1", kind: null });
          assert.strictEqual(first.kind, null);
          const upload = yield* findOwnUpload(access, fileId);
          assert.deepStrictEqual(
            [...upload.pieces.entries()].toSorted(([a], [b]) => a - b),
            [
              [1, "tag-1"],
              [2, "tag-2b"],
              [3, "tag-3"],
              [4, "tag-4"],
              [5, "tag-5"],
            ],
          );
          // Not an image: the width and height the app gave are cleared,
          // and no preview is taken.
          const row = yield* rowOf(fileId);
          assert.strictEqual(row?.width, null);
          assert.strictEqual(row?.height, null);
          yield* failsWith(
            recordPreview(access, { fileId, number: 1, size: 100, kind: "png" }),
            "MessageFileNotReady",
          );

          // Someone else never finds it.
          const linus = yield* team.accessOf(team.linus, team.generalId);
          const notTheirs = yield* Effect.result(findOwnUpload(linus, fileId));
          assert.isTrue(Result.isFailure(notTheirs));
          if (Result.isFailure(notTheirs)) {
            assert.instanceOf(notTheirs.failure, MessageFileNotFound);
          }

          const done = yield* markFileReady(access, fileId);
          assert.strictEqual(done.kind, null);
          const after = yield* rowOf(fileId);
          assert.strictEqual(after?.status, "ready");
          assert.deepStrictEqual(after?.pieces, {});
          // After completing, nothing more is recorded.
          const late = yield* Effect.result(
            recordPiece(access, { fileId, piece: 1, tag: "x", kind: "png" }),
          );
          assert.isTrue(Result.isFailure(late));
          if (Result.isFailure(late)) {
            assert.instanceOf(late.failure, MessageFileNotReady);
          }

          // An image takes its preview while uploading.
          const image = yield* team.upload(team.ada, team.generalId, { ready: false });
          // Each write has its number; the one recorded is the one shown.
          const firstPreview = yield* startPreviewWrite(access, image);
          const secondPreview = yield* startPreviewWrite(access, image);
          assert.deepStrictEqual([firstPreview, secondPreview], [1, 2]);
          yield* recordPreview(access, {
            fileId: image,
            number: secondPreview,
            size: 1_000,
            kind: "webp",
          });
          assert.strictEqual((yield* rowOf(image))?.previewNumber, 2);
          const ready = yield* markFileReady(access, image);
          assert.deepStrictEqual(
            {
              kind: ready.kind,
              width: ready.width,
              height: ready.height,
              preview: ready.hasPreview,
            },
            { kind: "png", width: 4, height: 3, preview: true },
          );

          // A first piece sent again that is not an image, after a preview:
          // the kind, the dimensions and the preview are cleared together.
          const changed = yield* team.upload(team.ada, team.generalId, { ready: false });
          yield* recordPreview(access, {
            fileId: changed,
            number: yield* startPreviewWrite(access, changed),
            size: 1_000,
            kind: "webp",
          });
          assert.isNotNull((yield* rowOf(changed))?.previewSize);
          yield* recordPiece(access, { fileId: changed, piece: 1, tag: "tag-1b", kind: null });
          const cleared = yield* rowOf(changed);
          assert.deepStrictEqual(
            [
              cleared?.kind,
              cleared?.width,
              cleared?.previewSize,
              cleared?.previewKind,
              cleared?.previewNumber,
            ],
            [null, null, null, null, null],
          );
        }),
      ),
    timeout,
  );
});

describe("starts at the same moment", () => {
  it.live(
    "take turns, so none passes a limit another just reached",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.linus, team.generalId);
          const starts = yield* Effect.all(
            Array.from({ length: maxOpenUploads + 5 }, () =>
              Effect.result(
                startFileUpload(access, {
                  name: "a",
                  size: 1,
                  width: null,
                  height: null,
                  installationId: null,
                }),
              ),
            ),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(starts.filter(Result.isSuccess).length, maxOpenUploads);
          for (const refused of starts.filter(Result.isFailure)) {
            assert.instanceOf(refused.failure, UploadLimitReached);
            assert.propertyVal(refused.failure, "reason", "open");
          }
          // Someone else's starts are not held to that person's count.
          const ada = yield* team.accessOf(team.ada, team.generalId);
          yield* startFileUpload(ada, {
            name: "a",
            size: 1,
            width: null,
            height: null,
            installationId: null,
          });
        }),
      ),
    timeout,
  );
});

describe("bounded writes", () => {
  it.live(
    "counts every piece and preview write before its bytes, up to the limits",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          // Two pieces: at most `fileWritesPerPiece` writes each, counted
          // together, the writes at the same moment included.
          const { fileId } = yield* startFileUpload(access, {
            name: "big.bin",
            size: filePieceSize + 1,
            width: null,
            height: null,
            installationId: null,
          });
          // Before the store's upload is recorded, nothing is written.
          yield* failsWith(startPieceWrite(access, fileId), "MessageFileNotReady");
          yield* recordUploadId(access, { fileId, uploadId: "u-1" });
          const limit = fileWritesPerPiece * 2;
          const writes = yield* Effect.all(
            Array.from({ length: limit + 3 }, () => Effect.result(startPieceWrite(access, fileId))),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(writes.filter(Result.isSuccess).length, limit);
          for (const refused of writes.filter(Result.isFailure)) {
            assert.isTrue(Predicate.isTagged(refused.failure, "FileWritesUsedUp"));
          }
          // Someone else's upload is the one not-found, before any count.
          const linus = yield* team.accessOf(team.linus, team.generalId);
          yield* failsWith(startPieceWrite(linus, fileId), "MessageFileNotFound");

          // A preview: only for an image while uploading, `maxPreviewWrites` times.
          const image = yield* team.upload(team.ada, team.generalId, { ready: false });
          const previews = yield* Effect.all(
            Array.from({ length: maxPreviewWrites + 2 }, () =>
              Effect.result(startPreviewWrite(access, image)),
            ),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(previews.filter(Result.isSuccess).length, maxPreviewWrites);
          for (const refused of previews.filter(Result.isFailure)) {
            assert.isTrue(Predicate.isTagged(refused.failure, "FileWritesUsedUp"));
          }
          const notImage = yield* team.upload(team.ada, team.generalId, {
            kind: null,
            ready: false,
          });
          yield* failsWith(startPreviewWrite(access, notImage), "MessageFileNotReady");
          yield* markFileReady(access, image);
          yield* failsWith(startPreviewWrite(access, image), "MessageFileNotReady");
        }),
      ),
    timeout,
  );
});

describe("sending with files", () => {
  it.live(
    "attaches the sender's own complete uploads for the channel, in order, or nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.upload(team.ada, team.generalId);
          const second = yield* team.upload(team.ada, team.generalId, { kind: null });
          const sent = yield* team.send(team.ada, team.generalId, "", [second, first]);
          assert.deepStrictEqual(
            sent.message.files.map((file) => file.id),
            [second, first],
          );
          assert.strictEqual(sent.message.text, "");
          assert.deepStrictEqual(sent.message.files[1], {
            id: first,
            name: "photo.png",
            size: 10,
            kind: "png",
            width: 4,
            height: 3,
            hasPreview: false,
            media: null,
          });

          // A retry answers the message with its files and attaches nothing.
          const access = yield* team.accessOf(team.ada, team.generalId);
          const retried = yield* sendMessage(access, {
            clientMessageId: sent.message.clientMessageId,
            text: "",
            reply: null,
            fileIds: [first],
          });
          assert.strictEqual(retried.message.id, sent.message.id);
          assert.lengthOf(retried.message.files, 2);

          // A file sent already, someone else's, one still uploading, and
          // one of another channel: the whole send fails and saves nothing.
          const linusFile = yield* team.upload(team.linus, team.generalId);
          const uploading = yield* team.upload(team.ada, team.generalId, { ready: false });
          const owner = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.owner,
          });
          const other = yield* createChannel(owner, { name: "other", visibility: "public" });
          const elsewhere = yield* team.upload(team.owner, other.id);
          const fresh = yield* team.upload(team.ada, team.generalId);
          for (const [fileIds, expected] of [
            [[fresh, first], "MessageFileNotFound"],
            [[fresh, linusFile], "MessageFileNotFound"],
            [[fresh, uploading], "MessageFileNotReady"],
          ] as const) {
            const failed = yield* Effect.result(
              team.send(team.ada, team.generalId, "x", [...fileIds]),
            );
            assert.isTrue(Result.isFailure(failed));
            if (Result.isFailure(failed)) {
              assert.isTrue(Predicate.isTagged(failed.failure, expected));
            }
          }
          yield* failsWith(
            team.send(team.owner, team.generalId, "x", [elsewhere]),
            "MessageFileNotFound",
          );
          // Nothing of those sends was saved, and `fresh` is still free.
          const page = yield* listMessagesBefore(access, { before: undefined, limit: 50 });
          assert.lengthOf(page.messages, 1);
          assert.strictEqual((yield* rowOf(fresh))?.messageId, null);

          // Two sends of one file racing: one wins.
          const raced = yield* team.upload(team.ada, team.generalId);
          const results = yield* Effect.all(
            [
              Effect.result(team.send(team.ada, team.generalId, "a", [raced])),
              Effect.result(team.send(team.ada, team.generalId, "b", [raced])),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(results.filter(Result.isSuccess).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "reads files with every page, the thread and the changes, and none for a tombstone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const file = yield* team.upload(team.ada, team.generalId);
          const sent = yield* team.send(team.ada, team.generalId, "look", [file]);
          const access = yield* team.accessOf(team.linus, team.generalId);
          const reply = yield* Effect.flatMap(team.accessOf(team.ada, team.generalId), (ada) =>
            Effect.flatMap(team.upload(team.ada, team.generalId), (replyFile) =>
              sendMessage(ada, {
                clientMessageId: crypto.randomUUID(),
                text: "",
                reply: { parentMessageId: sent.message.id, alsoInChannel: false },
                fileIds: [replyFile],
              }),
            ),
          );
          assert.lengthOf(reply.message.files, 1);
          const newest = yield* listMessagesBefore(access, { before: undefined, limit: 50 });
          assert.deepStrictEqual(
            newest.messages.map((message) => message.files.map((f) => f.id)),
            [[file]],
          );
          const after = yield* listMessagesAfter(access, { after: 0, limit: 50 });
          assert.deepStrictEqual(
            after.messages.map((message) => message.files.length),
            [1, 1],
          );
          const thread = yield* listThreadReplies(access, {
            parentMessageId: sent.message.id,
            before: undefined,
            limit: 50,
          });
          assert.lengthOf(thread.parent.files, 1);
          assert.lengthOf(thread.replies[0]?.files ?? [], 1);

          // An edit keeps the files, and may empty the text of a message with files.
          const ada = yield* team.accessOf(team.ada, team.generalId);
          const edited = yield* editMessage(ada, { messageId: sent.message.id, text: "" });
          assert.strictEqual(edited.message.text, "");
          assert.lengthOf(edited.message.files, 1);
          const plain = yield* team.send(team.ada, team.generalId, "words", []);
          const emptied = yield* Effect.result(
            editMessage(ada, { messageId: plain.message.id, text: "  " }),
          );
          assert.isTrue(Result.isFailure(emptied));
          if (Result.isFailure(emptied)) {
            assert.instanceOf(emptied.failure, EditEmptiesMessage);
          }

          // Linus can download it; after the delete nobody can, and the
          // tombstone carries no files.
          assert.strictEqual((yield* findReadableFile(access, file)).fileId, file);
          const deleted = yield* deleteMessage(ada, { messageId: reply.message.id }).pipe(
            Effect.flatMap(deletedForTests),
          );
          assert.lengthOf(deleted.removedFiles, 1);
          const removedId = deleted.removedFiles[0]?.fileId ?? "";
          assert.strictEqual((yield* rowOf(removedId))?.status, "removing");
          assert.deepStrictEqual(
            deleted.messages.map((message) => message.files.length),
            [0, 1],
          );
          const changes = yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 50 });
          assert.isTrue(
            changes.messages
              .filter((message) => message.deletedAt !== null)
              .every((message) => message.files.length === 0),
          );
          yield* failsWith(findReadableFile(access, removedId), "MessageFileNotFound");
          // A sent file's row is forgotten once its bytes are gone, but
          // not in the minute after its start, which it still counts in.
          assert.strictEqual(yield* forgetFiles([removedId]), 0);
          yield* age([removedId], "created_at", "61 seconds");
          assert.strictEqual(yield* forgetFiles([removedId]), 1);
        }),
      ),
    timeout,
  );
});

describe("downloads", () => {
  it.live(
    "go to whoever can read the channel, for a sent file, and to the uploader before",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.owner,
          });
          const open = yield* createChannel(owner, { name: "open", visibility: "public" });
          const secret = yield* createChannel(owner, { name: "secret", visibility: "private" });
          const unsent = yield* team.upload(team.owner, open.id);
          const sentFile = yield* team.upload(team.owner, open.id);
          yield* team.send(team.owner, open.id, "", [sentFile]);
          // Linus only sees the public channel: he reads the sent file.
          const viewer = yield* team.accessOf(team.linus, open.id);
          assert.strictEqual((yield* findReadableFile(viewer, sentFile)).fileId, sentFile);
          yield* failsWith(findReadableFile(viewer, unsent), "MessageFileNotFound");
          // Its uploader reads it before it is sent.
          const ownerAccess = yield* team.accessOf(team.owner, open.id);
          assert.strictEqual((yield* findReadableFile(ownerAccess, unsent)).fileId, unsent);
          // A private channel the person is not in is refused before the file.
          const privateFile = yield* team.upload(team.owner, secret.id);
          const noAccess = yield* Effect.result(team.accessOf(team.linus, secret.id));
          assert.isTrue(Result.isFailure(noAccess));
          if (Result.isFailure(noAccess)) {
            assert.instanceOf(noAccess.failure, NoChannelAccess);
          }
          // Another channel's file, a bad id, and an upload still going: one answer.
          const general = yield* team.accessOf(team.linus, team.generalId);
          const uploading = yield* team.upload(team.owner, open.id, { ready: false });
          for (const fileId of [sentFile, privateFile, "not-a-uuid", uploading]) {
            const refused = yield* Effect.result(findReadableFile(general, fileId));
            assert.isTrue(Result.isFailure(refused));
            if (Result.isFailure(refused)) {
              assert.instanceOf(refused.failure, MessageFileNotFound);
            }
          }
        }),
      ),
    timeout,
  );
});

describe("removing and the sweep", () => {
  it.live(
    "removes an unsent upload, keeps its row for the grace, and sweeps old uploads",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const removed = yield* team.upload(team.ada, team.generalId, { ready: false });
          const objects = yield* startRemovingUpload(access, removed);
          assert.deepStrictEqual(objects, {
            workspaceId: team.workspaceId,
            fileId: removed,
            uploadId: `upload-${removed}`,
          });
          // No writer records anything for it any more.
          yield* failsWith(
            recordPiece(access, { fileId: removed, piece: 1, tag: "t", kind: null }),
            "MessageFileNotReady",
          );
          // Once its upload is aborted, its id is forgotten, so nothing
          // aborts it again; only a removing row's.
          const stillOpen = yield* team.upload(team.ada, team.generalId, { ready: false });
          yield* forgetUploadIds([removed, stillOpen]);
          assert.strictEqual((yield* rowOf(removed))?.uploadId, null);
          assert.strictEqual((yield* rowOf(stillOpen))?.uploadId, `upload-${stillOpen}`);
          // A sent file goes only with its message.
          const sentFile = yield* team.upload(team.ada, team.generalId);
          yield* team.send(team.ada, team.generalId, "", [sentFile]);
          yield* failsWith(startRemovingUpload(access, sentFile), "MessageFileNotFound");
          // The row waits out the grace before it is forgotten.
          assert.strictEqual(yield* forgetFiles([removed]), 0);

          // The sweep: an upload a day old is marked, a newer one is not.
          const old = yield* team.upload(team.ada, team.generalId);
          const recent = yield* team.upload(team.ada, team.generalId);
          yield* age([old], "created_at", "25 hours");
          const scope = { workspaceId: team.workspaceId };
          const marked = yield* markUnsentFilesRemoving(100, scope);
          assert.deepStrictEqual(
            marked.map((file) => file.fileId),
            [old],
          );
          assert.notInclude(
            marked.map((file) => file.fileId),
            recent,
          );
          // Idempotent: a second run marks it no more.
          assert.lengthOf(yield* markUnsentFilesRemoving(100, scope), 0);
          // Past the grace, both removals are listed, then forgotten.
          yield* age([old, removed], "removing_at", "61 minutes");
          const listed = (yield* listFilesToForget(100, scope)).map((file) => file.fileId);
          assert.sameMembers(listed, [old, removed]);
          assert.strictEqual(yield* forgetFiles([old, removed]), 2);
          const drizzle = drizzleOf(yield* Database);
          const left = yield* drizzle
            .select({ id: messageFiles.id })
            .from(messageFiles)
            .where(inArray(messageFiles.id, [old, removed]));
          assert.lengthOf(left, 0);
        }),
      ),
    timeout,
  );
});

/** Sends `text` as `access`, with files or in a thread. */
const say = (
  access: ChannelAccess,
  text: string,
  input: { readonly fileIds?: Array<string>; readonly parentMessageId?: string } = {},
) =>
  sendMessage(access, {
    clientMessageId: crypto.randomUUID(),
    text,
    reply:
      input.parentMessageId === undefined
        ? null
        : { parentMessageId: input.parentMessageId, alsoInChannel: false },
    fileIds: input.fileIds ?? [],
  });

/** The stored rows of `channelId`, hidden ones included, by sequence. */
const storedRows = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        sequence: messages.sequence,
        authorUserId: messages.authorUserId,
        createdAt: messages.createdAt,
        text: messages.text,
        deletedAt: messages.deletedAt,
        fileCount: messages.fileCount,
        filesNotCopied: messages.filesNotCopied,
      })
      .from(messages)
      .where(eq(messages.channelId, channelId))
      .orderBy(messages.sequence);
  });

describe("copying a conversation's history", () => {
  it.live(
    "copies every message, with how many files were not carried over in place of its files",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const started = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const pairId = started.conversation.id;
          const ada = yield* team.accessOf(team.ada, pairId);
          const linus = yield* team.accessOf(team.linus, pairId);
          const upload = () => team.upload(team.ada, pairId);
          const linusUpload = () => team.upload(team.linus, pairId);
          yield* say(ada, "hello");
          const captioned = yield* say(ada, "three pictures", {
            fileIds: [yield* upload(), yield* upload(), yield* upload()],
          });
          // Files alone with no reply, with no words or only whitespace.
          const lonely = yield* say(ada, "", { fileIds: [yield* upload()] });
          const spaced = yield* say(ada, " \n\u3000", { fileIds: [yield* upload()] });
          // Files alone with a discussion under it, and a reply of files alone.
          const screenshot = yield* say(ada, "", { fileIds: [yield* upload()] });
          yield* say(linus, "nice", { parentMessageId: screenshot.message.id });
          const fileReply = yield* say(linus, "", {
            fileIds: [yield* linusUpload(), yield* linusUpload()],
            parentMessageId: screenshot.message.id,
          });
          // A message with files, deleted: a tombstone, shown for its reply.
          const deleted = yield* say(ada, "gone", { fileIds: [yield* upload()] });
          yield* say(linus, "it was", { parentMessageId: deleted.message.id });
          yield* deleteMessage(ada, { messageId: deleted.message.id });
          // One a Worker from before files deleted, its count still above 0.
          const deletedBefore = yield* say(ada, "old", { fileIds: [yield* upload()] });
          yield* deleteMessageAsBeforeFilesForTests(deletedBefore.message.id);
          const original = (yield* listMessagesAfter(linus, { after: 0, limit: 50 })).messages;
          const originalRows = yield* storedRows(pairId);

          const added = yield* addConversationPeople(ada, [team.owner], "shared");
          const copyId = added.conversation.id;
          const copyAsLinus = yield* team.accessOf(team.linus, copyId);
          const copied = (yield* listMessagesAfter(copyAsLinus, { after: 0, limit: 50 })).messages;
          const bySequence = new Map(copied.map((row) => [row.sequence, row]));
          const copyOf = (sequence: number) => bySequence.get(sequence);

          // The text is kept, the files are not, only how many.
          const withText = copyOf(captioned.message.sequence);
          assert.strictEqual(withText?.text, "three pictures");
          assert.deepStrictEqual(withText?.files, []);
          assert.strictEqual(withText?.filesNotCopied, 3);
          // Files alone, with or without replies: author, time, its own
          // empty text and the count.
          for (const [sent, text] of [
            [lonely, ""],
            [spaced, " \n\u3000"],
            [screenshot, ""],
          ] as const) {
            const copy = copyOf(sent.message.sequence);
            assert.strictEqual(copy?.author?.userId, team.ada);
            assert.strictEqual(copy?.createdAt.getTime(), sent.message.createdAt.getTime());
            assert.strictEqual(copy?.text, text);
            assert.isNull(copy?.deletedAt ?? null);
            assert.deepStrictEqual(copy?.files, []);
            assert.strictEqual(copy?.filesNotCopied, 1);
          }
          // The reply of files alone too.
          const replyCopy = copyOf(fileReply.message.sequence);
          assert.strictEqual(replyCopy?.author?.userId, team.linus);
          assert.strictEqual(replyCopy?.text, "");
          assert.strictEqual(replyCopy?.filesNotCopied, 2);
          // Every thread, summary and seen position is the original's.
          for (const row of original) {
            const copy = copyOf(row.sequence);
            assert.deepStrictEqual(copy?.thread, row.thread, `thread of ${row.sequence}`);
            assert.strictEqual(copy?.reply?.parentSequence, row.reply?.parentSequence);
          }
          const page = yield* listThreadReplies(copyAsLinus, {
            parentMessageId: copyOf(screenshot.message.sequence)?.id ?? "",
            before: undefined,
            limit: 50,
          });
          assert.deepStrictEqual(
            page.replies.map((reply) => [reply.text, reply.filesNotCopied ?? 0]),
            [
              ["nice", 0],
              ["", 2],
            ],
          );
          // A tombstone answers no count, and stores none, also one a
          // Worker from before files deleted.
          const tombstone = copyOf(deleted.message.sequence);
          assert.isNotNull(tombstone?.deletedAt ?? null);
          assert.strictEqual(tombstone?.filesNotCopied, 0);
          // Every row is copied, hidden ones included: the same sequences,
          // with no gap, and the history line after the original's latest.
          const copyRows = yield* storedRows(copyId);
          assert.deepStrictEqual(
            copyRows
              .map((row) => row.sequence)
              .filter((sequence) => sequence <= originalRows.length),
            originalRows.map((row) => row.sequence),
          );
          assert.strictEqual(added.historyLines?.conversation, originalRows.length + 1);
          for (const [index, row] of originalRows.entries()) {
            const copy = copyRows[index];
            assert.strictEqual(copy?.fileCount, 0);
            assert.strictEqual(copy?.filesNotCopied, row.deletedAt === null ? row.fileCount : 0);
          }
          // The original keeps every message and its files, with no count.
          const kept = (yield* listMessagesAfter(ada, { after: 0, limit: 50 })).messages;
          assert.strictEqual(
            kept.reduce((sum, row) => sum + row.files.length, 0),
            8,
          );
          assert.isTrue(kept.every((row) => row.filesNotCopied === 0));
        }),
      ),
    timeout,
  );

  it.live(
    "carries the count on in a copy of a copy",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const started = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const pairId = started.conversation.id;
          const ada = yield* team.accessOf(team.ada, pairId);
          const sent = yield* say(ada, "two", {
            fileIds: [yield* team.upload(team.ada, pairId), yield* team.upload(team.ada, pairId)],
          });
          const first = yield* addConversationPeople(ada, [team.owner], "shared");
          const firstCopy = yield* team.accessOf(team.ada, first.conversation.id);
          const grace = yield* team.add("Grace");
          const second = yield* addConversationPeople(firstCopy, [grace], "shared");
          const secondCopy = yield* team.accessOf(grace, second.conversation.id);
          const rows = (yield* listMessagesAfter(secondCopy, { after: 0, limit: 50 })).messages;
          const copy = rows.find((row) => row.sequence === sent.message.sequence);
          assert.strictEqual(copy?.text, "two");
          assert.strictEqual(copy?.filesNotCopied, 2);
          assert.deepStrictEqual(copy?.files, []);
        }),
      ),
    timeout,
  );

  it.live(
    "lets the author edit or empty a copied message that had files, and delete it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const started = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const pairId = started.conversation.id;
          const ada = yield* team.accessOf(team.ada, pairId);
          const alone = yield* say(ada, "", { fileIds: [yield* team.upload(team.ada, pairId)] });
          const plain = yield* say(ada, "words");
          const added = yield* addConversationPeople(ada, [team.owner], "shared");
          const copy = yield* team.accessOf(team.ada, added.conversation.id);
          const rows = (yield* listMessagesAfter(copy, { after: 0, limit: 50 })).messages;
          const aloneCopy = rows.find((row) => row.sequence === alone.message.sequence);
          const plainCopy = rows.find((row) => row.sequence === plain.message.sequence);

          // Words added, then taken away again: the count stays.
          const worded = yield* editMessage(copy, { messageId: aloneCopy?.id ?? "", text: "hi" });
          assert.strictEqual(worded.message.text, "hi");
          assert.strictEqual(worded.message.filesNotCopied, 1);
          const emptied = yield* editMessage(copy, { messageId: aloneCopy?.id ?? "", text: "" });
          assert.strictEqual(emptied.message.text, "");
          assert.strictEqual(emptied.message.filesNotCopied, 1);
          // A copied message that had no file may not be emptied.
          const refused = yield* Effect.result(
            editMessage(copy, { messageId: plainCopy?.id ?? "", text: " " }),
          );
          assert.isTrue(Result.isFailure(refused));
          if (Result.isFailure(refused)) {
            assert.instanceOf(refused.failure, EditEmptiesMessage);
          }
          // Deleted, it is a tombstone with no count, read or stored.
          const gone = yield* deleteMessage(copy, { messageId: aloneCopy?.id ?? "" }).pipe(
            Effect.flatMap(deletedForTests),
          );
          assert.strictEqual(gone.messages[0]?.filesNotCopied, 0);
          const stored = (yield* storedRows(added.conversation.id)).find(
            (row) => row.sequence === alone.message.sequence,
          );
          assert.strictEqual(stored?.filesNotCopied, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves a Worker from before the count reading and writing as it did",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const started = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const pairId = started.conversation.id;
          const ada = yield* team.accessOf(team.ada, pairId);
          yield* say(ada, "", { fileIds: [yield* team.upload(team.ada, pairId)] });
          const added = yield* addConversationPeople(ada, [team.owner], "shared");
          const drizzle = drizzleOf(yield* Database);
          // Its reads name their columns: the copy reads as a message with
          // an empty text, which it also lets exist for a message with files.
          const read = yield* drizzle.execute(
            sql`select sequence, text, file_count from messages
              where channel_id = ${added.conversation.id}::uuid and kind = 'text'`,
          );
          assert.deepStrictEqual(read.rows, [{ sequence: 1n, text: "", file_count: 0 }]);
          // Its sends name no count, and write none.
          const sent = yield* say(ada, "after");
          const [row] = yield* drizzle
            .select({ filesNotCopied: messages.filesNotCopied })
            .from(messages)
            .where(eq(messages.id, sent.message.id));
          assert.strictEqual(row?.filesNotCopied, 0);
          assert.strictEqual(sent.message.filesNotCopied, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "copies in one pass, with no loop over the history",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const drizzle = drizzleOf(yield* Database);
          // A channel Postgres has no statistics for, which it guesses
          // small: the case that turns a join into a loop.
          const result = yield* drizzle.execute(
            sql`explain (format json) ${copyEntriesStatement(access, crypto.randomUUID())}`,
          );
          const plan = JSON.stringify(result.rows);
          assert.notInclude(plan, "Nested Loop");
          assert.notInclude(plan, "Join");
          assert.notInclude(plan, "SubPlan");
        }),
      ),
    planTestTimeout,
  );
});

describe("the sweep after a rollback", () => {
  it.live(
    "removes the files of a message a Worker from before files deleted, once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const drizzle = drizzleOf(yield* Database);
          const fileCountOf = (messageId: string) =>
            Effect.map(
              drizzle
                .select({ fileCount: messages.fileCount })
                .from(messages)
                .where(eq(messages.id, messageId)),
              ([row]) => row?.fileCount,
            );
          // A Worker from before files deletes as it always did: the row
          // only, leaving the count and the files `ready`.
          const oldFile = yield* team.upload(team.ada, team.generalId);
          const oldDelete = yield* team.send(team.ada, team.generalId, "", [oldFile]);
          yield* deleteMessageAsBeforeFilesForTests(oldDelete.message.id);
          // This Worker's delete marks its files and clears the count.
          const newFile = yield* team.upload(team.ada, team.generalId);
          const newDelete = yield* team.send(team.ada, team.generalId, "", [newFile]);
          yield* deleteMessage(access, { messageId: newDelete.message.id });
          assert.strictEqual(yield* fileCountOf(newDelete.message.id), 0);
          // A message still shown keeps its files.
          const keptFile = yield* team.upload(team.ada, team.generalId);
          yield* team.send(team.ada, team.generalId, "kept", [keptFile]);

          const scope = { workspaceId: team.workspaceId };
          const ofDeleted = yield* markFilesOfDeletedRemoving(100, scope);
          // One message of this workspace was deleted by the older Worker.
          assert.strictEqual(ofDeleted.messages, 1);
          const marked = ofDeleted.files;
          assert.deepStrictEqual(marked, [
            { workspaceId: team.workspaceId, fileId: oldFile, uploadId: null },
          ]);
          assert.strictEqual((yield* rowOf(oldFile))?.status, "removing");
          assert.strictEqual((yield* rowOf(keptFile))?.status, "ready");
          assert.strictEqual(yield* fileCountOf(oldDelete.message.id), 0);
          // Done once: the next run finds it no more.
          assert.deepStrictEqual(yield* markFilesOfDeletedRemoving(100, scope), {
            messages: 0,
            files: [],
          });
          // A sent file's row is forgotten once its bytes are gone, a
          // minute after its start.
          yield* age([oldFile], "created_at", "61 seconds");
          assert.strictEqual(yield* forgetFiles([oldFile]), 1);
        }),
      ),
    timeout,
  );
});

describe("the plans", () => {
  it.live(
    "use the files' indexes",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const file = yield* team.upload(team.ada, team.generalId);
          yield* team.send(team.ada, team.generalId, "", [file]);
          // Rows that make each intended index the clearly cheapest, so the
          // planner's choice does not hang on a tie in a table near empty
          // (with sequential and bitmap scans off below): many of Ada's
          // removals (outside the open and unsent indexes, inside the
          // uploader's and the removals'), and some of her old uploads
          // still open (inside the open index, outside the last minute).
          const rowsOf = (count: number, uploading: boolean) =>
            insertRemovingFilesForTests({
              workspaceId: team.workspaceId,
              channelId: team.generalId,
              userId: team.ada,
              count,
              uploading,
            });
          yield* rowsOf(2_000, false);
          yield* rowsOf(500, true);
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const access = yield* team.accessOf(team.linus, team.generalId);
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              const explain = (statement: ReturnType<typeof sql>) =>
                Effect.map(tx.execute(sql`explain (format json) ${statement}`), (result) =>
                  JSON.stringify(result.rows),
                );
              return {
                page: yield* plan(
                  pageQuery(tx, access, {
                    filter: mainListPageFilter({ before: undefined, latestSequence: 100 }),
                    order: "descending",
                    limit: 50,
                  }),
                ),
                counts: yield* explain(uploadCountsStatement(team.ada)),
                unsent: yield* plan(unsentFilesQuery(tx, 100)),
                ofDeleted: yield* explain(filesOfDeletedStatement(100)),
                slackCopies: yield* explain(slackCopiesOfDeletedStatement(100)),
                forget: yield* plan(filesToForgetQuery(tx, 100)),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.page, `"Index Name":"message_files_message_idx"`);
          assert.include(plans.counts, `"Index Name":"message_files_uploader_idx"`);
          assert.include(plans.counts, `"Index Name":"message_files_open_idx"`);
          assert.include(plans.unsent, `"Index Name":"message_files_unsent_idx"`);
          assert.include(plans.ofDeleted, `"Index Name":"messages_deleted_with_files_idx"`);
          assert.include(plans.ofDeleted, `"Index Name":"message_files_message_idx"`);
          assert.include(plans.forget, `"Index Name":"message_files_removing_idx"`);
          // The Slack copies' step walks deleted messages from Slack only,
          // never the files.
          assert.include(plans.slackCopies, `"Index Name":"messages_slack_deleted_idx"`);
          assert.include(plans.slackCopies, `"Index Name":"message_files_message_idx"`);
          assert.notInclude(plans.slackCopies, "message_files_uploader_idx");
        }),
      ),
    planTestTimeout,
  );
});

describe("media files", () => {
  it.live(
    "keep what each kind has: a video its frame, length and poster, a sound its length, a PDF its pages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          const start = (name: string) =>
            Effect.gen(function* () {
              const { fileId } = yield* startFileUpload(access, {
                name,
                size: 10,
                width: 1920,
                height: 1080,
                durationMillis: 4200,
                pages: 3,
                installationId: null,
              });
              yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
              return fileId;
            });

          const video = yield* start("clip.mp4");
          const piece = yield* recordPiece(access, {
            fileId: video,
            piece: 1,
            tag: "tag-1",
            kind: null,
            media: "mp4",
          });
          assert.deepStrictEqual(piece, { kind: null, media: "mp4" });
          // A video takes a poster, as an image takes its preview.
          const number = yield* startPreviewWrite(access, video);
          yield* recordPreview(access, { fileId: video, number, size: 100, kind: "webp" });

          const sound = yield* start("song.mp3");
          yield* recordPiece(access, {
            fileId: sound,
            piece: 1,
            tag: "tag-1",
            kind: null,
            media: "mp3",
          });
          // A sound takes no preview.
          yield* failsWith(startPreviewWrite(access, sound), "MessageFileNotReady");

          const pdf = yield* start("deck.pdf");
          yield* recordPiece(access, {
            fileId: pdf,
            piece: 1,
            tag: "tag-1",
            kind: null,
            media: "pdf",
          });

          // A file called .mp4 whose bytes are none of them keeps nothing it claimed.
          const renamed = yield* start("fake.mp4");
          yield* recordPiece(access, { fileId: renamed, piece: 1, tag: "tag-1", kind: null });
          yield* failsWith(startPreviewWrite(access, renamed), "MessageFileNotReady");

          for (const fileId of [video, sound, pdf, renamed]) {
            yield* markFileReady(access, fileId);
          }
          const sent = yield* team.send(team.ada, team.generalId, "", [video, sound, pdf, renamed]);
          assert.deepStrictEqual(
            sent.message.files.map((file) => ({
              kind: file.kind,
              width: file.width,
              height: file.height,
              hasPreview: file.hasPreview,
              media: file.media,
            })),
            [
              {
                kind: null,
                width: 1920,
                height: 1080,
                hasPreview: true,
                media: { kind: "mp4", durationMillis: 4200, pages: null },
              },
              {
                kind: null,
                width: null,
                height: null,
                hasPreview: false,
                media: { kind: "mp3", durationMillis: 4200, pages: null },
              },
              {
                kind: null,
                width: null,
                height: null,
                hasPreview: false,
                media: { kind: "pdf", durationMillis: null, pages: 3 },
              },
              { kind: null, width: null, height: null, hasPreview: false, media: null },
            ],
          );
          const readable = yield* findReadableFile(access, video);
          assert.strictEqual(readable.media, "mp4");
        }),
      ),
    timeout,
  );

  it.live("never keeps a media kind beside an image kind", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const access = yield* team.accessOf(team.ada, team.generalId);
        const { fileId } = yield* startFileUpload(access, {
          name: "photo.png",
          size: 10,
          width: 4,
          height: 3,
          durationMillis: 1000,
          installationId: null,
        });
        const piece = yield* recordPiece(access, {
          fileId,
          piece: 1,
          tag: "tag-1",
          kind: "png",
          media: "mp4",
        });
        assert.deepStrictEqual(piece, { kind: "png", media: null });
        const row = yield* rowOf(fileId);
        assert.strictEqual(row?.durationMs, null);
        assert.strictEqual(row?.width, 4);
      }),
    ),
  );
});
