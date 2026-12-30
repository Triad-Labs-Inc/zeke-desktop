import { assert, describe, it } from "@effect/vitest";
import { personToken } from "@zeke/shared/mentionTokens";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Result } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  createChannel,
  createWorkspace,
  Database,
  DeletedMessageNotFound,
  deleteMessage,
  EditedMessageNotFound,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  leaveChannel,
  listChannelSequences,
  listChannelsOf,
  listMessagesAfter,
  listMessagesBefore,
  listMessagesChangedAfter,
  listThreadReplies,
  markChannelRead,
  markThreadRead,
  MessageNotDeletable,
  NoChannelAccess,
  NotAWorkspaceMember,
  ParentMessageNotFound,
  removeWorkspaceMember,
  sendMessage,
  startConversation,
} from "../src/index.ts";
import { pageQuery } from "../src/messageRows.ts";
import { channelSequencesQuery, mainListPageFilter } from "../src/messages.ts";
import { messageMentions, messages, type WorkspaceRole } from "../src/schema.ts";
import { threadPageFilter } from "../src/threads.ts";
import {
  addWorkspaceMemberForTests,
  deletedForTests,
  deleteMessageAsBeforeFilesForTests,
  insertMessagesForTests,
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
 * Deleting a message against the real local Postgres: who may, what the
 * tombstone keeps and loses, threads, counts, the reads that show or hide
 * it, races with an edit and a reply, a copied history, and the plans of
 * the reads that pass over tombstones.
 */

/** A workspace with an owner, an admin, two members and a guest, and helpers. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const admin = yield* add("Admin", "admin");
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const guest = yield* add("Guest", "guest");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (
    userId: string,
    channelId: string,
    text: string,
    reply: { readonly parentMessageId: string; readonly alsoInChannel: boolean } | null = null,
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply }),
    );
  const remove = (userId: string, channelId: string, messageId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      deleteMessage(access, { messageId }).pipe(Effect.flatMap(deletedForTests)),
    );
  const countsOf = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      const entry = list.find((item) => item.channelId === channelId);
      return { unread: entry?.unreadCount, mentions: entry?.mentionCount };
    });
  const mainList = (userId: string, channelId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesBefore(access, { before: undefined, limit: 50 }),
    );
  const changes = (userId: string, channelId: string, changedAfter = 0) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesChangedAfter(access, { changedAfter, limit: 50 }),
    );
  const thread = (userId: string, channelId: string, parentMessageId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listThreadReplies(access, { parentMessageId, before: undefined, limit: 50 }),
    );
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    ada,
    linus,
    guest,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    remove,
    countsOf,
    mainList,
    changes,
    thread,
  };
});

/** The stored row of `messageId`, every column that holds or follows from its text. */
const storedRow = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        text: messages.text,
        mentions: messages.mentions,
        editedAt: messages.editedAt,
        editId: messages.editId,
        deletedAt: messages.deletedAt,
        event: messages.event,
        authorUserId: messages.authorUserId,
        clientMessageId: messages.clientMessageId,
        change: messages.change,
        sentByAgent: messages.sentByAgent,
      })
      .from(messages)
      .where(eq(messages.id, messageId));
    const mentionRows = yield* drizzle
      .select({ userId: messageMentions.userId })
      .from(messageMentions)
      .where(eq(messageMentions.messageId, messageId));
    return { ...row, mentionRows: mentionRows.length };
  });

const idsOf = (list: ReadonlyArray<{ readonly id: string }>) => list.map((message) => message.id);

