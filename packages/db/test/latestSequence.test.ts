import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  listChannelSequences,
  markChannelRead,
  sendMessage,
  setReaction,
} from "../src/index.ts";
import { latestChangeOf, latestPositionOf, latestSequenceOf } from "../src/latestSequence.ts";
import { latestPositionsStatement, latestSequenceStatement } from "../src/messageRows.ts";
import { largestPositionStatement } from "../src/messagePositions.ts";
import { channelSequencesQuery } from "../src/messages.ts";
import { insertMessagesForTests, setMessagePositionForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atDisposablePlanDatabase,
  decodeExplained,
  insertUser,
  planNodes,
  planTestTimeout,
  rowsVisited,
  timeout,
} from "./testDatabase.ts";

/**
 * The latest sequence, change and position of a channel against the real
 * local Postgres: what they answer, and that each reads one row however
 * long the channel's history is.
 */

/** A workspace with its owner and one channel beside "general". */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Latest", userId: owner });
  const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: owner });
  const channel = yield* createChannel(member, { name: "busy", visibility: "public" });
  const access = yield* findChannelAccess(member, channel.id);
  const send = (text: string) =>
    sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null });
  return { workspaceId: workspace.id, owner, member, channelId: channel.id, access, send };
});

/** The three as one statement answers them, unconverted. */
const latestOf = (workspaceId: string, channelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database).execute(
      sql`select ${latestSequenceOf(workspaceId, channelId)}::int as sequence,
        ${latestChangeOf(workspaceId, channelId)}::int as change,
        ${latestPositionOf(workspaceId, channelId)} as position`,
      "objects",
    );
    return row;
  });

describe("the latest sequence, change and position", () => {
  it.live(
    "are 0 for an empty channel, and 0 for a change where no message has changed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          assert.deepStrictEqual(yield* latestOf(team.workspaceId, team.channelId), {
            sequence: 0,
            change: 0,
            position: "0",
          });
          const sent = (yield* team.send("one")).message;
          assert.deepStrictEqual(yield* latestOf(team.workspaceId, team.channelId), {
            sequence: 1,
            change: 0,
            position: String(sent.position),
          });
          yield* setReaction(team.access, { messageId: sent.id, emoji: "👍", on: true });
          assert.strictEqual((yield* latestOf(team.workspaceId, team.channelId))?.["change"], 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keep the largest position, as exact text, when a later row lands below it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = (yield* team.send("first")).message;
          const copied = (yield* team.send("copied from Slack")).message;
          // As a copied Slack message: a later sequence, an earlier place.
          yield* setMessagePositionForTests(copied.id, "2");
          assert.deepStrictEqual(yield* latestOf(team.workspaceId, team.channelId), {
            sequence: 2,
            change: 0,
            position: String(first.position),
          });
          // One past what JavaScript holds exactly comes back digit for digit.
          yield* setMessagePositionForTests(first.id, "9007199254740993");
          assert.strictEqual(
            (yield* latestOf(team.workspaceId, team.channelId))?.["position"],
            "9007199254740993",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "answer nothing of a channel asked for with another workspace's id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = (yield* team.send("private to this workspace")).message;
          yield* setReaction(team.access, { messageId: sent.id, emoji: "👍", on: true });
          const other = yield* makeTeam;
          assert.deepStrictEqual(yield* latestOf(other.workspaceId, team.channelId), {
            sequence: 0,
            change: 0,
            position: "0",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "read one row each under the planner's normal settings, however long the channel",
    () =>
      atDisposablePlanDatabase(
        Effect.gen(function* () {
          // More workspaces than an average channel has messages: Postgres, which
          // takes a workspace and a channel as independent, then expects one row
          // of any channel and sees no gain in stopping at the first. Every
          // planner setting is left alone: turning scans off hides that.
          yield* Effect.forEach(
            Array.from({ length: 120 }),
            () =>
              Effect.gen(function* () {
                const quiet = yield* makeTeam;
                yield* insertMessagesForTests({
                  workspaceId: quiet.workspaceId,
                  channelId: quiet.channelId,
                  authorUserId: quiet.owner,
                  count: 5,
                });
              }),
            { concurrency: 8, discard: true },
          );
          // For plain ids Postgres knows how common each is, so a small
          // workspace's own busy channel is the one it expects no row of.
          const small = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: small.workspaceId,
            channelId: small.channelId,
            authorUserId: small.owner,
            count: 60,
          });
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.channelId,
            authorUserId: team.owner,
            count: 6_000,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(sql`update messages set change = sequence`);
          // In the order of their random ids, so channels are mixed on disk as in
          // real use. Written channel by channel, whether the old plan showed
          // depended on how the channels' random ids happened to sort.
          // `cluster` outlives a truncate and changes other tests' plans, so this
          // test has a database of its own.
          yield* drizzle.execute(sql`cluster messages using messages_pkey`);
          yield* markChannelRead(team.access, 6_000);
          yield* analyzePlanDatabase;
          const visited = (query: { getSQL: () => ReturnType<typeof sql> }) =>
            Effect.map(
              drizzle.execute(sql`explain (analyze, format json) ${query.getSQL()}`),
              (result) =>
                planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan)
                  // A bitmap's index scan names no table, and its rows are the heap scan's.
                  .filter((node) => node["Relation Name"] === "messages")
                  .reduce((total, node) => total + rowsVisited(node), 0),
            );
          // The three latest rows of the busy channel; "general" is empty.
          const listed = yield* visited(
            channelSequencesQuery(drizzle, team.member, { byPosition: true }),
          );
          assert.isAtMost(listed, 3);
          for (const { access } of [small, team]) {
            const page = yield* visited({ getSQL: () => latestPositionsStatement(access) });
            assert.isAtMost(page, 3);
            // What a send reads under the channel's lock.
            const sequence = yield* visited({ getSQL: () => latestSequenceStatement(access) });
            assert.isAtMost(sequence, 1);
            const position = yield* visited({ getSQL: () => largestPositionStatement(access) });
            assert.isAtMost(position, 1);
          }
          const busy = (yield* listChannelSequences(team.member, { by: "position" })).find(
            (entry) => entry.channelId === team.channelId,
          );
          assert.strictEqual(busy?.latestSequence, 6_000);
          assert.strictEqual(busy?.latestChange, 6_000);
        }),
      ),
    planTestTimeout,
  );
});
