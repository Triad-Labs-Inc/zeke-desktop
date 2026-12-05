import { assert, describe, it } from "@effect/vitest";
import { personToken } from "@zeke/shared/mentionTokens";
import { retentionEstimateCap } from "@zeke/shared/messageRetention";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  createChannel,
  createWorkspace,
  Database,
  deleteExpiredMessages,
  estimateChannelRetention,
  estimateWorkspaceRetention,
  findChannelAccess,
  findWorkspaceMember,
  listChannelSequences,
  listChannelsOf,
  listMessagesBefore,
  listMessagesChangedAfter,
  listRetentionDueChannels,
  listThreadReplies,
  listWorkspacesOf,
  markFileReady,
  recordPiece,
  recordUploadId,
  type RetentionPlace,
  sendMessage,
  setChannelMessageRetention,
  setWorkspaceMessageRetention,
  startConversation,
  startFileUpload,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  estimateStatement,
  isKeptAtSlackTs,
  retentionDueStatement,
} from "../src/messageRetention.ts";
import { findReplyParent, findSlackReplyParent, ParentMessageNotFound } from "../src/threads.ts";
import { messages, type WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageMessagesForTests,
  insertMessagesForTests,
  messageFileStatusesForTests,
  workspaceStorageForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * "Keep messages" against the real local Postgres (`messageRetention.ts`):
 * who may choose, what a channel keeps, the estimate and its cap, the
 * sweep's batches (threads, files and the storage pool, counts), and the
 * plans of the sweep's list and the estimate.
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
  const admin = yield* add("Admin", "admin");
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: {
      readonly reply?: { readonly parentMessageId: string; readonly alsoInChannel: boolean };
      readonly fileIds?: ReadonlyArray<string>;
    } = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, {
        clientMessageId: crypto.randomUUID(),
        text,
        reply: options.reply ?? null,
        ...(options.fileIds === undefined ? {} : { fileIds: options.fileIds }),
      }),
    );
  /** A completed upload of `size` bytes by `userId` in `channelId`: its id. */
  const upload = (userId: string, channelId: string, size: number) =>
    Effect.gen(function* () {
      const access = yield* accessOf(userId, channelId);
      const { fileId } = yield* startFileUpload(access, {
        name: "photo.png",
        size,
        width: null,
        height: null,
        installationId: null,
      });
      yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
      yield* recordPiece(access, { fileId, piece: 1, tag: "tag-1", kind: null });
      yield* markFileReady(access, fileId);
      return fileId;
    });
  const placeOf = (channelId: string): RetentionPlace => ({
    workspaceId: workspace.id,
    channelId,
    visibility: "public",
  });
  const due = listRetentionDueChannels(50, { onlyWorkspaceIds: [workspace.id] });
  const mainIds = (userId: string, channelId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      Effect.map(listMessagesBefore(access, { before: undefined, limit: 50 }), (page) =>
        page.messages.map((message) => message.id),
      ),
    );
  const countsOf = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      const entry = list.find((item) => item.channelId === channelId);
      return { unread: entry?.unreadCount, mentions: entry?.mentionCount };
    });
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    ada,
    linus,
    generalId,
    memberOf,
    accessOf,
    send,
    upload,
    placeOf,
    due,
    mainIds,
    countsOf,
  };
});

const storedDeletedAt = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ deletedAt: messages.deletedAt, text: messages.text })
      .from(messages)
      .where(eq(messages.id, messageId))
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  });