describe("deleting a message", () => {
  it.live(
    "keeps a tombstone with no text, hidden from every page, and numbers the change",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send(team.ada, team.generalId, "first");
          const secret = yield* team.send(
            team.ada,
            team.generalId,
            `secret for ${personToken(team.linus)}`,
          );
          const editId = crypto.randomUUID();
          yield* editMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: secret.message.id,
            text: `edited secret ${personToken(team.linus)}`,
            editId,
          });
          assert.isNotNull((yield* storedRow(secret.message.id)).editId);
          const deleted = yield* team.remove(team.ada, team.generalId, secret.message.id);
          assert.strictEqual(deleted.change, 2);
          assert.strictEqual(deleted.sequence, secret.message.sequence);
          assert.isTrue(deleted.countsChanged);
          assert.isTrue(deleted.mentionsRemoved);
          assert.lengthOf(deleted.messages, 1);
          const tombstone = deleted.messages[0];
          assert.strictEqual(tombstone?.id, secret.message.id);
          assert.strictEqual(tombstone?.text, "");
          assert.isNull(tombstone?.author);
          assert.isNull(tombstone?.mentions);
          assert.isNull(tombstone?.editedAt);
          assert.instanceOf(tombstone?.deletedAt, Date);
          assert.strictEqual(tombstone?.change, 2);
          assert.strictEqual(tombstone?.sequence, secret.message.sequence);
          // Nothing of the text is left in the row; its id and author stay.
          const row = yield* storedRow(secret.message.id);
          assert.strictEqual(row.text, "");
          assert.isNull(row.mentions);
          assert.isNull(row.editedAt);
          assert.isNull(row.editId);
          assert.isNull(row.event);
          assert.instanceOf(row.deletedAt, Date);
          assert.strictEqual(row.mentionRows, 0);
          assert.strictEqual(row.authorUserId, team.ada);
          assert.strictEqual(row.clientMessageId, secret.message.clientMessageId);
          // A retry of the edit before it, the very same text and id, is not
          // found: the deleted message is refused before a same text is
          // answered.
          assert.instanceOf(
            yield* Effect.flip(
              editMessage(yield* team.accessOf(team.ada, team.generalId), {
                messageId: secret.message.id,
                text: `edited secret ${personToken(team.linus)}`,
                editId,
              }),
            ),
            EditedMessageNotFound,
          );
          // In no page, but in the changes.
          const page = yield* team.mainList(team.linus, team.generalId);
          assert.deepStrictEqual(idsOf(page.messages), [first.message.id]);
          assert.strictEqual(page.latestSequence, 2);
          assert.strictEqual(page.latestChange, 2);
          const after = yield* listMessagesAfter(yield* team.accessOf(team.linus, team.generalId), {
            after: 0,
            limit: 50,
          });
          assert.deepStrictEqual(idsOf(after.messages), [first.message.id]);
          const changed = yield* team.changes(team.linus, team.generalId);
          assert.deepStrictEqual(idsOf(changed.messages), [secret.message.id]);
          assert.isNull(changed.messages[0]?.author);
          // Not a thread to open.
          assert.instanceOf(
            yield* Effect.flip(team.thread(team.linus, team.generalId, secret.message.id)),
            ParentMessageNotFound,
          );
          // Nothing counts it: no unread, no mention.
          assert.deepStrictEqual(yield* team.countsOf(team.linus, team.generalId), {
            unread: 1,
            mentions: 0,
          });
          // The next send takes the next sequence.
          const next = yield* team.send(team.linus, team.generalId, "next");
          assert.strictEqual(next.message.sequence, 3);
          assert.strictEqual(next.latestSequence, 3);
          // A retry of the deleted message's send saves nothing again.
          const retry = yield* sendMessage(yield* team.accessOf(team.ada, team.generalId), {
            clientMessageId: secret.message.clientMessageId,
            text: "secret for nobody",
            reply: null,
          });
          assert.strictEqual(retry.message.id, secret.message.id);
          assert.strictEqual(retry.message.text, "");
          assert.instanceOf(retry.message.deletedAt, Date);
          assert.strictEqual(retry.latestSequence, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "answers a tombstone with no text, mentions or edit, whatever its row holds",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = yield* team.send(team.ada, team.generalId, "soon gone");
          yield* team.remove(team.ada, team.generalId, sent.message.id);
          // What a Worker from before deleting could write during a
          // rollback: the author edits the tombstone.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(messages)
            .set({
              text: `back ${personToken(team.linus)}`,
              mentions: { userIds: [team.linus], channel: false, here: false },
              editedAt: new Date(),
            })
            .where(eq(messages.id, sent.message.id));
          const changed = yield* team.changes(team.linus, team.generalId);
          const tombstone = changed.messages.find((message) => message.id === sent.message.id);
          assert.instanceOf(tombstone?.deletedAt, Date);
          assert.strictEqual(tombstone?.text, "");
          assert.isNull(tombstone?.mentions);
          assert.isNull(tombstone?.editedAt);
          assert.isFalse(tombstone?.mentionsReader);
        }),
      ),
    timeout,
  );

  it.live(
    "is for the author anywhere, and for owners and admins in a channel only",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // A member may not delete another's message; the owner and an admin may.
          const byAda = yield* team.send(team.ada, team.generalId, "ada's");
          const byLinus = yield* team.send(team.linus, team.generalId, "linus's");
          assert.instanceOf(
            yield* Effect.flip(team.remove(team.linus, team.generalId, byAda.message.id)),
            MessageNotDeletable,
          );
          yield* team.remove(team.admin, team.generalId, byAda.message.id);
          yield* team.remove(team.owner, team.generalId, byLinus.message.id);
          // A second delete is not found, for its author too.
          assert.instanceOf(
            yield* Effect.flip(team.remove(team.ada, team.generalId, byAda.message.id)),
            DeletedMessageNotFound,
          );
          // A guest deletes their own message in a channel they are in, and nobody else's.
          const room = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "room",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, room.id), team.guest);
          yield* addChannelMember(yield* team.accessOf(team.owner, room.id), team.ada);
          const byGuest = yield* team.send(team.guest, room.id, "guest's");
          const toGuest = yield* team.send(team.ada, room.id, "to the guest");
          assert.instanceOf(
            yield* Effect.flip(team.remove(team.guest, room.id, toGuest.message.id)),
            MessageNotDeletable,
          );
          yield* team.remove(team.guest, room.id, byGuest.message.id);
          // An admin not in a private channel cannot see it at all.
          assert.instanceOf(
            yield* Effect.flip(team.accessOf(team.admin, room.id)),
            NoChannelAccess,
          );
          // An admin who only views a public channel deletes in it.
          const news = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "news",
            visibility: "public",
          });
          const inNews = yield* team.send(team.ada, news.id, "news");
          const alsoInNews = yield* team.send(team.ada, news.id, "more news");
          yield* team.remove(team.admin, news.id, inNews.message.id);
          // The author out of the public channel still deletes their own.
          yield* leaveChannel(yield* team.accessOf(team.ada, news.id));
          yield* team.remove(team.ada, news.id, alsoInNews.message.id);
          // In a conversation, only the author, whatever the role.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.owner]);
          const inPair = yield* team.send(team.ada, pair.conversation.id, "between us");
          assert.instanceOf(
            yield* Effect.flip(team.remove(team.owner, pair.conversation.id, inPair.message.id)),
            MessageNotDeletable,
          );
          const group = yield* startConversation(yield* team.memberOf(team.ada), [
            team.admin,
            team.linus,
          ]);
          const inGroup = yield* team.send(team.linus, group.conversation.id, "group");
          assert.instanceOf(
            yield* Effect.flip(team.remove(team.admin, group.conversation.id, inGroup.message.id)),
            MessageNotDeletable,
          );
          yield* team.remove(team.linus, group.conversation.id, inGroup.message.id);
          // Notes: the author.
          const notes = yield* startConversation(yield* team.memberOf(team.ada), []);
          const note = yield* team.send(team.ada, notes.conversation.id, "note to self");
          yield* team.remove(team.ada, notes.conversation.id, note.message.id);
          // A one-to-one whose other person left: the author still deletes.
          const leaving = yield* team.add("Leaving");
          const lonely = yield* startConversation(yield* team.memberOf(team.ada), [leaving]);
          const toLeaving = yield* team.send(team.ada, lonely.conversation.id, "bye");
          const access = yield* team.accessOf(team.ada, lonely.conversation.id);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), leaving);
          yield* deleteMessage(access, { messageId: toLeaving.message.id });
          // Someone removed from the workspace since their access was read.
          const leftover = yield* team.send(team.linus, team.generalId, "leftover");
          const linusAccess = yield* team.accessOf(team.linus, team.generalId);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.linus);
          assert.instanceOf(
            yield* Effect.flip(deleteMessage(linusAccess, { messageId: leftover.message.id })),
            NotAWorkspaceMember,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a history line, and does not find another place's message or a bad id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* startConversation(yield* team.memberOf(team.owner), [team.ada]);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair.conversation.id),
            [team.linus],
            "none",
          );
          const line = (yield* team.mainList(team.owner, added.conversation.id)).messages.find(
            (message) => message.event !== null,
          );
          const refused = yield* Effect.flip(
            team.remove(team.owner, added.conversation.id, line?.id ?? ""),
          );
          assert.instanceOf(refused, MessageNotDeletable);
          assert.strictEqual(refused.reason, "not-text");
          const news = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "news",
            visibility: "public",
          });
          const inNews = yield* team.send(team.ada, news.id, "news");
          const otherTeam = yield* makeTeam;
          const far = yield* otherTeam.send(otherTeam.owner, otherTeam.generalId, "far");
          for (const messageId of [
            inNews.message.id,
            far.message.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            assert.instanceOf(
              yield* Effect.flip(team.remove(team.owner, team.generalId, messageId)),
              DeletedMessageNotFound,
              messageId,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "and an edit racing it take turns: an edit after is not found, a delete after removes the edit",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const access = yield* team.accessOf(team.ada, team.generalId);
          for (let round = 0; round < 4; round += 1) {
            const sent = yield* team.send(team.ada, team.generalId, `round ${round}`);
            const [edit, removed] = yield* Effect.all(
              [
                Effect.result(
                  editMessage(access, { messageId: sent.message.id, text: "edited text" }),
                ),
                deleteMessage(access, { messageId: sent.message.id }).pipe(
                  Effect.flatMap(deletedForTests),
                ),
              ],
              { concurrency: "unbounded" },
            );
            if (Result.isFailure(edit)) {
              assert.instanceOf(edit.failure, EditedMessageNotFound);
            } else {
              assert.isBelow(edit.success.message.change ?? 0, removed.change);
            }
            const row = yield* storedRow(sent.message.id);
            assert.strictEqual(row.text, "");
            assert.isNull(row.editedAt);
            assert.strictEqual(row.change, removed.change);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "with mentions takes its mention rows away, so the counts drop",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send(team.owner, team.generalId, `hi ${personToken(team.ada)}`);
          const second = yield* team.send(team.owner, team.generalId, `${personToken(team.ada)}!`);
          assert.deepStrictEqual(yield* team.countsOf(team.ada, team.generalId), {
            unread: 2,
            mentions: 2,
          });
          const deleted = yield* team.remove(team.owner, team.generalId, second.message.id);
          assert.isTrue(deleted.mentionsRemoved);
          assert.deepStrictEqual(yield* team.countsOf(team.ada, team.generalId), {
            unread: 1,
            mentions: 1,
          });
          // Read past the tombstone: nothing is unread because of it.
          yield* markChannelRead(yield* team.accessOf(team.ada, team.generalId), 2);
          assert.deepStrictEqual(yield* team.countsOf(team.ada, team.generalId), {
            unread: 0,
            mentions: 0,
          });
        }),
      ),
    timeout,
  );
});

