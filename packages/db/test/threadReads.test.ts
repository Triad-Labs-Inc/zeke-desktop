import { readdir, readFile } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { channelToken, personToken } from "@zeke/shared/mentionTokens";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  addConversationPeople,
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  listChannelsOf,
  listMessagesAfter,
  listMessagesBefore,
  listThreadReplies,
  deleteMessage,
  editMessage,
  markThreadRead,
  ParentMessageNotFound,
  sendMessage,
  setThreadFollow,
  startConversation,
} from "../src/index.ts";
import { messages, threadReads, users, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * What a thread's summary carries for its reader, against the real local
 * Postgres: the recent repliers kept on each reply, the seen position a
 * reply and a mark write, what each reader's reads say of it, the copy of
 * a conversation's history, and the backfill migration.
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
  const grace = yield* add("Grace");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (userId: string, channelId: string, text: string, parentMessageId?: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, {
        clientMessageId: crypto.randomUUID(),
        text,
        reply: parentMessageId === undefined ? null : { parentMessageId, alsoInChannel: false },
      }),
    );
  /** The parent's summary as `userId` reads it on the main list. */
  const summaryFor = (userId: string, channelId: string, parentId: string) =>
    Effect.gen(function* () {
      const page = yield* listMessagesBefore(yield* accessOf(userId, channelId), {
        before: undefined,
        limit: 100,
      });
      return page.messages.find((message) => message.id === parentId)?.thread ?? null;
    });
  /** Marks the thread seen as `userId`, and answers the position stored. */
  const mark = (userId: string, channelId: string, parentMessageId: string, sequence: number) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      Effect.map(
        markThreadRead(access, { parentMessageId, sequence }),
        (seen) => seen.lastSeenSequence,
      ),
    );
  /** Follows or unfollows the thread as `userId`, and answers what is stored. */
  const follow = (userId: string, channelId: string, parentMessageId: string, following: boolean) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      setThreadFollow(access, { parentMessageId, following }),
    );
  /** The parent's summary as `userId` reads it, as `[following, lastSeenSequence]`. */
  const stateOf = (userId: string, channelId: string, parentId: string) =>
    Effect.map(summaryFor(userId, channelId, parentId), (summary) => [
      summary?.following,
      summary?.lastSeenSequence,
    ]);
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    grace,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    summaryFor,
    mark,
    follow,
    stateOf,
  };
});

const idsOf = (repliers: ReadonlyArray<{ readonly userId: string }> | undefined) =>
  (repliers ?? []).map((replier) => replier.userId);

describe("a thread's recent repliers", () => {
  it.live(
    "are kept newest first, each person once, three at most, a replier moving to the front",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          const reply = (userId: string) => team.send(userId, team.generalId, "reply", id);
          const repliersNow = Effect.map(
            team.summaryFor(team.owner, team.generalId, id),
            (summary) => idsOf(summary?.recentRepliers),
          );

          yield* reply(team.ada);
          assert.deepStrictEqual(yield* repliersNow, [team.ada]);
          yield* reply(team.ada);
          assert.deepStrictEqual(yield* repliersNow, [team.ada]);
          yield* reply(team.linus);
          yield* reply(team.grace);
          assert.deepStrictEqual(yield* repliersNow, [team.grace, team.linus, team.ada]);
          // A fourth person pushes the oldest out.
          yield* reply(team.owner);
          assert.deepStrictEqual(yield* repliersNow, [team.owner, team.grace, team.linus]);
          // Someone already in the list moves to the front.
          const last = yield* reply(team.linus);
          assert.deepStrictEqual(yield* repliersNow, [team.linus, team.owner, team.grace]);
          // A reply carries its parent's repliers, with their names now.
          assert.deepStrictEqual(last.message.reply?.thread.recentRepliers, [
            { userId: team.linus, name: "Linus" },
            { userId: team.owner, name: "Owner" },
            { userId: team.grace, name: "Grace" },
          ]);
          const stored = yield* drizzleOf(yield* Database)
            .select({ count: messages.replyCount })
            .from(messages)
            .where(eq(messages.id, id));
          assert.strictEqual(stored[0]?.count, 6);
        }),
      ),
    timeout,
  );

  it.live(
    "read a renamed person by their name now and a deleted account as a null name",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          yield* team.send(team.ada, team.generalId, "reply", parent.message.id);
          yield* team.send(team.linus, team.generalId, "reply", parent.message.id);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.update(users).set({ name: "Linus T." }).where(eq(users.id, team.linus));
          yield* drizzle.delete(users).where(eq(users.id, team.ada));
          const summary = yield* team.summaryFor(team.owner, team.generalId, parent.message.id);
          assert.deepStrictEqual(summary?.recentRepliers, [
            { userId: team.linus, name: "Linus T." },
            { userId: team.ada, name: null },
          ]);
        }),
      ),
    timeout,
  );
});

