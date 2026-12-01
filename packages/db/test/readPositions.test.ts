import { readdir, readFile } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  addConversationPeople,
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  joinChannel,
  listChannelSequences,
  listChannelsOf,
  markChannelRead,
  NoChannelAccess,
  sendMessage,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { channelSequencesQuery } from "../src/messages.ts";
import { channelMembers, users, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Read positions against the real local Postgres: where a new
 * `channel_members` row starts, the unread count `listChannelSequences`
 * works out, marking a channel read, the plan of the count, and the
 * backfill migration.
 */

/** A workspace owned by a new user, with two members and helpers. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const member = yield* add("Member");
  const otherMember = yield* add("OtherMember");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  const channel = (userId: string, name: string, visibility: "public" | "private" = "public") =>
    Effect.gen(function* () {
      const created = yield* createChannel(yield* memberOf(userId), { name, visibility });
      return created.id;
    });
  /** Sends `text` as `userId`, as a reply when `reply` is given. */
  const send = (
    userId: string,
    channelId: string,
    text: string,
    reply: { readonly parentMessageId: string; readonly alsoInChannel: boolean } | null = null,
  ) =>
    Effect.flatMap(accessOf(userId, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply }),
    );
  /** `userId`'s read state of `channelId`, as `listChannelSequences` answers it. */
  const readState = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      const found = list.find((entry) => entry.channelId === channelId);
      return found === undefined
        ? undefined
        : { lastReadSequence: found.lastReadSequence, unreadCount: found.unreadCount };
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    member,
    otherMember,
    generalId,
    add,
    memberOf,
    accessOf,
    channel,
    send,
    readState,
  };
});

const state = (lastReadSequence: number, unreadCount: number) => ({
  lastReadSequence,
  unreadCount,
});

describe("where a read position starts", () => {
  it.live(
    "at the channel's latest sequence for someone who joins or is added, at 0 for a creator",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.owner, "news");
          assert.deepStrictEqual(yield* team.readState(team.owner, news), state(0, 0));
          yield* team.send(team.owner, news, "one");
          yield* team.send(team.owner, news, "two");
          yield* joinChannel(yield* team.accessOf(team.member, news));
          assert.deepStrictEqual(yield* team.readState(team.member, news), state(2, 0));
          yield* addChannelMember(yield* team.accessOf(team.owner, news), team.otherMember);
          assert.deepStrictEqual(yield* team.readState(team.otherMember, news), state(2, 0));
          // Only what comes after counts.
          yield* team.send(team.owner, news, "three");
          assert.deepStrictEqual(yield* team.readState(team.member, news), state(2, 1));

          // Someone put in "general" when they join the workspace.
          yield* team.send(team.owner, team.generalId, "hello");
          const late = yield* team.add("Late");
          assert.deepStrictEqual(yield* team.readState(late, team.generalId), state(1, 0));
        }),
      ),
    timeout,
  );

  it.live(
    "at 0 in a new conversation, and at the last copied sequence when people are added with the history",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = (yield* startConversation(yield* team.memberOf(team.owner), [team.member]))
            .conversation.id;
          yield* team.send(team.owner, pair, "one");
          yield* team.send(team.member, pair, "two");
          assert.deepStrictEqual(yield* team.readState(team.member, pair), state(0, 1));

          const pairAccess = yield* team.accessOf(team.owner, pair);
          const shared = yield* addConversationPeople(pairAccess, [team.otherMember], "shared");
          const sharedId = shared.conversation.id;
          // Everyone has read the copy; the history line after it does not count.
          for (const userId of [team.owner, team.member, team.otherMember]) {
            assert.deepStrictEqual(yield* team.readState(userId, sharedId), state(2, 0), userId);
          }
          // The original's history line does not count either.
          assert.deepStrictEqual(yield* team.readState(team.member, pair), state(0, 1));

          const third = yield* team.add("Third");
          const fresh = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair),
            [third],
            "none",
          );
          // Without the history it starts at 0, and its history line does not count.
          assert.deepStrictEqual(yield* team.readState(third, fresh.conversation.id), state(0, 0));
        }),
      ),
    timeout,
  );
});