describe("choosing how long messages are kept", () => {
  it.live(
    "lets owners and admins choose for the workspace and a channel, and says what each keeps",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Forever until someone chooses.
          const [before] = yield* listWorkspacesOf(team.owner);
          assert.strictEqual(before?.messageRetention, "forever");
          const general = (yield* listChannelsOf(yield* team.memberOf(team.owner)))[0];
          assert.deepStrictEqual(general?.messageRetention, { own: null, keep: "forever" });

          // A member may not.
          assert.instanceOf(
            yield* Effect.flip(setWorkspaceMessageRetention(yield* team.memberOf(team.ada), "30d")),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(
              setChannelMessageRetention(yield* team.accessOf(team.ada, team.generalId), "7d"),
            ),
            WorkspaceRoleNotAllowed,
          );

          // An admin may; the same choice again changes nothing.
          const set = yield* setWorkspaceMessageRetention(yield* team.memberOf(team.admin), "30d");
          assert.isTrue(set.changed);
          assert.strictEqual(set.workspace.messageRetention, "30d");
          const again = yield* setWorkspaceMessageRetention(
            yield* team.memberOf(team.admin),
            "30d",
          );
          assert.isFalse(again.changed);
          const [after] = yield* listWorkspacesOf(team.ada);
          assert.strictEqual(after?.messageRetention, "30d");

          // A channel follows it, or keeps its own choice, forever included.
          const followed = (yield* listChannelsOf(yield* team.memberOf(team.ada))).find(
            (channel) => channel.id === team.generalId,
          );
          assert.deepStrictEqual(followed?.messageRetention, { own: null, keep: "30d" });
          const own = yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, team.generalId),
            "forever",
          );
          assert.isTrue(own.changed);
          assert.deepStrictEqual(own.channel.messageRetention, { own: "forever", keep: "forever" });
          const back = yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, team.generalId),
            null,
          );
          assert.deepStrictEqual(back.channel.messageRetention, { own: null, keep: "30d" });

          // A conversation has no choice of its own.
          const conversation = yield* startConversation(yield* team.memberOf(team.owner), [
            team.ada,
          ]);
          assert.instanceOf(
            yield* Effect.flip(
              setChannelMessageRetention(
                yield* team.accessOf(team.owner, conversation.conversation.id),
                "7d",
              ),
            ),
            WorkspaceRoleNotAllowed,
          );
        }),
      ),
    timeout,
  );
});

describe("the estimate", () => {
  it.live(
    "counts the shown messages past a choice's cutoff, their files and bytes, for owners and admins",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const fileId = yield* team.upload(team.ada, team.generalId, 4_000);
          const old = yield* team.send(team.ada, team.generalId, "old with a file", {
            fileIds: [fileId],
          });
          const oldPlain = yield* team.send(team.ada, team.generalId, "old");
          yield* team.send(team.ada, team.generalId, "new");
          yield* ageMessagesForTests({
            messageIds: [old.message.id, oldPlain.message.id],
            days: 40,
          });

          const owner = yield* team.memberOf(team.owner);
          assert.deepStrictEqual(yield* estimateWorkspaceRetention(owner, "30d"), {
            messages: 2,
            files: 1,
            bytes: 4_000,
            capped: false,
          });
          assert.deepStrictEqual(yield* estimateWorkspaceRetention(owner, "90d"), {
            messages: 0,
            files: 0,
            bytes: 0,
            capped: false,
          });
          assert.deepStrictEqual(yield* estimateWorkspaceRetention(owner, "forever"), {
            messages: 0,
            files: 0,
            bytes: 0,
            capped: false,
          });
          const channel = yield* estimateChannelRetention(
            yield* team.accessOf(team.admin, team.generalId),
            "30d",
          );
          assert.strictEqual(channel.messages, 2);

          // A channel with its own choice is not the workspace's to count.
          yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, team.generalId),
            "forever",
          );
          assert.strictEqual((yield* estimateWorkspaceRetention(owner, "30d")).messages, 0);

          // A member may not ask.
          assert.instanceOf(
            yield* Effect.flip(estimateWorkspaceRetention(yield* team.memberOf(team.ada), "30d")),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(
              estimateChannelRetention(yield* team.accessOf(team.ada, team.generalId), "30d"),
            ),
            WorkspaceRoleNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stops counting past the cap and says so",
    () =>
      // Isolated database: dropping it skips cascading 100k-row DELETEs and
      // keeps 100k dead tuples out of the shared test database's indexes.
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "busy",
            visibility: "public",
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: channel.id,
            authorUserId: team.ada,
            count: retentionEstimateCap + 5,
            ageDays: 10,
          });
          const estimate = yield* estimateChannelRetention(
            yield* team.accessOf(team.owner, channel.id),
            "7d",
          );
          assert.deepStrictEqual(estimate, {
            messages: retentionEstimateCap,
            files: 0,
            bytes: 0,
            capped: true,
          });
        }),
      ),
    planTestTimeout,
  );
});

