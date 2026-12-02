import { assert, describe, it } from "@effect/vitest";
import { conversationHistoryCopyLimit, excerptOf, MessageId } from "@zeke/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  ConversationHistoryTooLong,
  ConversationPersonGone,
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findConversation,
  findWorkspaceMember,
  hideConversation,
  listChannelSequences,
  listChannelsOf,
  listConversationsOf,
  listMessagesAfter,
  listMessagesBefore,
  listThreadReplies,
  NoChannelAccess,
  ParentMessageNotFound,
  removeWorkspaceMember,
  ReplyNotAllowed,
  sendMessage,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { pageQuery } from "../src/messageRows.ts";
import { mainListPageFilter } from "../src/messages.ts";
import { messages, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import { threadPageFilter } from "../src/threads.ts";
import {
  atLocalDatabase,
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Threads against the real local Postgres: replies take the channel's
 * sequence under its lock, the parent's stored summary stays exact under
 * concurrent replies, one level only, send once, the three kinds of page,
 * the thread page, the excerpt, the history copy, and conversations.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(role === "guest" ? { accessEndsAt: new Date(Date.now() + 60 * 60_000) } : {}),
      });
      return userId;
    });
  const member = yield* add("Member", "member");
  const otherMember = yield* add("OtherMember", "member");
  const guest = yield* add("Guest", "guest");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  const channel = (userId: string, name: string, visibility: "public" | "private") =>
    Effect.map(
      Effect.flatMap(memberOf(userId), (workspaceMember) =>
        createChannel(workspaceMember, { name, visibility }),
      ),
      (created) => created.id,
    );
  /** Sends `text` as `userId`, a reply when `parentMessageId` is given. */
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: {
      readonly parentMessageId?: string;
      readonly alsoInChannel?: boolean;
      readonly clientMessageId?: string;
    } = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, {
        clientMessageId: options.clientMessageId ?? crypto.randomUUID(),
        text,
        reply:
          options.parentMessageId === undefined
            ? null
            : {
                parentMessageId: options.parentMessageId,
                alsoInChannel: options.alsoInChannel ?? false,
              },
      }),
    );
  const thread = (
    userId: string,
    channelId: string,
    parentMessageId: string,
    page: { readonly before?: number; readonly limit?: number } = {},
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listThreadReplies(access, {
        parentMessageId,
        before: page.before,
        limit: page.limit ?? 50,
      }),
    );
  const feed = (userId: string, channelId: string, after = 0, limit = 100) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesAfter(access, { after, limit }),
    );
  const mainList = (userId: string, channelId: string, before?: number, limit = 50) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      listMessagesBefore(access, { before, limit }),
    );
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    member,
    otherMember,
    guest,
    generalId,
    add,
    memberOf,
    accessOf,
    channel,
    send,
    thread,
    feed,
    mainList,
  };
});

/** A message's stored row, straight from the table. */
const storedRow = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        replyCount: messages.replyCount,
        lastReplySequence: messages.lastReplySequence,
        parentMessageId: messages.parentMessageId,
        alsoInChannel: messages.alsoInChannel,
      })
      .from(messages)
      .where(eq(messages.id, messageId));
    return row;
  });

const storedCount = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.channelId, channelId));
    return row?.count ?? 0;
  });

const sequencesOf = (items: ReadonlyArray<{ readonly sequence: number }>) =>
  items.map((item) => item.sequence);