describe("deleting in a thread", () => {
  it.live(
    "keeps a deleted parent with replies as a shown tombstone that still takes replies",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "the parent's words");
          const reply = yield* team.send(team.linus, team.generalId, "a reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          const deleted = yield* team.remove(team.ada, team.generalId, parent.message.id);
          assert.isTrue(deleted.countsChanged);
          const page = yield* team.mainList(team.owner, team.generalId);
          assert.deepStrictEqual(idsOf(page.messages), [parent.message.id, reply.message.id]);
          const tombstone = page.messages[0];
          assert.strictEqual(tombstone?.text, "");
          assert.isNull(tombstone?.author);
          assert.instanceOf(tombstone?.deletedAt, Date);
          assert.strictEqual(tombstone?.thread?.replyCount, 1);
          // The reply's excerpt of the parent is gone with its text.
          assert.strictEqual(page.messages[1]?.reply?.parentExcerpt, "");
          assert.isFalse(page.messages[1]?.reply?.parentExcerptCut);
          // The thread opens, its parent author still follows, and it takes a reply.
          const thread = yield* team.thread(team.owner, team.generalId, parent.message.id);
          assert.strictEqual(thread.parent.id, parent.message.id);
          assert.isTrue(thread.parent.thread?.following === false);
          assert.isTrue(
            (yield* team.thread(team.ada, team.generalId, parent.message.id)).parent.thread
              ?.following,
          );
          const another = yield* team.send(team.owner, team.generalId, "another", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          assert.strictEqual(another.message.reply?.thread.replyCount, 2);
          // A tombstone is not unread, nor is it editable.
          assert.deepStrictEqual(yield* team.countsOf(team.admin, team.generalId), {
            unread: 1,
            mentions: 0,
          });
          assert.instanceOf(
            yield* Effect.flip(
              editMessage(yield* team.accessOf(team.ada, team.generalId), {
                messageId: parent.message.id,
                text: "back",
              }),
            ),
            EditedMessageNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "takes a deleted reply out of its thread: count, last reply, repliers, and the parent's change",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const inThread = (userId: string, text: string, alsoInChannel = false) =>
            team.send(userId, team.generalId, text, {
              parentMessageId: parent.message.id,
              alsoInChannel,
            });
          const byAda = yield* inThread(team.ada, "ada 1");
          const byLinus = yield* inThread(team.linus, "linus 1");
          yield* inThread(team.admin, "admin 1");
          const adaAgain = yield* inThread(team.ada, "ada 2", true);
          // Newest first: Ada, Admin, Linus.
          const deleted = yield* team.remove(team.ada, team.generalId, adaAgain.message.id);
          assert.deepStrictEqual(
            deleted.messages.map((message) => [message.id, message.change]),
            [
              [adaAgain.message.id, 1],
              [parent.message.id, 2],
            ],
          );
          assert.strictEqual(deleted.change, 2);
          // A deleted reply reads with no reply mark: it is read only to be dropped.
          assert.isNull(deleted.messages[0]?.reply);
          // It was also in the main list.
          assert.isTrue(deleted.countsChanged);
          const summary = deleted.messages[1]?.thread;
          assert.strictEqual(summary?.replyCount, 3);
          assert.strictEqual(summary?.lastReplySequence, byAda.message.sequence + 2);
          // Ada's newest reply now is her first, the oldest: she moves last.
          assert.deepStrictEqual(
            summary?.recentRepliers.map((replier) => replier.userId),
            [team.admin, team.linus, team.ada],
          );
          // The main list and the thread lose it.
          const page = yield* team.mainList(team.owner, team.generalId);
          assert.deepStrictEqual(idsOf(page.messages), [parent.message.id]);
          const thread = yield* team.thread(team.owner, team.generalId, parent.message.id);
          assert.strictEqual(thread.replies.length, 3);
          // An older reply by someone not first in the list changes no repliers.
          const linusDeleted = yield* team.remove(team.linus, team.generalId, byLinus.message.id);
          assert.deepStrictEqual(
            linusDeleted.messages[1]?.thread?.recentRepliers.map((replier) => replier.userId),
            [team.admin, team.ada],
          );
          assert.isFalse(linusDeleted.countsChanged);
          assert.deepStrictEqual(
            (yield* team.changes(team.owner, team.generalId, 2)).messages.map(
              (message) => message.id,
            ),
            [byLinus.message.id, parent.message.id],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "shows nothing new for a seen position past a last reply that moved back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          yield* team.send(team.linus, team.generalId, "one", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const two = yield* team.send(team.linus, team.generalId, "two", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const adaAccess = yield* team.accessOf(team.ada, team.generalId);
          yield* markThreadRead(adaAccess, {
            parentMessageId: parent.message.id,
            sequence: two.message.sequence,
          });
          yield* team.remove(team.linus, team.generalId, two.message.id);
          const summary = (yield* team.thread(team.ada, team.generalId, parent.message.id)).parent
            .thread;
          assert.isDefined(summary);
          assert.strictEqual(summary?.lastSeenSequence, two.message.sequence);
          assert.isBelow(summary?.lastReplySequence ?? 0, two.message.sequence);
          assert.isFalse(
            summary === undefined || summary === null || threadHasNewReplies(summary, team.ada),
          );
          // A mark now never moves the position back.
          const seen = yield* markThreadRead(adaAccess, {
            parentMessageId: parent.message.id,
            sequence: 1,
          });
          assert.strictEqual(seen.lastSeenSequence, two.message.sequence);
          // The next reply is new again.
          yield* team.send(team.linus, team.generalId, "three", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          const after = (yield* team.thread(team.ada, team.generalId, parent.message.id)).parent
            .thread;
          assert.isTrue(after !== null && threadHasNewReplies(after, team.ada));
        }),
      ),
    timeout,
  );

  it.live(
    "hides a deleted parent once its last reply goes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          const reply = yield* team.send(team.linus, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          yield* team.remove(team.ada, team.generalId, parent.message.id);
          const last = yield* team.remove(team.linus, team.generalId, reply.message.id);
          const parentNow = last.messages.find((message) => message.id === parent.message.id);
          assert.isNull(parentNow?.thread);
          assert.instanceOf(parentNow?.deletedAt, Date);
          assert.deepStrictEqual((yield* team.mainList(team.owner, team.generalId)).messages, []);
          assert.instanceOf(
            yield* Effect.flip(team.thread(team.owner, team.generalId, parent.message.id)),
            ParentMessageNotFound,
          );
          assert.instanceOf(
            yield* Effect.flip(
              markThreadRead(yield* team.accessOf(team.ada, team.generalId), {
                parentMessageId: parent.message.id,
                sequence: 1,
              }),
            ),
            ParentMessageNotFound,
          );
          // A new reply to it is refused as a thread that is gone.
          assert.instanceOf(
            yield* Effect.flip(
              team.send(team.owner, team.generalId, "late", {
                parentMessageId: parent.message.id,
                alsoInChannel: false,
              }),
            ),
            ParentMessageNotFound,
          );
          // The changes carry both, hidden as they are.
          const changed = yield* team.changes(team.owner, team.generalId);
          assert.deepStrictEqual(
            idsOf(changed.messages).toSorted(),
            [parent.message.id, reply.message.id].toSorted(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "and a reply racing it take turns: the reply lands under a shown tombstone, or is refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (let round = 0; round < 4; round += 1) {
            const parent = yield* team.send(team.ada, team.generalId, `parent ${round}`);
            const [reply] = yield* Effect.all(
              [
                Effect.result(
                  team.send(team.linus, team.generalId, "reply", {
                    parentMessageId: parent.message.id,
                    alsoInChannel: false,
                  }),
                ),
                team.remove(team.ada, team.generalId, parent.message.id),
              ],
              { concurrency: "unbounded" },
            );
            const page = yield* team.mainList(team.owner, team.generalId);
            const shown = page.messages.find((message) => message.id === parent.message.id);
            if (Result.isFailure(reply)) {
              assert.instanceOf(reply.failure, ParentMessageNotFound);
              assert.isUndefined(shown);
            } else {
              assert.strictEqual(shown?.thread?.replyCount, 1);
              assert.instanceOf(shown?.deletedAt, Date);
            }
          }
        }),
      ),
    timeout,
  );
});