describe("the sweep", () => {
  it.live(
    "deletes messages by their own age, keeps a parent with replies until its last reply goes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const kept = yield* team.send(team.ada, team.generalId, "kept");
          const lonely = yield* team.send(team.ada, team.generalId, "lonely");
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          const reply = (text: string) =>
            team.send(team.linus, team.generalId, text, {
              reply: { parentMessageId: parent.message.id, alsoInChannel: false },
            });
          const oldReply = yield* reply("old reply");
          const youngReply = yield* reply("young reply");
          yield* ageMessagesForTests({
            messageIds: [lonely.message.id, parent.message.id, oldReply.message.id],
            days: 10,
          });
          yield* ageMessagesForTests({ messageIds: [youngReply.message.id], days: 3 });

          // Nothing is due while the workspace keeps everything.
          assert.deepStrictEqual(yield* team.due, []);
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "7d");
          const due = yield* team.due;
          assert.deepStrictEqual(
            due.map((place) => place.channelId),
            [team.generalId],
          );

          const done = yield* deleteExpiredMessages(team.placeOf(team.generalId), 200);
          assert.strictEqual(done.deleted, 3);
          assert.isFalse(done.more);
          assert.isNotNull(done.change);
          assert.isTrue(done.countsChanged);
          assert.strictEqual(done.countedSequence, parent.message.sequence);
          // Nothing is left due, and the second run deletes nothing.
          assert.deepStrictEqual(yield* team.due, []);
          assert.strictEqual(
            (yield* deleteExpiredMessages(team.placeOf(team.generalId), 200)).deleted,
            0,
          );

          // The parent stays as "This message was deleted." with its young reply.
          assert.deepStrictEqual(yield* team.mainIds(team.ada, team.generalId), [
            kept.message.id,
            parent.message.id,
          ]);
          const thread = yield* listThreadReplies(yield* team.accessOf(team.ada, team.generalId), {
            parentMessageId: parent.message.id,
            before: undefined,
            limit: 50,
          });
          assert.instanceOf(thread.parent.deletedAt, Date);
          assert.strictEqual(thread.parent.text, "");
          assert.strictEqual(thread.parent.thread?.replyCount, 1);
          assert.deepStrictEqual(
            thread.replies.map((message) => message.id),
            [youngReply.message.id],
          );
          // Every deleted row is in the changes, the parent's summary moved.
          const changed = yield* listMessagesChangedAfter(
            yield* team.accessOf(team.ada, team.generalId),
            { changedAfter: 0, limit: 50 },
          );
          assert.sameMembers(
            changed.messages.map((message) => message.id),
            [lonely.message.id, parent.message.id, oldReply.message.id],
          );
          assert.strictEqual(changed.latestChange, done.change);

          // Once its last reply is old enough, the parent goes too.
          yield* ageMessagesForTests({ messageIds: [youngReply.message.id], days: 8 });
          const later = yield* deleteExpiredMessages(team.placeOf(team.generalId), 200);
          assert.strictEqual(later.deleted, 1);
          assert.deepStrictEqual(yield* team.mainIds(team.ada, team.generalId), [kept.message.id]);
          assert.isNull((yield* storedDeletedAt(kept.message.id))?.deletedAt);
          assert.strictEqual((yield* storedDeletedAt(oldReply.message.id))?.text, "");
        }),
      ),
    timeout,
  );

  it.live(
    "marks the files removing, which frees the storage pool, and drops mentions from the counts",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const fileId = yield* team.upload(team.ada, team.generalId, 6_000);
          const withFile = yield* team.send(team.ada, team.generalId, "a picture", {
            fileIds: [fileId],
          });
          const mention = yield* team.send(
            team.ada,
            team.generalId,
            `for ${personToken(team.linus)}`,
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), 6_000);
          assert.deepStrictEqual(yield* team.countsOf(team.linus, team.generalId), {
            unread: 2,
            mentions: 1,
          });
          yield* ageMessagesForTests({
            messageIds: [withFile.message.id, mention.message.id],
            days: 100,
          });
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "90d");

          const done = yield* deleteExpiredMessages(team.placeOf(team.generalId), 200);
          assert.strictEqual(done.deleted, 2);
          assert.isTrue(done.mentionsRemoved);
          assert.strictEqual(done.countedSequence, mention.message.sequence);
          assert.deepStrictEqual(
            done.removedFiles.map((file) => file.fileId),
            [fileId],
          );
          assert.strictEqual(
            (yield* messageFileStatusesForTests([fileId])).get(fileId),
            "removing",
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), 0);
          assert.deepStrictEqual(yield* team.countsOf(team.linus, team.generalId), {
            unread: 0,
            mentions: 0,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "deletes in batches, oldest first, and puts a channel with more to do at the back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "other",
            visibility: "public",
          });
          for (const channelId of [team.generalId, other.id]) {
            yield* insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId,
              authorUserId: team.ada,
              count: 5,
            });
            yield* ageMessagesForTests({ channelId, days: 10 });
          }
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "7d");
          const first = (yield* team.due)[0];
          assert.isDefined(first);
          const batch = yield* deleteExpiredMessages(first, 3);
          assert.strictEqual(batch.deleted, 3);
          assert.isTrue(batch.more);
          // The other channel, never swept, comes first now.
          const next = yield* team.due;
          assert.deepStrictEqual(
            next.map((place) => place.channelId),
            [first.channelId === team.generalId ? other.id : team.generalId, first.channelId],
          );
          // A channel's own choice wins over the workspace's under the lock.
          yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, first.channelId),
            "forever",
          );
          assert.strictEqual((yield* deleteExpiredMessages(first, 3)).deleted, 0);
          assert.lengthOf(yield* team.due, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps to a channel with its own choice in a workspace that keeps everything, and conversations follow the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const conversation = yield* startConversation(yield* team.memberOf(team.ada), [
            team.linus,
          ]);
          yield* team.send(team.ada, conversation.conversation.id, "private words");
          yield* team.send(team.ada, team.generalId, "public words");
          yield* ageMessagesForTests({ channelId: conversation.conversation.id, days: 40 });
          yield* ageMessagesForTests({ channelId: team.generalId, days: 40 });
          yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, team.generalId),
            "30d",
          );
          assert.deepStrictEqual(
            (yield* team.due).map((place) => place.channelId),
            [team.generalId],
          );
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "1y");
          // The workspace's 1 year reaches no message; general keeps its 30 days.
          assert.deepStrictEqual(
            (yield* team.due).map((place) => place.channelId),
            [team.generalId],
          );
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "30d");
          assert.sameMembers(
            (yield* team.due).map((place) => place.channelId),
            [team.generalId, conversation.conversation.id],
          );
        }),
      ),
    timeout,
  );
});

