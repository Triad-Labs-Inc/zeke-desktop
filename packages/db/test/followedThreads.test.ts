import { assert, describe, it } from "@effect/vitest";
import { personToken } from "@zeke/shared/mentionTokens";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { followedThreadsStatement } from "../src/followedThreads.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  type FollowedThreadsCursor,
  findChannelAccess,
  findWorkspaceMember,
  leaveChannel,
  listChannelsOf,
  listFollowedThreads,
  markThreadRead,
  removeChannelMember,
  sendMessage,
  setThreadFollow,
  startConversation,
} from "../src/index.ts";
import { messages, threadReads, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The workspace's list of the threads a person follows, against the real
 * local Postgres: who follows what, what each person may see, the order
 * and its pages, the unread filter and flag, and the plan.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member", accessEndsAt?: Date) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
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
  /** A parent by `author` with one reply by `replier`: answers the parent's id. */
  const thread = (author: string, replier: string, channelId: string, text = "parent") =>
    Effect.gen(function* () {
      const parent = yield* send(author, channelId, text);
      yield* send(replier, channelId, "reply", parent.message.id);
      return parent.message.id;
    });
  const list = (
    userId: string,
    input: {
      readonly unreadsOnly?: boolean;
      readonly limit?: number;
      readonly before?: FollowedThreadsCursor;
    } = {},
  ) =>
    Effect.flatMap(memberOf(userId), (member) =>
      listFollowedThreads(member, {
        unreadsOnly: input.unreadsOnly ?? false,
        limit: input.limit ?? 100,
        before: input.before,
      }),
    );
  const idsFor = (userId: string, input: { readonly unreadsOnly?: boolean } = {}) =>
    Effect.map(list(userId, input), (page) =>
      page.threads.map((followed) => followed.parentMessageId),
    );
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    thread,
    list,
    idsFor,
  };
});