describe("the agent that sent a message", () => {
  it.live(
    "goes with the message, in its row and in a copied history",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const id = pair.conversation.id;
          const sendAsAgent = (text: string) =>
            Effect.flatMap(team.accessOf(team.ada, id), (access) =>
              sendMessage(access, {
                clientMessageId: crypto.randomUUID(),
                text,
                reply: null,
                sentByAgent: "Claude Code",
              }),
            );
          const gone = yield* sendAsAgent("gone");
          const goneBefore = yield* sendAsAgent("gone before the name went too");
          yield* sendAsAgent("stays");
          assert.strictEqual((yield* storedRow(gone.message.id)).sentByAgent, "Claude Code");
          yield* team.remove(team.ada, id, gone.message.id);
          assert.isNull((yield* storedRow(gone.message.id)).sentByAgent);
          // A tombstone whose row still holds it.
          yield* deleteMessageAsBeforeFilesForTests(goneBefore.message.id);
          assert.strictEqual((yield* storedRow(goneBefore.message.id)).sentByAgent, "Claude Code");
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.ada, id),
            [team.owner],
            "shared",
          );
          const drizzle = drizzleOf(yield* Database);
          const copied = yield* drizzle
            .select({ text: messages.text, sentByAgent: messages.sentByAgent })
            .from(messages)
            .where(and(eq(messages.channelId, added.conversation.id), eq(messages.kind, "text")))
            .orderBy(asc(messages.sequence));
          assert.deepStrictEqual(copied, [
            { text: "", sentByAgent: null },
            { text: "", sentByAgent: null },
            { text: "stays", sentByAgent: "Claude Code" },
          ]);
        }),
      ),
    timeout,
  );
});