describe("Slack's writers and the cutoff", () => {
  it("keeps a Slack ts newer than the floor, everything with no floor, and a ts of another shape", () => {
    const floor = 1_700_000_000_000_000n;
    assert.isTrue(isKeptAtSlackTs(null, "1.000001"));
    assert.isTrue(isKeptAtSlackTs(floor, "1700000000.000001"));
    assert.isFalse(isKeptAtSlackTs(floor, "1700000000.000000"));
    assert.isFalse(isKeptAtSlackTs(floor, "1600000000.000100"));
    assert.isTrue(isKeptAtSlackTs(floor, "not a ts"));
  });

  it.live(
    "a reply from Slack may go under a parent the sweep hid, which says it was hidden; a person's reply may not",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "an old parent");
          const shown = yield* team.send(team.ada, team.generalId, "a shown one");
          yield* ageMessagesForTests({ messageIds: [parent.message.id], days: 100 });
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "90d");
          assert.strictEqual(
            (yield* deleteExpiredMessages(team.placeOf(team.generalId), 200)).deleted,
            1,
          );
          const scope = { workspaceId: team.workspaceId, channelId: team.generalId, userId: "" };
          const drizzle = drizzleOf(yield* Database);
          const inTx = <A, E>(
            run: (tx: Parameters<Parameters<typeof inTransaction>[1]>[0]) => Effect.Effect<A, E>,
          ) => inTransaction(drizzle, run);
          const hidden = yield* inTx((tx) => findSlackReplyParent(tx, scope, parent.message.id));
          assert.deepStrictEqual(hidden, { id: parent.message.id, hidden: true });
          const open = yield* inTx((tx) => findSlackReplyParent(tx, scope, shown.message.id));
          assert.deepStrictEqual(open, { id: shown.message.id, hidden: false });
          const refused = yield* inTx((tx) => findReplyParent(tx, scope, parent.message.id)).pipe(
            Effect.flip,
          );
          assert.instanceOf(refused, ParentMessageNotFound);
        }),
      ),
    timeout,
  );
});

describe("the plans", () => {
  it.live(
    "find due channels and estimate through messages_retention_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 5_000,
          });
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "30d");
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const plan = (query: ReturnType<typeof sql>) =>
                Effect.map(tx.execute(sql`explain (format json) ${query}`), (result) =>
                  JSON.stringify(result.rows),
                );
              return {
                due: yield* plan(retentionDueStatement(50)),
                estimate: yield* plan(
                  estimateStatement(sql`select ${team.generalId}::uuid as id`, "30d"),
                ),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.due, `"Index Name":"messages_retention_idx"`);
          assert.include(plans.due, `"Index Name":"workspaces_message_retention_idx"`);
          assert.include(plans.estimate, `"Index Name":"messages_retention_idx"`);
        }),
      ),
    planTestTimeout,
  );
});