describe("sending a reply", () => {
  it.live(
    "takes the channel's next sequence and counts itself on the parent",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "the parent");
          assert.isNull(parent.message.thread);
          assert.isNull(parent.message.reply);
          const first = yield* team.send(team.owner, team.generalId, "first reply", {
            parentMessageId: parent.message.id,
          });
          yield* team.send(team.owner, team.generalId, "in the channel");
          const second = yield* team.send(team.member, team.generalId, "second reply", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          assert.deepStrictEqual(
            [first.message.sequence, second.message.sequence, second.latestSequence],
            [2, 4, 4],
          );
          // The answer carries the parent's new summary.
          assert.deepStrictEqual(first.message.reply, {
            parentMessageId: parent.message.id,
            parentSequence: 1,
            parentPosition: parent.message.position,
            parentExcerpt: "the parent",
            parentExcerptCut: false,
            alsoInChannel: false,
            thread: {
              replyCount: 1,
              lastReplyAt: first.message.createdAt,
              lastReplySequence: 2,
              recentRepliers: [{ userId: team.owner, name: "Owner" }],
              // The sender has seen their own reply.
              following: true,
              lastSeenSequence: 2,
            },
          });
          assert.strictEqual(second.message.reply?.alsoInChannel, true);
          assert.deepStrictEqual(second.message.reply?.thread, {
            replyCount: 2,
            lastReplyAt: second.message.createdAt,
            lastReplySequence: 4,
            recentRepliers: [
              { userId: team.member, name: "Member" },
              { userId: team.owner, name: "Owner" },
            ],
            following: true,
            lastSeenSequence: 4,
          });
          assert.isNull(first.message.thread);
          // The time is the reply's own, to the microsecond.
          const drizzle = drizzleOf(yield* Database);
          const result = yield* drizzle.execute<{ same: boolean }>(
            sql`select parent.last_reply_at = reply.created_at as same
              from messages parent, messages reply
              where parent.id = ${parent.message.id} and reply.id = ${second.message.id}`,
          );
          assert.isTrue(result.rows[0]?.same);
          const [read] = (yield* team.feed(team.member, team.generalId, 0, 1)).messages;
          assert.deepStrictEqual(read?.thread, second.message.reply?.thread);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps every count exact and every sequence unique under many replies at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parents = [
            yield* team.send(team.member, team.generalId, "one"),
            yield* team.send(team.member, team.generalId, "two"),
            yield* team.send(team.member, team.generalId, "three"),
          ];
          const senders = [team.owner, team.member, team.otherMember];
          const accesses = yield* Effect.forEach(senders, (userId) =>
            team.accessOf(userId, team.generalId),
          );
          // 40 replies to the first parent, 20 to each of the others, 10 plain messages.
          const plan = [
            ...Array.from({ length: 40 }, () => parents[0]?.message.id ?? null),
            ...Array.from({ length: 20 }, () => parents[1]?.message.id ?? null),
            ...Array.from({ length: 20 }, () => parents[2]?.message.id ?? null),
            ...Array.from({ length: 10 }, () => null),
          ];
          const sent = yield* Effect.forEach(
            plan,
            (parentMessageId, index) =>
              sendMessage(accesses[index % accesses.length]!, {
                clientMessageId: crypto.randomUUID(),
                text: `message ${index}`,
                reply: parentMessageId === null ? null : { parentMessageId, alsoInChannel: false },
              }),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(
            sequencesOf(sent.map((result) => result.message)).toSorted((a, b) => a - b),
            Array.from({ length: 90 }, (_, index) => index + 4),
          );
          for (const [index, expected] of [40, 20, 20].entries()) {
            const parentId = parents[index]?.message.id ?? "";
            const replies = sent.filter(
              (result) => result.message.reply?.parentMessageId === parentId,
            );
            const row = yield* storedRow(parentId);
            assert.strictEqual(row?.replyCount, expected);
            assert.strictEqual(
              row?.lastReplySequence,
              Math.max(...sequencesOf(replies.map((result) => result.message))),
            );
            // Each reply saw the count of those before it, so the counts run 1 to n.
            assert.deepStrictEqual(
              replies
                .map((result) => result.message.reply?.thread.replyCount)
                .toSorted((a, b) => (a ?? 0) - (b ?? 0)),
              Array.from({ length: expected }, (_, count) => count + 1),
            );
          }
        }),
      ),
    30_000,
  );

  it.live(
    "goes one level deep only, and never to a history line",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const plain = yield* team.send(team.member, team.generalId, "reply", {
            parentMessageId: parent.message.id,
          });
          const alsoSent = yield* team.send(team.member, team.generalId, "also sent", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          for (const reply of [plain, alsoSent]) {
            const refused = yield* Effect.flip(
              team.send(team.member, team.generalId, "deeper", {
                parentMessageId: reply.message.id,
              }),
            );
            assert.instanceOf(refused, ReplyNotAllowed);
          }
          // A conversation's history line.
          const pair = (yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ])).conversation.id;
          yield* team.send(team.member, pair, "hello");
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.owner],
            "none",
          );
          const [line] = (yield* team.feed(team.member, pair, 1)).messages;
          assert.strictEqual(line?.sequence, added.historyLines?.original);
          assert.isNotNull(line?.event);
          const refused = yield* Effect.flip(
            team.send(team.member, pair, "to a line", { parentMessageId: line?.id ?? "" }),
          );
          assert.instanceOf(refused, ReplyNotAllowed);
          // Nothing was written by the refusals.
          assert.strictEqual(yield* storedCount(team.generalId), 3);
          assert.strictEqual((yield* storedRow(parent.message.id))?.replyCount, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "answers one error for a parent in another channel, another workspace, or none",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const secret = yield* team.channel(team.owner, "secret", "private");
          const secretMessage = yield* team.send(team.owner, secret, "secret");
          const news = yield* team.channel(team.member, "news", "public");
          const newsMessage = yield* team.send(team.member, news, "news");
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceMember = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          const gracesGeneral = (yield* listChannelsOf(graceMember))[0]?.id ?? "";
          const gracesMessage = yield* sendMessage(
            yield* findChannelAccess(graceMember, gracesGeneral),
            { clientMessageId: crypto.randomUUID(), text: "hers", reply: null },
          );
          yield* team.send(team.member, team.generalId, "ours");
          for (const parentMessageId of [
            secretMessage.message.id,
            newsMessage.message.id,
            gracesMessage.message.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            const refused = yield* Effect.flip(
              team.send(team.member, team.generalId, "reply", { parentMessageId }),
            );
            assert.instanceOf(refused, ParentMessageNotFound, parentMessageId);
          }
          assert.strictEqual(yield* storedCount(team.generalId), 1);
          for (const message of [secretMessage, newsMessage, gracesMessage]) {
            assert.strictEqual((yield* storedRow(message.message.id))?.replyCount, 0);
          }
        }),
      ),
    timeout,
  );
});