describe("a copied history with tombstones", () => {
  it.live(
    "copies them as tombstones, so nothing comes back and the hidden stay hidden",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const id = pair.conversation.id;
          const gone = yield* team.send(team.ada, id, "gone for good");
          const parent = yield* team.send(team.ada, id, "parent gone");
          yield* team.send(team.linus, id, "reply stays", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          yield* team.remove(team.ada, id, gone.message.id);
          yield* team.remove(team.ada, id, parent.message.id);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.ada, id),
            [team.owner],
            "shared",
          );
          const copy = added.conversation.id;
          const page = yield* team.mainList(team.owner, copy);
          const texts = page.messages.map((message) => [message.sequence, message.text]);
          // The hidden tombstone is in no page; the shown one keeps its thread.
          assert.deepStrictEqual(texts.slice(0, 1), [[2, ""]]);
          assert.instanceOf(page.messages[0]?.deletedAt, Date);
          assert.strictEqual(page.messages[0]?.thread?.replyCount, 1);
          assert.isNull(page.messages[0]?.author);
          const drizzle = drizzleOf(yield* Database);
          const copiedTexts = yield* drizzle
            .select({ text: messages.text, deletedAt: messages.deletedAt })
            .from(messages)
            .where(eq(messages.channelId, copy));
          assert.notInclude(
            copiedTexts.map((row) => row.text),
            "gone for good",
          );
          assert.notInclude(
            copiedTexts.map((row) => row.text),
            "parent gone",
          );
        }),
      ),
    timeout,
  );
});