describe("what a reader has seen of a thread", () => {
  it.live(
    "follows the parent's author and each replier, at their own reply, and nobody else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          const first = yield* team.send(team.ada, team.generalId, "one", id);
          // The sender has seen their own reply, in the send's answer.
          assert.deepStrictEqual(
            [first.message.reply?.thread.following, first.message.reply?.thread.lastSeenSequence],
            [true, 2],
          );
          yield* team.send(team.linus, team.generalId, "two", id);

          const seenBy = (userId: string) =>
            Effect.map(team.summaryFor(userId, team.generalId, id), (summary) => [
              summary?.following,
              summary?.lastSeenSequence,
              summary?.lastReplySequence,
            ]);
          // The parent's author follows with no row: nothing seen yet.
          assert.deepStrictEqual(yield* seenBy(team.owner), [true, 0, 3]);
          assert.deepStrictEqual(yield* seenBy(team.ada), [true, 2, 3]);
          assert.deepStrictEqual(yield* seenBy(team.linus), [true, 3, 3]);
          // Someone who never touched it does not follow it.
          assert.deepStrictEqual(yield* seenBy(team.grace), [false, 0, 3]);

          // Each kind of page carries the reader's own state.
          const access = yield* team.accessOf(team.ada, team.generalId);
          const feed = yield* listMessagesAfter(access, { after: 0, limit: 100 });
          assert.deepStrictEqual(
            feed.messages.map((message) => message.thread?.lastSeenSequence ?? null),
            [2, null, null],
          );
          assert.deepStrictEqual(
            feed.messages.map((message) => message.reply?.thread.lastSeenSequence ?? null),
            [null, 2, 2],
          );
          const thread = yield* listThreadReplies(access, {
            parentMessageId: id,
            before: undefined,
            limit: 50,
          });
          assert.deepStrictEqual(
            [thread.parent.thread?.following, thread.parent.thread?.lastSeenSequence],
            [true, 2],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a mark moves forward only, never past the last reply, and follows nothing by itself",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          yield* team.send(team.ada, team.generalId, "one", id);
          yield* team.send(team.owner, team.generalId, "in the channel");
          yield* team.send(team.ada, team.generalId, "two", id);

          // The parent's author, who has no row yet, gets one.
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, id, 2), 2);
          const summary = yield* team.summaryFor(team.owner, team.generalId, id);
          assert.deepStrictEqual([summary?.following, summary?.lastSeenSequence], [true, 2]);
          // An older mark changes nothing.
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, id, 1), 2);
          // A mark past the last reply is cut down to it.
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, id, 99), 4);
          // Opening a thread one does not follow writes nothing.
          assert.strictEqual(yield* team.mark(team.grace, team.generalId, id, 4), 0);
          const grace = yield* team.summaryFor(team.grace, team.generalId, id);
          assert.deepStrictEqual([grace?.following, grace?.lastSeenSequence], [false, 0]);
          // A thread with no reply yet: the author's row at 0.
          const quiet = yield* team.send(team.owner, team.generalId, "quiet");
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, quiet.message.id, 7), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a reply that names someone makes them follow, with the thread new to them; @channel does not",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          yield* team.send(team.linus, team.generalId, "an early reply", id);
          const named = yield* team.send(
            team.ada,
            team.generalId,
            `${personToken(team.grace)} and ${personToken(team.linus)}, look ${channelToken}`,
            id,
          );
          const graceNow = yield* team.summaryFor(team.grace, team.generalId, id);
          // Grace follows, and has seen nothing: the reply naming her is new.
          assert.deepStrictEqual(
            [graceNow?.following, graceNow?.lastSeenSequence, graceNow?.lastReplySequence],
            [true, 0, named.message.sequence],
          );
          // Linus already followed: his row stays where his own reply put it.
          const linusNow = yield* team.summaryFor(team.linus, team.generalId, id);
          assert.deepStrictEqual([linusNow?.following, linusNow?.lastSeenSequence], [true, 2]);
          // `@channel` reached the owner too, but makes nobody follow: the
          // owner follows only as the parent's author, with no row.
          const rows = yield* drizzleOf(yield* Database)
            .select({ userId: threadReads.userId })
            .from(threadReads)
            .where(eq(threadReads.parentMessageId, id));
          assert.deepStrictEqual(
            new Set(rows.map((row) => row.userId)),
            new Set([team.linus, team.ada, team.grace]),
          );
          // Someone named who is not in the channel gets no row.
          const secret = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "secret",
            visibility: "private",
          });
          const hidden = yield* team.send(team.owner, secret.id, "parent");
          yield* team.send(team.owner, secret.id, `${personToken(team.grace)}?`, hidden.message.id);
          const hiddenRows = yield* drizzleOf(yield* Database)
            .select({ userId: threadReads.userId })
            .from(threadReads)
            .where(eq(threadReads.parentMessageId, hidden.message.id));
          assert.deepStrictEqual(
            hiddenRows.map((row) => row.userId),
            [team.owner],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a mark of anything but a thread parent of this channel is the one ParentMessageNotFound",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const reply = yield* team.send(team.ada, team.generalId, "reply", parent.message.id);
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          const elsewhere = yield* team.send(team.owner, news.id, "in news");
          // A history line of a conversation.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          yield* team.send(team.ada, pair.conversation.id, "hi");
          yield* addConversationPeople(
            yield* team.accessOf(team.ada, pair.conversation.id),
            [team.grace],
            "none",
          );
          const historyLine = yield* listMessagesAfter(
            yield* team.accessOf(team.ada, pair.conversation.id),
            { after: 0, limit: 10 },
          );
          const lineId = historyLine.messages.find((message) => message.event !== null)?.id ?? "";
          assert.notStrictEqual(lineId, "");
          // Another workspace's message.
          const otherOwner = yield* insertUser("Other");
          const other = yield* createWorkspace({ name: "Other", userId: otherOwner });
          const otherMember = yield* findWorkspaceMember({
            workspaceId: other.id,
            userId: otherOwner,
          });
          const otherGeneral = (yield* listChannelsOf(otherMember))[0]?.id ?? "";
          const foreign = yield* sendMessage(yield* findChannelAccess(otherMember, otherGeneral), {
            clientMessageId: crypto.randomUUID(),
            text: "theirs",
            reply: null,
          });

          for (const [what, channelId, messageId] of [
            ["a reply", team.generalId, reply.message.id],
            ["another channel's message", team.generalId, elsewhere.message.id],
            ["another workspace's message", team.generalId, foreign.message.id],
            ["an unknown id", team.generalId, crypto.randomUUID()],
            ["an id that is not a uuid", team.generalId, "not-a-uuid"],
            ["a history line", pair.conversation.id, lineId],
          ] as const) {
            const failure = yield* Effect.flip(team.mark(team.ada, channelId, messageId, 1));
            assert.instanceOf(failure, ParentMessageNotFound, what);
          }
          const rows = yield* drizzleOf(yield* Database)
            .select({ userId: threadReads.userId })
            .from(threadReads)
            .where(eq(threadReads.workspaceId, team.workspaceId));
          // Only the replier's own row, from their reply.
          assert.deepStrictEqual(
            rows.map((row) => row.userId),
            [team.ada],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "someone who only views a public channel may ask, and has nothing written",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          const parent = yield* team.send(team.owner, news.id, "parent");
          yield* team.send(team.owner, news.id, "reply", parent.message.id);
          const access = yield* team.accessOf(team.grace, news.id);
          assert.isFalse(access.isInChannel);
          assert.deepStrictEqual(
            yield* markThreadRead(access, {
              parentMessageId: parent.message.id.toUpperCase(),
              sequence: 2,
            }),
            // The id as stored, however the request wrote it; nothing is
            // written for someone who does not follow the thread.
            { parentMessageId: parent.message.id, following: false, lastSeenSequence: 0 },
          );
        }),
      ),
    timeout,
  );
});

