import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  sendMessage,
} from "../src/index.ts";
import {
  latestPositionsStatement,
  pageQuery,
  readLatestPositionsByPosition,
} from "../src/messageRows.ts";
import { afterPageFilter, channelSequencesQuery, mainListPageFilter } from "../src/messages.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
} from "./testDatabase.ts";

/**
 * The reads by position (the desktop app's from 0.1.7) against the real
 * local Postgres: the plans of the main list's pages by position, an
 * after page, the largest position and channel-sequences by position.
 * What the routes answer is `apps/server/test/positionPages.test.ts`'s.
 */

/** A workspace with its owner and a member, and a public channel of theirs. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Reads", userId: owner });
  const member = yield* insertUser("Member");
  yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId: member, role: "member" });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  const channelId = (yield* createChannel(yield* memberOf(owner), {
    name: "reads",
    visibility: "public",
  })).id;
  const send = (text: string) =>
    Effect.flatMap(accessOf(owner, channelId), (access) =>
      sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null }),
    );
  return { workspaceId: workspace.id, owner, member, channelId, memberOf, accessOf, send };
});

describe("the reads by position", () => {
  it.live(
    "the main list's pages by position walk messages_main_list_position_idx, an after page and the largest position the unique index, channel-sequences one probe of it",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send("parent");
          // Many plain replies among the main list, so the main list's own
          // index wins clearly over the unique one for its pages.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.channelId,
            authorUserId: team.owner,
            count: 3_000,
            parentMessageId: parent.message.id,
          });
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.channelId,
            authorUserId: team.owner,
            count: 1_000,
          });
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const access = yield* team.accessOf(team.member, team.channelId);
          const member = yield* team.memberOf(team.member);
          const latest = yield* readLatestPositionsByPosition(drizzle, access);
          const plans = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const plan = (query: { getSQL: () => ReturnType<typeof sql> }) =>
                Effect.map(tx.execute(sql`explain (format json) ${query.getSQL()}`), (result) =>
                  JSON.stringify(result.rows),
                );
              const page = (
                filter: Parameters<typeof pageQuery>[2]["filter"],
                descending: boolean,
              ) =>
                plan(
                  pageQuery(tx, access, {
                    filter,
                    order: descending ? "descending" : "ascending",
                    limit: 50,
                    by: "position",
                  }),
                );
              return {
                newest: yield* page(
                  mainListPageFilter({
                    by: "position",
                    before: undefined,
                    latestPosition: latest.latestPosition,
                  }),
                  true,
                ),
                before: yield* page(
                  mainListPageFilter({
                    by: "position",
                    before: latest.latestPosition - 200,
                    latestPosition: latest.latestPosition,
                  }),
                  true,
                ),
                after: yield* page(
                  afterPageFilter({
                    by: "position",
                    after: latest.latestPosition - 200,
                    latestPosition: latest.latestPosition,
                  }),
                  false,
                ),
                latest: yield* plan({ getSQL: () => latestPositionsStatement(access) }),
                sequences: yield* plan(channelSequencesQuery(tx, member, { byPosition: true })),
              };
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          for (const main of [plans.newest, plans.before]) {
            assert.include(main, `"Index Name":"messages_main_list_position_idx"`);
            assert.notInclude(main, `"Index Name":"messages_channel_id_position_key"`);
          }
          assert.include(plans.after, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(plans.latest, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(plans.latest, `"Scan Direction":"Backward"`);
          assert.include(plans.sequences, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(plans.sequences, `"Index Name":"messages_unread_idx"`);
          // And what they read: the newest page by position, in order.
          const newest = yield* listMessagesBefore(access, {
            before: undefined,
            limit: 50,
            by: "position",
          });
          assert.lengthOf(newest.messages, 50);
          assert.isTrue(newest.hasMore);
          assert.strictEqual(newest.latestPosition, latest.latestPosition);
          assert.strictEqual(newest.messages.at(-1)?.position, latest.latestPosition);
          assert.isTrue(newest.messages.every((message) => message.reply === null));
        }),
      ),
    planTestTimeout,
  );
});