describe("sending a reply again with the same clientMessageId", () => {
  it.live(
    "answers the saved message whatever parent or flag the retry names, and writes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const other = yield* team.send(team.member, team.generalId, "other parent");
          const clientMessageId = crypto.randomUUID();
          const first = yield* team.send(team.member, team.generalId, "reply", {
            parentMessageId: parent.message.id,
            clientMessageId,
          });
          const retries = [
            { parentMessageId: parent.message.id },
            { parentMessageId: other.message.id },
            {},
            { parentMessageId: parent.message.id, alsoInChannel: true },
            { parentMessageId: "not-a-uuid" },
          ];
          for (const retry of retries) {
            const again = yield* team.send(team.member, team.generalId, "different", {
              ...retry,
              clientMessageId,
            });
            assert.deepStrictEqual(again.message, first.message);
            assert.strictEqual(again.latestSequence, 3);
          }
          // A message sent without a parent stays one, whatever its retry names.
          const plainId = crypto.randomUUID();
          const plain = yield* team.send(team.member, team.generalId, "plain", {
            clientMessageId: plainId,
          });
          const plainAgain = yield* team.send(team.member, team.generalId, "plain", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
            clientMessageId: plainId,
          });
          assert.deepStrictEqual(plainAgain.message, plain.message);
          assert.strictEqual(yield* storedCount(team.generalId), 4);
          assert.deepStrictEqual(yield* storedRow(parent.message.id), {
            replyCount: 1,
            lastReplySequence: 3,
            parentMessageId: null,
            alsoInChannel: false,
          });
          assert.strictEqual((yield* storedRow(other.message.id))?.replyCount, 0);
        }),
      ),
    timeout,
  );
});