describe("the reads that pass over tombstones", () => {
  it.live(
    "still use messages_main_list_idx, messages_thread_idx and (for the unread count) messages_unread_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.ada, team.generalId, "parent");
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 1_000,
            parentMessageId: parent.message.id,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 2_000,
          });
          const drizzle = drizzleOf(yield* Database);
          // Some tombstones among them.
          yield* drizzle.execute(
            sql`update messages set deleted_at = now(), text = ''
              where channel_id = ${team.generalId}::uuid and sequence % 7 = 0`,
          );
          yield* analyzePlanDatabase;
          const access = yield* team.accessOf(team.linus, team.generalId);
          const member = yield* team.memberOf(team.linus);
          const latestSequence = 3_001;
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              return {
                main: yield* plan(
                  pageQuery(tx, access, {
                    filter: mainListPageFilter({ before: 2_000, latestSequence }),
                    order: "descending",
                    limit: 50,
                  }),
                ),
                thread: yield* plan(
                  pageQuery(tx, access, {
                    filter: threadPageFilter({
                      parentMessageId: parent.message.id,
                      before: undefined,
                      latestSequence,
                    }),
                    order: "descending",
                    limit: 50,
                    threadParentId: parent.message.id,
                  }),
                ),
                sequences: yield* plan(channelSequencesQuery(tx, member)),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.main, `"Index Name":"messages_main_list_idx"`);
          assert.notInclude(plans.main, `"Index Name":"messages_channel_id_sequence_key"`);
          assert.include(plans.thread, `"Index Name":"messages_thread_idx"`);
          assert.include(plans.sequences, `"Index Name":"messages_unread_idx"`);
          // And they leave the tombstones out.
          const page = yield* listMessagesBefore(access, { before: 2_000, limit: 50 });
          assert.lengthOf(page.messages, 50);
          assert.isTrue(page.messages.every((message) => message.sequence % 7 !== 0));
          const thread = yield* team.thread(team.linus, team.generalId, parent.message.id);
          assert.isTrue(thread.replies.every((message) => message.sequence % 7 !== 0));
        }),
      ),
    planTestTimeout,
  );
});