describe("listFollowedThreads", () => {
  it.live(
    "lists every thread the person follows, newest last reply first, with what the list shows",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Ada wrote this parent: she follows it with no row.
          const own = yield* team.thread(team.ada, team.linus, team.generalId, "mine");
          // She replied in this one.
          const replied = yield* team.thread(team.owner, team.ada, team.generalId);
          // She was named in this one, in a private channel she is in.
          const secret = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "secret",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, secret.id), team.ada);
          const namedParent = yield* team.send(team.owner, secret.id, "in secret");
          yield* team.send(
            team.owner,
            secret.id,
            `${personToken(team.ada)} look`,
            namedParent.message.id,
          );
          // A thread in her conversation with Linus.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const inPair = yield* team.thread(team.linus, team.ada, pair.conversation.id, "dm");
          // Threads she does not follow.
          yield* team.thread(team.owner, team.linus, team.generalId);
          yield* team.send(team.ada, team.generalId, "no reply yet");

          const page = yield* team.list(team.ada);
          assert.deepStrictEqual(
            page.threads.map((followed) => followed.parentMessageId),
            [inPair, namedParent.message.id, replied, own],
          );
          assert.isFalse(page.hasMore);
          assert.isNull(page.nextBefore);
          // The named thread and her own one have news; her replies do not.
          assert.isTrue(page.hasUnread);
          assert.deepStrictEqual(
            page.threads.map((followed) => followed.hasNew),
            [false, true, false, true],
          );

          const [dm, named, , mine] = page.threads;
          assert.deepStrictEqual(
            [dm?.channelKind, dm?.channelName, dm?.channelVisibility, dm?.channelId],
            ["conversation", null, "private", pair.conversation.id],
          );
          assert.deepStrictEqual(
            dm?.people.map((person) => [person.name, person.isInWorkspace]),
            [
              ["Ada", true],
              ["Linus", true],
            ],
          );
          assert.deepStrictEqual(
            [named?.channelKind, named?.channelName, named?.channelVisibility, named?.people],
            ["channel", "secret", "private", []],
          );
          assert.deepStrictEqual(
            [named?.lastSeenSequence, named?.lastReplySequence, named?.following],
            [0, 2, true],
          );
          assert.deepStrictEqual(named?.parentAuthor, {
            userId: team.owner,
            name: "Owner",
            image: null,
          });
          assert.strictEqual(named?.parentExcerpt, "in secret");
          assert.isFalse(named?.parentExcerptCut);
          assert.strictEqual(named?.replyCount, 1);
          assert.deepStrictEqual(named?.recentRepliers, [{ userId: team.owner, name: "Owner" }]);
          assert.deepStrictEqual(
            [
              named?.latestReply?.sequence,
              named?.latestReply?.author?.name,
              named?.latestReply?.excerpt,
              named?.latestReply?.slackAuthor,
              named?.latestReply?.fileCount,
            ],
            [2, "Owner", `${personToken(team.ada)} look`, null, 0],
          );
          assert.instanceOf(named?.lastReplyAt, Date);
          assert.instanceOf(named?.parentCreatedAt, Date);
          // Her own thread: followed with no row, nothing seen.
          assert.deepStrictEqual(
            [mine?.lastSeenSequence, mine?.parentAuthor?.userId],
            [0, team.ada],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "leaves out what the person unfollowed, deleted parents, and a deleted newest reply",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const own = yield* team.thread(team.ada, team.linus, team.generalId);
          const replied = yield* team.thread(team.owner, team.ada, team.generalId);
          const doomed = yield* team.thread(team.ada, team.linus, team.generalId, "doomed");
          const kept = yield* team.thread(team.ada, team.linus, team.generalId, "kept");
          const general = yield* team.accessOf(team.ada, team.generalId);
          yield* setThreadFollow(general, { parentMessageId: own, following: false });
          yield* setThreadFollow(general, { parentMessageId: replied, following: false });
          // A deleted parent whose thread lives on is a tombstone: not listed.
          yield* deleteMessage(general, { messageId: doomed });
          // The newest reply deleted: the one before it is the preview.
          const last = yield* team.send(team.ada, team.generalId, "latest", kept);
          yield* deleteMessage(general, { messageId: last.message.id });
          const page = yield* team.list(team.ada);
          assert.deepStrictEqual(
            page.threads.map((followed) => followed.parentMessageId),
            [kept],
          );
          assert.strictEqual(page.threads[0]?.latestReply?.author?.userId, team.linus);

          // Following again lists it again.
          yield* setThreadFollow(general, { parentMessageId: replied, following: true });
          assert.deepStrictEqual(yield* team.idsFor(team.ada), [kept, replied]);
        }),
      ),
    timeout,
  );

  it.live(
    "shows only threads the person may read now: never another's channel, conversation or workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const guest = yield* team.add("Guest", "guest");
          const owner = yield* team.memberOf(team.owner);
          const secret = yield* createChannel(owner, { name: "secret", visibility: "private" });
          const news = yield* createChannel(owner, { name: "news", visibility: "public" });
          for (const channelId of [secret.id, news.id]) {
            for (const userId of [team.ada, guest]) {
              yield* addChannelMember(yield* team.accessOf(team.owner, channelId), userId);
            }
          }
          // Ada and the guest reply in both, so each has a row that follows.
          const inSecret = yield* team.send(team.owner, secret.id, "secret parent");
          const inNews = yield* team.send(team.owner, news.id, "news parent");
          for (const userId of [team.ada, guest]) {
            yield* team.send(userId, secret.id, "reply", inSecret.message.id);
            yield* team.send(userId, news.id, "reply", inNews.message.id);
          }
          const pair = yield* startConversation(owner, [team.linus]);
          const inPair = yield* team.thread(team.owner, team.linus, pair.conversation.id);
          // A thread of another workspace Ada is in too.
          const otherOwner = yield* insertUser("Other");
          const other = yield* createWorkspace({ name: "Other", userId: otherOwner });
          yield* addWorkspaceMemberForTests({
            workspaceId: other.id,
            userId: team.ada,
            role: "member",
          });
          const otherMember = yield* findWorkspaceMember({
            workspaceId: other.id,
            userId: team.ada,
          });
          const otherGeneral = (yield* listChannelsOf(otherMember))[0]?.id ?? "";
          const elsewhere = yield* sendMessage(
            yield* findChannelAccess(otherMember, otherGeneral),
            {
              clientMessageId: crypto.randomUUID(),
              text: "elsewhere",
              reply: null,
            },
          );
          yield* sendMessage(yield* findChannelAccess(otherMember, otherGeneral), {
            clientMessageId: crypto.randomUUID(),
            text: "reply",
            reply: { parentMessageId: elsewhere.message.id, alsoInChannel: false },
          });

          const both = new Set([inSecret.message.id, inNews.message.id]);
          assert.deepStrictEqual(new Set(yield* team.idsFor(team.ada)), both);
          assert.deepStrictEqual(new Set(yield* team.idsFor(guest)), both);
          // The other workspace's list has only its own thread.
          const otherPage = yield* listFollowedThreads(otherMember, {
            unreadsOnly: false,
            limit: 10,
          });
          assert.deepStrictEqual(
            otherPage.threads.map((followed) => followed.parentMessageId),
            [elsewhere.message.id],
          );
          // Nobody else sees the conversation's thread.
          assert.deepStrictEqual(yield* team.idsFor(team.linus), [inPair]);
          assert.deepStrictEqual(yield* team.idsFor(team.owner), [
            inPair,
            inNews.message.id,
            inSecret.message.id,
          ]);

          // Out of both channels: Ada still reads the public one, the guest neither.
          for (const userId of [team.ada, guest]) {
            yield* removeChannelMember(yield* team.accessOf(team.owner, secret.id), userId);
            yield* removeChannelMember(yield* team.accessOf(team.owner, news.id), userId);
          }
          assert.deepStrictEqual(yield* team.idsFor(team.ada), [inNews.message.id]);
          assert.deepStrictEqual(yield* team.idsFor(guest), []);
          // Leaving a public channel keeps its threads readable too.
          yield* addChannelMember(yield* team.accessOf(team.owner, news.id), team.linus);
          yield* team.send(team.linus, news.id, "me too", inNews.message.id);
          yield* leaveChannel(yield* team.accessOf(team.linus, news.id));
          assert.deepStrictEqual(yield* team.idsFor(team.linus), [inNews.message.id, inPair]);
        }),
      ),
    timeout,
  );

  it.live(
    "lists nothing for a guest whose access ended since their member was read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const guest = yield* team.add("Guest", "guest");
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, news.id), guest);
          yield* team.thread(guest, team.owner, news.id);
          const member = yield* team.memberOf(guest);
          assert.strictEqual(
            (yield* listFollowedThreads(member, { unreadsOnly: false, limit: 10 })).threads.length,
            1,
          );
          yield* drizzleOf(yield* Database).execute(
            sql`update workspace_members set access_ends_at = now() - interval '1 minute'
              where workspace_id = ${team.workspaceId}::uuid and user_id = ${guest}`,
          );
          const page = yield* listFollowedThreads(member, { unreadsOnly: false, limit: 10 });
          assert.deepStrictEqual([page.threads, page.hasUnread], [[], false]);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps only threads with news when asked, and says whether any has news whatever the page",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.thread(team.ada, team.linus, team.generalId, "first");
          const second = yield* team.thread(team.owner, team.ada, team.generalId, "second");
          const third = yield* team.thread(team.ada, team.linus, team.generalId, "third");
          assert.deepStrictEqual(yield* team.idsFor(team.ada, { unreadsOnly: true }), [
            third,
            first,
          ]);
          // A page past every unread thread still says there is news.
          const older = yield* team.list(team.ada, { limit: 1 });
          assert.deepStrictEqual(
            older.threads.map((followed) => followed.parentMessageId),
            [third],
          );
          const beyond = yield* team.list(team.ada, {
            limit: 1,
            unreadsOnly: true,
            before: { lastReplyAt: "2000-01-01T00:00:00.000000Z", parentMessageId: first },
          });
          assert.deepStrictEqual([beyond.threads, beyond.hasUnread], [[], true]);

          // Her own reply is never news; a mark clears the rest.
          yield* team.send(team.ada, team.generalId, "answer", third);
          const general = yield* team.accessOf(team.ada, team.generalId);
          yield* markThreadRead(general, { parentMessageId: first, sequence: 99 });
          assert.deepStrictEqual(yield* team.idsFor(team.ada, { unreadsOnly: true }), []);
          const page = yield* team.list(team.ada);
          assert.isFalse(page.hasUnread);
          assert.deepStrictEqual(
            page.threads.map((followed) => followed.parentMessageId),
            [third, second, first],
          );
          // A new reply by someone else is news again.
          yield* team.send(team.linus, team.generalId, "again", second);
          assert.deepStrictEqual(yield* team.idsFor(team.ada, { unreadsOnly: true }), [second]);
          assert.isTrue((yield* team.list(team.ada)).hasUnread);
        }),
      ),
    timeout,
  );

  it.live(
    "pages by the exact last reply time and the parent's id, ties included",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ids: Array<string> = [];
          for (let index = 0; index < 5; index += 1) {
            ids.push(yield* team.thread(team.ada, team.linus, team.generalId, `thread ${index}`));
          }
          // Two threads answered in the same microsecond, and one a few
          // microseconds after the millisecond of another: a `Date` cursor
          // would lose or repeat them.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set last_reply_at = '2026-01-01T00:00:00.123456Z'
              where id in (${ids[1]}::uuid, ${ids[2]}::uuid)`,
          );
          yield* drizzle.execute(
            sql`update messages set last_reply_at = '2026-01-01T00:00:00.123100Z'
              where id = ${ids[3]}::uuid`,
          );
          const all = yield* team.idsFor(team.ada);
          assert.strictEqual(all.length, 5);
          const walked: Array<string> = [];
          let before: FollowedThreadsCursor | undefined;
          for (let round = 0; round < 10; round += 1) {
            const page = yield* team.list(team.ada, {
              limit: 2,
              ...(before === undefined ? {} : { before }),
            });
            walked.push(...page.threads.map((followed) => followed.parentMessageId));
            assert.strictEqual(page.hasMore, page.nextBefore !== null);
            if (page.nextBefore === null) {
              break;
            }
            before = page.nextBefore;
          }
          assert.deepStrictEqual(walked, all);
          // The tie is broken by the parent's id, the larger first.
          const tied = [ids[1] ?? "", ids[2] ?? ""].toSorted().toReversed();
          assert.deepStrictEqual(
            all.filter((id) => tied.includes(id)),
            tied,
          );
          assert.match(before?.lastReplyAt ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
        }),
      ),
    timeout,
  );
});

describe("the plan of listFollowedThreads", () => {
  it.live(
    "reads the followed rows through thread_reads_following_idx and the author's threads backward through messages_author_threads_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Thousands of Ada's messages, a few hundred with a thread, and
          // hundreds of others' threads she follows.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 4_000,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.owner,
            count: 4_000,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set reply_count = 1,
                last_reply_at = created_at + make_interval(secs => sequence),
                last_reply_sequence = sequence
              where channel_id = ${team.generalId}::uuid and sequence % 10 = 0`,
          );
          yield* drizzle.execute(
            sql`insert into thread_reads
                (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
              select workspace_id, channel_id, id, ${team.ada}, 0 from messages
              where channel_id = ${team.generalId}::uuid and author_user_id = ${team.owner}
                and reply_count > 0 and sequence % 20 = 0`,
          );
          // Thousands more rows of hers that stopped following, in another
          // channel: the partial index holds only the rows that follow.
          const news = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: news.id,
            authorUserId: team.owner,
            count: 4_000,
          });
          yield* drizzle.execute(
            sql`update messages set reply_count = 1, last_reply_at = created_at,
                last_reply_sequence = sequence
              where channel_id = ${news.id}::uuid`,
          );
          yield* drizzle.execute(
            sql`insert into thread_reads
                (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence, following)
              select workspace_id, channel_id, id, ${team.ada}, 0, false from messages
              where channel_id = ${news.id}::uuid`,
          );
          const followedRows = yield* drizzle
            .select({ count: sql<number>`count(*)::int` })
            .from(threadReads)
            .where(sql`${threadReads.userId} = ${team.ada} and ${threadReads.following}`);
          assert.isAbove(followedRows[0]?.count ?? 0, 100);
          yield* analyzePlanDatabase;
          const member = yield* team.memberOf(team.ada);
          const statement = followedThreadsStatement(member, { unreadsOnly: false, limit: 30 });
          // As in `readPositions.test.ts`: index scans only, so the plan shows
          // which index serves each branch whatever the statistics say.
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              const analyzed = yield* tx.execute(sql`explain (analyze, format json) ${statement}`);
              return { plan: JSON.stringify(result.rows), analyzed: analyzed.rows };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.plan, `"Index Name":"thread_reads_following_idx"`);
          assert.include(plans.plan, `"Index Name":"messages_author_threads_idx"`);
          assert.include(plans.plan, `"Scan Direction":"Backward"`);
          // The author's branch stops at the page's end: it walks the page's
          // rows, not all of her threads.
          const authorScans = findPlanNodes(plans.analyzed, "messages_author_threads_idx");
          assert.isAbove(authorScans.length, 0);
          for (const scan of authorScans) {
            const walked =
              Number(scan.get("Actual Rows") ?? 0) * Number(scan.get("Actual Loops") ?? 1) +
              Number(scan.get("Rows Removed by Filter") ?? 0);
            assert.isBelow(walked, 100);
          }
          const page = yield* listFollowedThreads(member, { unreadsOnly: false, limit: 30 });
          assert.strictEqual(page.threads.length, 30);
          assert.isTrue(page.hasMore);
          assert.isTrue(page.hasUnread);
          const authored = yield* drizzle
            .select({ count: sql<number>`count(*)::int` })
            .from(messages)
            .where(sql`${messages.authorUserId} = ${team.ada} and ${messages.replyCount} > 0`);
          assert.isAbove(authored[0]?.count ?? 0, 300);
        }),
      ),
    planTestTimeout,
  );
});

/** The fields of every node of an `explain (format json)` plan that scans `indexName`. */
const findPlanNodes = (
  rows: ReadonlyArray<unknown>,
  indexName: string,
): ReadonlyArray<ReadonlyMap<string, unknown>> => {
  const found: Array<ReadonlyMap<string, unknown>> = [];
  const visit = (node: unknown) => {
    if (typeof node !== "object" || node === null) {
      return;
    }
    const fields = new Map<string, unknown>(Object.entries(node));
    if (fields.get("Index Name") === indexName) {
      found.push(fields);
    }
    for (const value of fields.values()) {
      visit(value);
    }
  };
  visit(rows);
  return found;
};