describe("the channel's pages", () => {
  it.live(
    "give full main-list pages down to the start when the newest rows are all replies",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.member,
            count: 120,
          });
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const alsoSent = yield* team.send(team.member, team.generalId, "also sent", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.member,
            count: 600,
            parentMessageId: parent.message.id,
          });
          // 120 messages, the parent (121), the also-sent reply (122), 600 plain replies.
          const mainListSequences = Array.from({ length: 122 }, (_, index) => index + 1);
          const newest = yield* team.mainList(team.member, team.generalId);
          assert.strictEqual(newest.latestSequence, 722);
          assert.deepStrictEqual(sequencesOf(newest.messages), mainListSequences.slice(-50));
          assert.isTrue(newest.hasMore);
          const shown = newest.messages.at(-1);
          assert.strictEqual(shown?.id, alsoSent.message.id);
          assert.strictEqual(shown?.reply?.alsoInChannel, true);
          assert.strictEqual(shown?.reply?.thread.replyCount, 601);
          const parentShown = newest.messages.at(-2);
          assert.deepStrictEqual(
            [parentShown?.thread?.replyCount, parentShown?.thread?.lastReplySequence],
            [601, 722],
          );

          const collected = [...newest.messages];
          let page = newest;
          while (page.hasMore) {
            const before = page.messages[0]?.sequence ?? 0;
            page = yield* team.mainList(team.member, team.generalId, before);
            const expected = mainListSequences.filter((sequence) => sequence < before);
            assert.deepStrictEqual(sequencesOf(page.messages), expected.slice(-50), `${before}`);
            assert.strictEqual(page.hasMore, expected.length > 50, `${before}`);
            assert.strictEqual(page.latestSequence, 722);
            collected.unshift(...page.messages);
          }
          assert.deepStrictEqual(sequencesOf(collected), mainListSequences);
          // A page that holds exactly the rest says there is no more.
          const rest = yield* team.mainList(team.member, team.generalId, 51);
          assert.deepStrictEqual(
            sequencesOf(rest.messages),
            Array.from({ length: 50 }, (_, index) => index + 1),
          );
          assert.isFalse(rest.hasMore);
        }),
      ),
    30_000,
  );

  it.live(
    "give every row in a feed page, each reply with its parent's summary now",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          yield* team.send(team.owner, team.generalId, "reply 1", {
            parentMessageId: parent.message.id,
          });
          yield* team.send(team.owner, team.generalId, "between");
          yield* team.send(team.owner, team.generalId, "reply 2", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          const page = yield* team.feed(team.member, team.generalId, 0);
          assert.deepStrictEqual(sequencesOf(page.messages), [1, 2, 3, 4]);
          assert.strictEqual(page.latestSequence, 4);
          const counts = page.messages.map(
            (message) => message.reply?.thread.replyCount ?? message.thread?.replyCount ?? null,
          );
          assert.deepStrictEqual(counts, [2, 2, null, 2]);
          // A reply read later carries the newer count.
          yield* team.send(team.owner, team.generalId, "reply 3", {
            parentMessageId: parent.message.id,
          });
          const later = yield* team.feed(team.member, team.generalId, 1, 1);
          assert.deepStrictEqual(later.messages[0]?.reply?.thread.replyCount, 3);
          assert.deepStrictEqual(later.messages[0]?.reply?.thread.lastReplySequence, 5);
          assert.isTrue(later.hasMore);
          // Without the plain replies, the main list holds 1, 3 and 4.
          assert.deepStrictEqual(
            sequencesOf((yield* team.mainList(team.member, team.generalId)).messages),
            [1, 3, 4],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "can read the main list through the partial index and a thread through the thread index",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const rows = (channelId: string, count: number, parentMessageId?: string) =>
            insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId,
              authorUserId: team.member,
              count,
              ...(parentMessageId === undefined ? {} : { parentMessageId }),
            });
          // The thread is a small part of the channel, and the channel's
          // newest rows are mostly another thread's plain replies: enough of
          // them that walking the channel's index back to the thread's
          // replies costs clearly more than the thread's index. With 1,000
          // the two came within a tenth of each other, and the thread
          // index's cost moves with how the random parent ids sort, so the
          // planner's choice flipped from run to run.
          yield* rows(team.generalId, 300, parent.message.id);
          yield* rows(team.generalId, 2_000);
          const busy = yield* team.send(team.member, team.generalId, "busy parent");
          yield* rows(team.generalId, 3_000, busy.message.id);
          // Other channels and another workspace hold rows of both kinds too.
          const other = yield* team.channel(team.member, "other", "public");
          const otherParent = yield* team.send(team.member, other, "other parent");
          yield* rows(other, 500, otherParent.message.id);
          yield* rows(other, 500);
          const otherTeam = yield* makeTeam;
          const farParent = yield* otherTeam.send(otherTeam.member, otherTeam.generalId, "far");
          yield* insertMessagesForTests({
            workspaceId: otherTeam.workspaceId,
            channelId: otherTeam.generalId,
            authorUserId: otherTeam.member,
            count: 500,
            parentMessageId: farParent.message.id,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const access = yield* team.accessOf(team.member, team.generalId);
          const latestSequence = 5_302;
          // Inside a transaction that allows index scans only, so the plan
          // cannot fall back to reading the table and sorting it when the
          // statistics guess a handful of rows: it shows which index serves
          // each page, and Postgres uses a partial index only when the
          // query's condition implies the index's.
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              const found: Array<{ readonly name: string; readonly plan: string }> = [];
              for (const before of [undefined, 1_000]) {
                found.push({
                  name: `main list before ${before}`,
                  plan: yield* plan(
                    pageQuery(tx, access, {
                      filter: mainListPageFilter({ before, latestSequence }),
                      order: "descending",
                      limit: 50,
                    }),
                  ),
                });
                found.push({
                  name: `thread before ${before}`,
                  plan: yield* plan(
                    pageQuery(tx, access, {
                      filter: threadPageFilter({
                        parentMessageId: parent.message.id,
                        before,
                        latestSequence,
                      }),
                      order: "descending",
                      limit: 50,
                      threadParentId: parent.message.id,
                    }),
                  ),
                });
              }
              return found;
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          for (const { name, plan } of plans) {
            const index = name.startsWith("main")
              ? "messages_main_list_idx"
              : "messages_thread_idx";
            assert.include(plan, `"Index Name":"${index}"`, name);
            // Not the channel's index with a filter, which walks past every
            // row the page leaves out.
            assert.notInclude(plan, `"Index Name":"messages_channel_id_sequence_key"`, name);
            if (name.startsWith("thread")) {
              // The parent's repliers and the reader's seen position are
              // read once for the page (an init plan), not once per reply.
              assert.include(plan, `"Subplan Name":"InitPlan`, name);
            }
          }
          // The pages read what they should.
          const page = yield* team.mainList(team.member, team.generalId, undefined, 50);
          assert.deepStrictEqual(
            sequencesOf(page.messages),
            Array.from({ length: 50 }, (_, index) => 2_253 + index),
          );
          assert.strictEqual(page.latestSequence, latestSequence);
          assert.isTrue(page.hasMore);
          const thread = yield* team.thread(team.member, team.generalId, parent.message.id, {
            limit: 50,
          });
          assert.deepStrictEqual(
            sequencesOf(thread.replies),
            Array.from({ length: 50 }, (_, index) => 252 + index),
          );
          assert.strictEqual(thread.replies[0]?.reply?.parentExcerptCut, false);
        }),
      ),
    planTestTimeout,
  );
});

