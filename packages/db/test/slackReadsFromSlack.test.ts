import { assert, describe, it } from "@effect/vitest";
import { type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  markReadFromSlackStatement,
  slackReadCandidatesStatement,
} from "../src/slack/slackReadsFromSlack.ts";
import { analyzePlanDatabase, atPlanDatabase, planTestTimeout } from "./testDatabase.ts";

/**
 * The plans of reads from Slack (`slackReadsFromSlack.ts`): which indexes
 * the two statements walk. The rules themselves run against Postgres and
 * the stand-in for Slack in the server's `slackReadsFromSlack.test.ts`.
 */

/** The plan of `statement`, as JSON text, with sequential scans off. */
const planOf = (statement: SQL) =>
  Effect.gen(function* () {
    yield* analyzePlanDatabase;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(sql`set local enable_seqscan = off`);
        const result = yield* tx.execute(sql`explain (format json) ${statement}`);
        return JSON.stringify(result.rows);
      }).pipe(Effect.mapError(toDatabaseError)),
    );
  });

describe("reads from Slack: plans", () => {
  it.live(
    "the channels to ask about test unread through messages_unread_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const plan = yield* planOf(
            slackReadCandidatesStatement({ workspaceId: crypto.randomUUID(), userId: "someone" }),
          );
          assert.include(plan, `"Index Name":"messages_unread_idx"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "a move walks messages_unread_idx, the map by its message and the post jobs by theirs",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const plan = yield* planOf(
            markReadFromSlackStatement(
              {
                workspaceId: crypto.randomUUID(),
                channelId: crypto.randomUUID(),
                userId: "someone",
              },
              { slackChannelId: "C0000GEN01", lastReadTs: "1800000000.000100" },
            ),
          );
          assert.include(plan, `"Index Name":"messages_unread_idx"`);
          // The walk starts at the position or floor inside the index, not
          // at the channel's first row.
          assert.match(
            plan,
            /"Index Name":"messages_unread_idx"[^}]*"Index Cond":"[^"]*\(sequence > /,
          );
          assert.include(plan, `"Index Name":"slack_messages_message_id_idx"`);
          assert.include(plan, `"Index Name":"slack_outbound_message_idx"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );
});