describe("the unread count", () => {
  it.live(
    "counts others' written messages in the main list, deleted authors included, up to the cap",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const general = team.generalId;
          // Their own messages never count.
          yield* team.send(team.member, general, "mine");
          assert.deepStrictEqual(yield* team.readState(team.member, general), state(0, 0));
          const parent = yield* team.send(team.owner, general, "parent");
          assert.deepStrictEqual(yield* team.readState(team.member, general), state(0, 1));
          // A plain reply does not count; one also sent to the channel does.
          yield* team.send(team.owner, general, "plain", {
            parentMessageId: parent.message.id,
            alsoInChannel: false,
          });
          assert.deepStrictEqual(yield* team.readState(team.member, general), state(0, 1));
          yield* team.send(team.owner, general, "also", {
            parentMessageId: parent.message.id,
            alsoInChannel: true,
          });
          assert.deepStrictEqual(yield* team.readState(team.member, general), state(0, 2));

          // A message whose author's account is gone counts as someone else's.
          const gone = yield* team.add("Gone");
          yield* team.send(gone, general, "from a deleted account");
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, gone));
          assert.deepStrictEqual(yield* team.readState(team.member, general), state(0, 3));

          // The count stops at the cap.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: general,
            authorUserId: team.owner,
            count: unreadCountCap + 20,
          });
          assert.deepStrictEqual(
            yield* team.readState(team.member, general),
            state(0, unreadCountCap),
          );

          // Another workspace's messages never count here.
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceMember = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          const gracesGeneral = (yield* listChannelsOf(graceMember))[0]?.id ?? "";
          yield* addWorkspaceMemberForTests({
            workspaceId: graces.id,
            userId: team.member,
            role: "member",
          });
          yield* insertMessagesForTests({
            workspaceId: graces.id,
            channelId: gracesGeneral,
            authorUserId: grace,
            count: 3,
          });
          const inGraces = yield* listChannelSequences(
            yield* findWorkspaceMember({ workspaceId: graces.id, userId: team.member }),
          );
          assert.deepInclude(inGraces, {
            channelId: gracesGeneral,
            latestSequence: 3,
            lastReadSequence: 0,
            unreadCount: 3,
            mentionCount: 0,
            notifySetting: "usual" as const,
            latestChange: 0,
          });
          assert.isUndefined(inGraces.find((entry) => entry.channelId === general));
        }),
      ),
    timeout,
  );

  it.live(
    "is read through messages_unread_idx, which holds no copied row, so a copied band is never walked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send(team.owner, team.generalId, "parent");
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.owner,
            count: 1_000,
            parentMessageId: parent.message.id,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.owner,
            count: 500,
          });
          // The member has read everything so far; above their position, a
          // copied band of Slack history, and one live message after it.
          const access = yield* team.accessOf(team.member, team.generalId);
          yield* markChannelRead(access, 2_000);
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.owner,
            count: 5_000,
            copiedFromSlack: true,
          });
          yield* team.send(team.owner, team.generalId, "after the band");
          const drizzle = drizzleOf(yield* Database);
          // As the channel count's plan test does: on a database other tests
          // churn at the same time, the partial index grows bloated and the
          // planner can take another; rebuild it and refresh the statistics.
          // Concurrently, as the channel count's does: a plain reindex blocks
          // every write to messages, and deadlocked another file's race test.
          yield* drizzle.execute(sql`reindex index concurrently messages_unread_idx`);
          yield* drizzle.execute(sql`analyze messages`);
          const member = yield* team.memberOf(team.member);
          // As in `threads.test.ts`: index scans only, so the plan shows which
          // index serves the count, whatever statistics the database has
          // (CI's differ from a developer's). Both plans run under them.
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${channelSequencesQuery(tx, member).getSQL()}`,
              );
              // The count reads only the rows it can count: none of the copied ones.
              const analyzed = yield* tx.execute(
                sql`explain (analyze, format json) ${channelSequencesQuery(tx, member).getSQL()}`,
              );
              return { plan: JSON.stringify(result.rows), analyzed };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plans.plan, `"Index Name":"messages_unread_idx"`);
          const analyzed = plans.analyzed;
          const unreadScan = findPlanNode(analyzed.rows, "messages_unread_idx");
          assert.isDefined(unreadScan);
          const walked =
            Number(unreadScan?.get("Actual Rows") ?? 0) +
            Number(unreadScan?.get("Rows Removed by Filter") ?? 0);
          assert.isBelow(walked, 200);
          const [general] = (yield* listChannelSequences(member)).filter(
            (entry) => entry.channelId === team.generalId,
          );
          assert.strictEqual(general?.unreadCount, 1);
        }),
      ),
    timeout,
  );
});

/** The fields of the first node of an `explain (format json)` plan that scans `indexName`. */
const findPlanNode = (
  rows: ReadonlyArray<unknown>,
  indexName: string,
): ReadonlyMap<string, unknown> | undefined => {
  const visit = (node: unknown): ReadonlyMap<string, unknown> | undefined => {
    if (typeof node !== "object" || node === null) {
      return undefined;
    }
    const fields = new Map<string, unknown>(Object.entries(node));
    if (fields.get("Index Name") === indexName) {
      return fields;
    }
    for (const value of fields.values()) {
      const found = visit(value);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return visit(rows);
};

describe("markChannelRead", () => {
  it.live(
    "moves forward only, never past the channel's end, and only for someone in the channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const text of ["one", "two", "three"]) {
            yield* team.send(team.owner, team.generalId, text);
          }
          const access = yield* team.accessOf(team.member, team.generalId);
          const marked = yield* markChannelRead(access, 2);
          assert.strictEqual(marked.lastReadSequence, 2);
          // A channel not linked to Slack needs no read mark there.
          assert.isFalse(marked.slackReadMark);
          assert.deepStrictEqual(yield* team.readState(team.member, team.generalId), state(2, 1));
          // An older mark changes nothing.
          assert.strictEqual((yield* markChannelRead(access, 1)).lastReadSequence, 2);
          // A mark past the end stops at the end, so a later message is unread.
          assert.strictEqual((yield* markChannelRead(access, 50)).lastReadSequence, 3);
          yield* team.send(team.owner, team.generalId, "four");
          assert.deepStrictEqual(yield* team.readState(team.member, team.generalId), state(3, 1));
          // Nobody else's position moves.
          assert.deepStrictEqual(
            yield* team.readState(team.otherMember, team.generalId),
            state(0, 4),
          );

          // Someone who only sees a public channel has no position to move.
          const news = yield* team.channel(team.owner, "news");
          const viewing = yield* team.accessOf(team.member, news);
          assert.isFalse(viewing.isInChannel);
          assert.instanceOf(
            yield* Effect.flip(markChannelRead(viewing, 0)),
            WorkspaceRoleNotAllowed,
          );

          // Someone removed from the workspace since their access was read.
          const leaver = yield* team.add("Leaver");
          const leaversAccess = yield* team.accessOf(leaver, team.generalId);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, leaver));
          assert.instanceOf(
            yield* Effect.flip(markChannelRead(leaversAccess, 1)),
            WorkspaceRoleNotAllowed,
          );

          // Another workspace's channel cannot even be named.
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceMember = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(graceMember, team.generalId)),
            NoChannelAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("the backfill migration of read positions", () => {
  const backfillStatements = Effect.promise(async () => {
    const folder = new URL("../migrations/", import.meta.url);
    const name = (await readdir(folder)).find((entry) =>
      entry.endsWith("_backfill_read_positions"),
    );
    if (name === undefined) {
      throw new Error("The backfill migration of read positions is missing.");
    }
    const text = await readFile(new URL(`${name}/migration.sql`, folder), "utf8");
    return text
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  });

  it.live(
    "starts every row at its channel's latest sequence, never moves one back, and can run twice",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const news = yield* team.channel(team.owner, "news");
          for (const text of ["one", "two", "three"]) {
            yield* team.send(team.owner, team.generalId, text);
          }
          const drizzle = drizzleOf(yield* Database);
          // As a row written before read positions existed.
          yield* drizzle
            .update(channelMembers)
            .set({ lastReadSequence: 0 })
            .where(eq(channelMembers.workspaceId, team.workspaceId));
          assert.deepStrictEqual(yield* team.readState(team.member, team.generalId), state(0, 3));

          // Kept to this test's workspace: as written, the statement moves
          // every row in the database, the other test files' too, which run
          // at the same time and count from read positions of their own.
          const ownRowsOnly = (statement: string) => {
            if (!statement.endsWith(";")) {
              throw new Error("The backfill's statement no longer ends as this test expects.");
            }
            return `${statement.slice(0, -1)} AND "member"."workspace_id" = '${team.workspaceId}';`;
          };
          for (let run = 0; run < 2; run += 1) {
            for (const statement of yield* backfillStatements) {
              yield* drizzle.execute(sql.raw(ownRowsOnly(statement)));
            }
          }

          for (const userId of [team.owner, team.member, team.otherMember]) {
            assert.deepStrictEqual(
              yield* team.readState(userId, team.generalId),
              state(3, 0),
              userId,
            );
          }
          // A channel with no message stays at 0.
          assert.deepStrictEqual(yield* team.readState(team.owner, news), state(0, 0));
          // New messages after it are unread as usual.
          yield* team.send(team.owner, team.generalId, "four");
          assert.deepStrictEqual(yield* team.readState(team.member, team.generalId), state(3, 1));
        }),
      ),
    timeout,
  );
});