describe("listThreadReplies", () => {
  it.live(
    "pages a long thread to its start, with its parent and an exact latest sequence",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const other = yield* team.send(team.member, team.generalId, "other");
          const replySequences: Array<number> = [];
          for (let index = 0; index < 25; index += 1) {
            const target = index % 5 === 0 ? other : parent;
            const sent = yield* team.send(team.owner, team.generalId, `reply ${index}`, {
              parentMessageId: target.message.id,
            });
            if (target === parent) replySequences.push(sent.message.sequence);
            if (index % 7 === 0) yield* team.send(team.owner, team.generalId, "channel");
          }
          const latest = (yield* team.feed(team.member, team.generalId, 0, 100)).latestSequence;
          const newest = yield* team.thread(team.member, team.generalId, parent.message.id, {
            limit: 8,
          });
          assert.strictEqual(newest.latestSequence, latest);
          assert.strictEqual(newest.parent.id, parent.message.id);
          assert.strictEqual(newest.parent.thread?.replyCount, 20);
          assert.strictEqual(newest.parent.thread?.lastReplySequence, replySequences.at(-1));
          assert.deepStrictEqual(sequencesOf(newest.replies), replySequences.slice(-8));
          assert.isTrue(newest.hasMore);
          const collected = [...newest.replies];
          let page = newest;
          while (page.hasMore) {
            page = yield* team.thread(team.member, team.generalId, parent.message.id, {
              before: page.replies[0]?.sequence ?? 0,
              limit: 8,
            });
            collected.unshift(...page.replies);
          }
          assert.deepStrictEqual(sequencesOf(collected), replySequences);
          assert.isTrue(
            collected.every((reply) => reply.reply?.parentMessageId === parent.message.id),
          );
          // An empty thread answers its parent and no reply.
          const lonely = yield* team.send(team.member, team.generalId, "lonely");
          const empty = yield* team.thread(team.member, team.generalId, lonely.message.id);
          assert.deepStrictEqual(empty.replies, []);
          assert.isNull(empty.parent.thread);
          assert.isFalse(empty.hasMore);
          assert.strictEqual(empty.latestSequence, lonely.message.sequence);
        }),
      ),
    30_000,
  );

  it.live(
    "answers one error for a reply, a history line, another channel's message and a bad id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.member, team.generalId, "parent");
          const reply = yield* team.send(team.member, team.generalId, "reply", {
            parentMessageId: parent.message.id,
          });
          const news = yield* team.channel(team.member, "news", "public");
          const newsMessage = yield* team.send(team.member, news, "news");
          const pair = (yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ])).conversation.id;
          yield* team.send(team.member, pair, "hello");
          yield* addConversationPeople(
            yield* team.accessOf(team.member, pair),
            [team.owner],
            "none",
          );
          const [line] = (yield* team.feed(team.member, pair, 1)).messages;
          const cases = [
            [team.generalId, reply.message.id],
            [team.generalId, newsMessage.message.id],
            [team.generalId, crypto.randomUUID()],
            [team.generalId, "not-a-uuid"],
            [pair, line?.id ?? ""],
          ] as const;
          for (const [channelId, messageId] of cases) {
            const refused = yield* Effect.flip(team.thread(team.member, channelId, messageId));
            assert.instanceOf(refused, ParentMessageNotFound, messageId);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "follows the channel's read rule: a viewer reads but cannot reply, a guest only in their channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.member, "news", "public");
          const parent = yield* team.send(team.member, news, "parent");
          yield* team.send(team.member, news, "reply", { parentMessageId: parent.message.id });
          // Someone who only sees the public channel reads its thread.
          const viewer = yield* team.accessOf(team.otherMember, news);
          assert.isFalse(viewer.isInChannel);
          const read = yield* listThreadReplies(viewer, {
            parentMessageId: parent.message.id,
            before: undefined,
            limit: 10,
          });
          assert.strictEqual(read.replies.length, 1);
          const refused = yield* Effect.flip(
            sendMessage(viewer, {
              clientMessageId: crypto.randomUUID(),
              text: "reply",
              reply: { parentMessageId: parent.message.id, alsoInChannel: false },
            }),
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          // A guest gets no access to a channel they are not in, so no thread.
          const guestMember = yield* team.memberOf(team.guest);
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(guestMember, news)),
            NoChannelAccess,
          );
          // Added to a private channel, the guest reads and replies there.
          const secret = yield* team.channel(team.owner, "secret", "private");
          const secretParent = yield* team.send(team.owner, secret, "secret parent");
          yield* addChannelMember(yield* team.accessOf(team.owner, secret), team.guest);
          const guestReply = yield* team.send(team.guest, secret, "guest reply", {
            parentMessageId: secretParent.message.id,
          });
          const guestRead = yield* team.thread(team.guest, secret, secretParent.message.id);
          assert.deepStrictEqual(
            guestRead.replies.map((message) => message.id),
            [guestReply.message.id],
          );
          // Someone not in the private channel gets no access to read with.
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(yield* team.memberOf(team.member), secret)),
            NoChannelAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("the excerpt", () => {
  it.live(
    "is the first 80 characters, never half of one, and says whether it was cut",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const texts = [
            ["short", "short", false],
            ["x".repeat(100), "x".repeat(80), true],
            ["x".repeat(80), "x".repeat(80), false],
            ["x".repeat(81), "x".repeat(80), true],
            [`${"a".repeat(79)}😀bcd`, `${"a".repeat(79)}😀`, true],
            ["😀".repeat(80), "😀".repeat(80), false],
            ["😀".repeat(100), "😀".repeat(80), true],
          ] as const;
          for (const [text, excerpt, cut] of texts) {
            const parent = yield* team.send(team.member, team.generalId, text);
            const reply = yield* team.send(team.member, team.generalId, "reply", {
              parentMessageId: parent.message.id,
            });
            assert.strictEqual(reply.message.reply?.parentExcerpt, excerpt);
            assert.strictEqual(reply.message.reply?.parentExcerptCut, cut, text);
            // The shared cut agrees with Postgres'.
            assert.deepStrictEqual(excerptOf(text), { excerpt, cut });
          }
        }),
      ),
    timeout,
  );
});