describe("following and unfollowing a thread", () => {
  it.live(
    "the parent's author unfollows and follows again; following marks what is there as seen",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          yield* team.send(team.ada, team.generalId, "one", id);
          assert.deepStrictEqual(yield* team.stateOf(team.owner, team.generalId, id), [true, 0]);

          assert.deepStrictEqual(yield* team.follow(team.owner, team.generalId, id, false), {
            parentMessageId: id,
            following: false,
            lastSeenSequence: 0,
          });
          assert.deepStrictEqual(yield* team.stateOf(team.owner, team.generalId, id), [false, 0]);
          // Asking again stores the same.
          assert.isFalse((yield* team.follow(team.owner, team.generalId, id, false)).following);
          // A later reply does not follow the author again, and a mark writes nothing.
          yield* team.send(team.ada, team.generalId, "two", id);
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, id, 3), 0);
          assert.deepStrictEqual(yield* team.stateOf(team.owner, team.generalId, id), [false, 0]);

          // Following again moves the seen position to the last reply.
          assert.deepStrictEqual(yield* team.follow(team.owner, team.generalId, id, true), {
            parentMessageId: id,
            following: true,
            lastSeenSequence: 3,
          });
          assert.deepStrictEqual(yield* team.stateOf(team.owner, team.generalId, id), [true, 3]);
          // A mark moves it forward again from there.
          yield* team.send(team.ada, team.generalId, "three", id);
          assert.strictEqual(yield* team.mark(team.owner, team.generalId, id, 4), 4);
        }),
      ),
    timeout,
  );

  it.live(
    "someone who never touched a thread follows it, also from a public channel they only view",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          const parent = yield* team.send(team.owner, news.id, "parent");
          const id = parent.message.id;
          yield* team.send(team.owner, news.id, "reply", id);
          assert.isFalse((yield* team.accessOf(team.grace, news.id)).isInChannel);
          assert.deepStrictEqual(yield* team.stateOf(team.grace, news.id, id), [false, 0]);

          assert.deepStrictEqual(yield* team.follow(team.grace, news.id, id, true), {
            parentMessageId: id,
            following: true,
            lastSeenSequence: 2,
          });
          yield* team.send(team.owner, news.id, "more", id);
          assert.deepStrictEqual(yield* team.stateOf(team.grace, news.id, id), [true, 2]);
          assert.strictEqual(yield* team.mark(team.grace, news.id, id, 3), 3);

          assert.deepStrictEqual(yield* team.follow(team.grace, news.id, id, false), {
            parentMessageId: id,
            following: false,
            lastSeenSequence: 0,
          });
          assert.deepStrictEqual(yield* team.stateOf(team.grace, news.id, id), [false, 0]);
          // A parent with no reply yet can be followed too.
          const quiet = yield* team.send(team.owner, news.id, "quiet");
          assert.deepStrictEqual(yield* team.follow(team.grace, news.id, quiet.message.id, true), {
            parentMessageId: quiet.message.id,
            following: true,
            lastSeenSequence: 0,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "a reply follows its author again; a mention by name follows only someone with no row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          yield* team.send(team.ada, team.generalId, "one", id);
          yield* team.follow(team.ada, team.generalId, id, false);
          assert.deepStrictEqual(yield* team.stateOf(team.ada, team.generalId, id), [false, 0]);
          // Replying is joining in: Ada follows again, at her own reply.
          const again = yield* team.send(team.ada, team.generalId, "two", id);
          assert.deepStrictEqual(
            [again.message.reply?.thread.following, again.message.reply?.thread.lastSeenSequence],
            [true, 3],
          );

          // Linus stops following, then is named: he stays unfollowed. Grace,
          // who never followed (even after a redundant unfollow), is named and
          // follows with the thread new to her.
          yield* team.follow(team.linus, team.generalId, id, true);
          yield* team.follow(team.linus, team.generalId, id, false);
          assert.deepStrictEqual(yield* team.follow(team.grace, team.generalId, id, false), {
            parentMessageId: id,
            following: false,
            lastSeenSequence: 0,
          });
          yield* team.send(
            team.ada,
            team.generalId,
            `${personToken(team.linus)} ${personToken(team.grace)} ${channelToken}`,
            id,
          );
          assert.deepStrictEqual(yield* team.stateOf(team.linus, team.generalId, id), [false, 0]);
          assert.deepStrictEqual(yield* team.stateOf(team.grace, team.generalId, id), [true, 0]);

          // An edit that newly names him leaves him unfollowed too.
          const plain = yield* team.send(team.ada, team.generalId, "plain", id);
          yield* editMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: plain.message.id,
            text: `now ${personToken(team.linus)}`,
          });
          assert.deepStrictEqual(yield* team.stateOf(team.linus, team.generalId, id), [false, 0]);
          // `@channel` made nobody follow: the owner follows as the author only.
          const rows = yield* drizzleOf(yield* Database)
            .select({ userId: threadReads.userId, following: threadReads.following })
            .from(threadReads)
            .where(eq(threadReads.parentMessageId, id));
          assert.deepStrictEqual(
            new Map(rows.map((row) => [row.userId, row.following])),
            new Map([
              [team.ada, true],
              [team.linus, false],
              [team.grace, true],
            ]),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "anything but a thread parent of this channel that pages show is the one ParentMessageNotFound",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const reply = yield* team.send(team.ada, team.generalId, "reply", parent.message.id);
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          const elsewhere = yield* team.send(team.owner, news.id, "in news");
          // A deleted message with no reply is a hidden tombstone.
          const gone = yield* team.send(team.owner, team.generalId, "gone");
          yield* deleteMessage(yield* team.accessOf(team.owner, team.generalId), {
            messageId: gone.message.id,
          });
          for (const [what, messageId] of [
            ["a reply", reply.message.id],
            ["another channel's message", elsewhere.message.id],
            ["a hidden tombstone", gone.message.id],
            ["an unknown id", crypto.randomUUID()],
            ["an id that is not a uuid", "not-a-uuid"],
          ] as const) {
            for (const following of [true, false]) {
              const failure = yield* Effect.flip(
                team.follow(team.grace, team.generalId, messageId, following),
              );
              assert.instanceOf(failure, ParentMessageNotFound, what);
            }
          }
          const rows = yield* drizzleOf(yield* Database)
            .select({ userId: threadReads.userId })
            .from(threadReads)
            .where(eq(threadReads.userId, team.grace));
          assert.deepStrictEqual(rows, []);
        }),
      ),
    timeout,
  );
});

