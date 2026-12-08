import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  chooseSlackPoster,
  type SlackSync,
  slackPostStatement,
  slackReactionAs,
} from "../src/slack/slackOutbound.ts";
import { storedSlackEventStatement } from "../src/slack/slackInbox.ts";
import { analyzePlanDatabase, atPlanDatabase, planTestTimeout } from "./testDatabase.ts";

/**
 * Who a write to Slack goes as, decided in the write: the rules as
 * functions of what the write read (`chooseSlackPoster`,
 * `slackReactionAs`), and the plan of reading where a message stands in
 * Slack (`slackPostStatement`: who posted it, for an edit's or a delete's
 * token, and where the map holds it, for a moderator's delete). The
 * routes' tests (`slackBotPosts.test.ts` in the server) run every cell
 * against Postgres and the stand-in for Slack.
 */

const sync = (fields: Partial<SlackSync>): SlackSync => ({
  linkId: "00000000-0000-4000-8000-000000000001",
  slackChannelId: "C0000GEN01",
  slackTeamId: "T00000001",
  isDm: false,
  slackUserId: null,
  botOn: true,
  bot: { slackUserId: "U0000BOT01", ready: true, canPost: true },
  ...fields,
});

const outcome = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSyncExit(effect);

describe("who a new post goes as", () => {
  it("a connected person as themselves, anyone else through a bot that may post, else refused", () => {
    assert.deepStrictEqual(
      Effect.runSync(chooseSlackPoster("person", sync({ slackUserId: "U0000ADA01" }))),
      { poster: "person", slackUserId: "U0000ADA01" },
    );
    assert.deepStrictEqual(Effect.runSync(chooseSlackPoster("person", sync({}))), {
      poster: "bot",
      slackUserId: "U0000BOT01",
    });
    // An agent always goes through the bot, whatever account is read.
    assert.deepStrictEqual(
      Effect.runSync(chooseSlackPoster("agent", sync({ slackUserId: "U0000ADA01" }))),
      { poster: "bot", slackUserId: "U0000BOT01" },
    );
    for (const refused of [
      sync({ bot: { slackUserId: "U0000BOT01", ready: true, canPost: false } }),
      sync({ bot: { slackUserId: "U0000BOT01", ready: false, canPost: false } }),
      sync({ bot: null }),
      // With the bot off, never the bot.
      sync({ botOn: false, bot: null }),
    ]) {
      const exit = outcome(chooseSlackPoster("person", refused));
      assert.isTrue(Exit.isFailure(exit));
    }
  });

  it("a reaction without an account stays in Zeke where the bot may post, else is refused as before", () => {
    assert.deepStrictEqual(
      Effect.runSync(slackReactionAs(sync({ slackUserId: "U0000ADA01" }), true)),
      { poster: "person", slackUserId: "U0000ADA01" },
    );
    assert.isNull(Effect.runSync(slackReactionAs(sync({}), true)));
    // Taking one back never needs an account.
    assert.isNull(Effect.runSync(slackReactionAs(sync({ botOn: false, bot: null }), false)));
    assert.isTrue(
      Exit.isFailure(outcome(slackReactionAs(sync({ botOn: false, bot: null }), true))),
    );
    assert.isTrue(
      Exit.isFailure(
        outcome(
          slackReactionAs(
            sync({ bot: { slackUserId: "U0000BOT01", ready: true, canPost: false } }),
            true,
          ),
        ),
      ),
    );
  });
});

describe("where a message stands in Slack (who posted it, where, a post that may have gone)", () => {
  it.live(
    "is read through the map's index on the message, then slack_outbound_message_idx for each post read",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const statement = slackPostStatement(
            {
              workspaceId: crypto.randomUUID(),
              channelId: crypto.randomUUID(),
              userId: "someone",
            },
            crypto.randomUUID(),
          );
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"slack_messages_message_id_idx"`);
          assert.include(plan, `"Index Name":"slack_outbound_message_idx"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );
});

describe("an event already stored", () => {
  it.live(
    "by its dedupe key is found through slack_inbox_dedupe_idx, the key first",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const statement = storedSlackEventStatement({
            teamId: "T0TEST0001",
            eventId: "Ev0000000001",
            dedupeKey: "message::C0000GEN01:1800000000.000100:",
          });
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"slack_inbox_dedupe_idx"`);
          assert.include(plan, `"Index Cond":"(dedupe_key = `);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );
});