describe("threads in conversations", () => {
  it.live(
    "work in a group, a one-to-one and the notes, and stop in a one-to-one whose other person left",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const memberOf = yield* team.memberOf(team.member);
          const group = (yield* startConversation(memberOf, [team.owner, team.otherMember]))
            .conversation.id;
          const pair = (yield* startConversation(memberOf, [team.otherMember])).conversation.id;
          const notes = (yield* findConversation(memberOf, []))?.id ?? "";
          for (const channelId of [group, pair, notes]) {
            const parent = yield* team.send(team.member, channelId, "parent");
            const reply = yield* team.send(team.member, channelId, "reply", {
              parentMessageId: parent.message.id,
              alsoInChannel: channelId === notes,
            });
            assert.strictEqual(reply.message.sequence, 2);
            const page = yield* team.thread(team.member, channelId, parent.message.id);
            assert.deepStrictEqual(
              page.replies.map((message) => message.id),
              [reply.message.id],
            );
          }
          const parentInPair = (yield* team.feed(team.member, pair)).messages[0]?.id ?? "";
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.otherMember);
          const refused = yield* Effect.flip(
            team.send(team.member, pair, "late reply", { parentMessageId: parentInPair }),
          );
          assert.instanceOf(refused, ConversationPersonGone);
        }),
      ),
    timeout,
  );

  it.live(
    "a reply brings a hidden conversation back, moves it up and its latest sequence on",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerOf = yield* team.memberOf(team.owner);
          const pair = (yield* startConversation(yield* team.memberOf(team.member), [team.owner]))
            .conversation.id;
          const parent = yield* team.send(team.member, pair, "parent");
          const group = (yield* startConversation(ownerOf, [team.member, team.otherMember]))
            .conversation.id;
          yield* team.send(team.owner, group, "newer");
          yield* hideConversation(yield* team.accessOf(team.owner, pair));
          const listed = () =>
            Effect.map(listConversationsOf(ownerOf), (list) => list.map((item) => item.id));
          assert.notInclude(yield* listed(), pair);
          // A plain reply is an entry like any other: it can never be the first one, since
          // its parent is there before it.
          const reply = yield* team.send(team.member, pair, "reply", {
            parentMessageId: parent.message.id,
          });
          assert.isAbove(reply.message.sequence, 1);
          const afterReply = yield* listed();
          assert.include(afterReply, pair);
          // Newest entry first, after the notes.
          assert.isBelow(afterReply.indexOf(pair), afterReply.indexOf(group));
          const sequences = yield* listChannelSequences(ownerOf);
          // The owner has not read it: the parent counts, the plain reply does not.
          assert.deepInclude(sequences, {
            channelId: pair,
            latestSequence: 2,
            lastReadSequence: 0,
            unreadCount: 1,
            mentionCount: 0,
            notifySetting: "usual" as const,
            latestChange: 0,
          });
        }),
      ),
    timeout,
  );
});