describe("a shared conversation history", () => {
  it.live(
    "keeps each copied thread's repliers, what each person had seen of it, and who unfollowed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const id = pair.conversation.id;
          const parent = yield* team.send(team.ada, id, "parent");
          yield* team.send(team.linus, id, "reply", parent.message.id);
          yield* team.follow(team.ada, id, parent.message.id, false);
          // Follow choices on a message with no reply yet survive the copy too:
          // Ada unfollows her own message; Linus explicitly follows it.
          const quiet = yield* team.send(team.ada, id, "quiet");
          yield* team.follow(team.ada, id, quiet.message.id, false);
          yield* team.follow(team.linus, id, quiet.message.id, true);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.ada, id),
            [team.grace],
            "shared",
          );
          const copy = added.conversation.id;
          const page = yield* listMessagesBefore(yield* team.accessOf(team.linus, copy), {
            before: undefined,
            limit: 10,
          });
          const copiedParentId = page.messages.find((message) => message.sequence === 1)?.id ?? "";
          const copiedQuietId = page.messages.find((message) => message.sequence === 3)?.id ?? "";
          const copied = page.messages.find((message) => message.sequence === 1)?.thread;
          assert.deepStrictEqual(idsOf(copied?.recentRepliers), [team.linus]);
          assert.deepStrictEqual([copied?.following, copied?.lastSeenSequence], [true, 2]);
          // Ada stopped following before the copy: so she does in the copy.
          assert.deepStrictEqual(yield* team.stateOf(team.ada, copy, copiedParentId), [false, 0]);
          // Once the copied 0-reply message gets a reply from Grace, Ada stays
          // unfollowed and Linus is following with the new reply unseen.
          yield* team.send(team.grace, copy, "first reply", copiedQuietId);
          assert.deepStrictEqual(yield* team.stateOf(team.ada, copy, copiedQuietId), [false, 0]);
          assert.deepStrictEqual(yield* team.stateOf(team.linus, copy, copiedQuietId), [true, 0]);
        }),
      ),
    timeout,
  );
});