describe("copying a history with threads", () => {
  it.live(
    "copies replies onto the copied parents, with their flags and summaries, once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = (yield* startConversation(yield* team.memberOf(team.member), [
            team.otherMember,
          ])).conversation.id;
          const parent = yield* team.send(team.member, pair, "parent");
          yield* team.send(team.otherMember, pair, "reply 1", {
            parentMessageId: parent.message.id,
          });
          const other = yield* team.send(team.member, pair, "other");
          yield* team.send(team.member, pair, "reply 2", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          yield* team.send(team.otherMember, pair, "reply 3", {
            parentMessageId: other.message.id,
          });
          const access = yield* team.accessOf(team.member, pair);
          const added = yield* addConversationPeople(access, [team.owner], "shared");
          const copy = added.conversation.id;
          const original = (yield* team.feed(team.member, pair)).messages.slice(0, 5);
          const copied = (yield* team.feed(team.member, copy)).messages.slice(0, 5);
          // The same entries with new ids, each reply on the copied parent of the same sequence.
          const bySequence = new Map(copied.map((message) => [message.sequence, message.id]));
          const shape = (
            messagesOf: typeof original,
            idOf: (sequence: number) => string | undefined,
          ) =>
            messagesOf.map((message) => ({
              sequence: message.sequence,
              text: message.text,
              thread: message.thread,
              reply:
                message.reply === null
                  ? null
                  : { ...message.reply, parentMessageId: idOf(message.reply.parentSequence) },
            }));
          assert.deepStrictEqual(
            shape(copied, (sequence) => bySequence.get(sequence)),
            shape(original, (sequence) => bySequence.get(sequence)),
          );
          assert.isTrue(copied.every((message, index) => message.id !== original[index]?.id));
          // No copied reply's parent is a row of the original conversation.
          const drizzle = drizzleOf(yield* Database);
          const pointingBack = yield* drizzle
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.channelId, copy),
                inArray(
                  messages.parentMessageId,
                  original.map((message) => message.id),
                ),
              ),
            );
          assert.deepStrictEqual(pointingBack, []);
          // A retry copies nothing.
          const before = yield* storedCount(copy);
          const again = yield* addConversationPeople(access, [team.owner], "shared");
          assert.isFalse(again.created);
          assert.strictEqual(yield* storedCount(copy), before);
          // A reply in the copy counts on the copy's parent only.
          const copiedParent = bySequence.get(1) ?? "";
          yield* team.send(team.owner, copy, "reply in the copy", {
            parentMessageId: copiedParent,
          });
          assert.strictEqual((yield* storedRow(copiedParent))?.replyCount, 3);
          assert.strictEqual((yield* storedRow(parent.message.id))?.replyCount, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "counts replies toward the limit: exactly the limit copies, one more is refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const fourth = yield* team.add("Fourth", "member");
          const memberOf = yield* team.memberOf(team.member);
          const atLimit = (yield* startConversation(memberOf, [team.otherMember])).conversation.id;
          const overLimit = (yield* startConversation(memberOf, [team.owner])).conversation.id;
          for (const [channelId, count] of [
            [atLimit, conversationHistoryCopyLimit],
            [overLimit, conversationHistoryCopyLimit + 1],
          ] as const) {
            const parent = yield* team.send(team.member, channelId, "parent");
            yield* insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId,
              authorUserId: team.member,
              count: count - 1,
              parentMessageId: parent.message.id,
            });
          }
          const refused = yield* Effect.flip(
            addConversationPeople(yield* team.accessOf(team.member, overLimit), [fourth], "shared"),
          );
          assert.instanceOf(refused, ConversationHistoryTooLong);
          assert.isNull(yield* findConversation(memberOf, [team.owner, fourth]));
          const copied = yield* addConversationPeople(
            yield* team.accessOf(team.member, atLimit),
            [fourth],
            "shared",
          );
          assert.strictEqual(
            yield* storedCount(copied.conversation.id),
            conversationHistoryCopyLimit + 1,
          );
          const [copiedParent] = (yield* team.feed(team.member, copied.conversation.id, 0, 1))
            .messages;
          assert.strictEqual(copiedParent?.thread?.replyCount, conversationHistoryCopyLimit - 1);
          // The copies' ids are UUIDs as the wire checks them, replies and parents alike.
          const copiedPage = yield* team.feed(team.member, copied.conversation.id, 0, 3);
          for (const message of copiedPage.messages) {
            assert.isTrue(Schema.is(MessageId)(message.id), message.id);
            assert.isTrue(Schema.is(MessageId)(message.reply?.parentMessageId ?? message.id));
          }
        }),
      ),
    60_000,
  );
});