describe("the backfill migration of thread repliers and seen positions", () => {
  const backfillStatements = Effect.promise(async () => {
    const folder = new URL("../migrations/", import.meta.url);
    const name = (await readdir(folder)).find((entry) =>
      entry.endsWith("_backfill_thread_repliers_and_reads"),
    );
    if (name === undefined) {
      throw new Error("The backfill migration of threads is missing.");
    }
    const text = await readFile(new URL(`${name}/migration.sql`, folder), "utf8");
    return text
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  });

  it.live(
    "fills each thread's repliers and gives its followers a row at its last reply, and can run twice",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          const id = parent.message.id;
          for (const userId of [team.ada, team.linus, team.ada, team.grace]) {
            yield* team.send(userId, team.generalId, "reply", id);
          }
          // Someone who deleted their account since: their reply has no author.
          const gone = yield* team.add("Gone");
          yield* team.send(gone, team.generalId, "reply", id);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, gone));
          // A row already there says what Grace really saw: kept.
          yield* team.mark(team.grace, team.generalId, id, 5);
          // As a thread counted before the column and the table existed.
          yield* drizzle
            .update(messages)
            .set({ recentReplierIds: [] })
            .where(eq(messages.workspaceId, team.workspaceId));
          yield* drizzle
            .delete(threadReads)
            .where(
              sql`${threadReads.workspaceId} = ${team.workspaceId} and ${threadReads.userId} <> ${team.grace}`,
            );

          // Kept to this test's workspace: as written, each statement covers
          // every thread in the database, and the other test files delete
          // theirs while it runs.
          const ownRowsOnly = (statement: string) => {
            const marker = 'WHERE "parent".';
            if (statement.split(marker).length !== 2) {
              throw new Error("The backfill's statement no longer reads as this test expects.");
            }
            return statement.replace(
              marker,
              `WHERE "parent"."workspace_id" = '${team.workspaceId}' AND "parent".`,
            );
          };
          for (let run = 0; run < 2; run += 1) {
            for (const statement of yield* backfillStatements) {
              yield* drizzle.execute(sql.raw(ownRowsOnly(statement)));
            }
          }

          const seen = (userId: string) =>
            Effect.map(team.summaryFor(userId, team.generalId, id), (summary) => [
              summary?.following,
              summary?.lastSeenSequence,
            ]);
          const summary = yield* team.summaryFor(team.owner, team.generalId, id);
          // The deleted account's reply has no author left to name.
          assert.deepStrictEqual(idsOf(summary?.recentRepliers), [
            team.grace,
            team.ada,
            team.linus,
          ]);
          assert.strictEqual(summary?.lastReplySequence, 6);
          for (const userId of [team.owner, team.ada, team.linus]) {
            assert.deepStrictEqual(yield* seen(userId), [true, 6], userId);
          }
          assert.deepStrictEqual(yield* seen(team.grace), [true, 5]);
          // A thread with no reply gets nothing.
          const rows = yield* drizzle
            .select({ parent: threadReads.parentMessageId })
            .from(threadReads)
            .where(eq(threadReads.workspaceId, team.workspaceId));
          assert.deepStrictEqual(new Set(rows.map((row) => row.parent)), new Set([id]));
          // A reply after it is kept as usual.
          yield* team.send(team.linus, team.generalId, "later", id);
          const after = yield* team.summaryFor(team.owner, team.generalId, id);
          assert.deepStrictEqual(idsOf(after?.recentRepliers), [team.linus, team.grace, team.ada]);
        }),
      ),
    timeout,
  );
});
