import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  findWorkspaceMember,
  listChannelsOf,
  sweepLinkPreviewPages,
} from "../src/index.ts";
import {
  sweepLinkPreviewPagesLockStatement,
  sweepLinkPreviewPagesSettings,
  sweepLinkPreviewPagesStatement,
} from "../src/linkPreviews.ts";
import { insertMessagesForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
} from "./testDatabase.ts";

/**
 * The sweep of `link_preview_pages` (`sweepLinkPreviewPages`): whether a
 * message still links a page is read through `messages_link_previews_idx`,
 * never by walking a workspace's messages, and whether a doc lists it
 * through `doc_link_previews_page_id_idx`.
 */

describe("the sweep of link preview pages", () => {
  it.live(
    "finds whether a message links a page through messages_link_previews_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Owner");
          const workspace = yield* createWorkspace({ name: "Team", userId: owner });
          const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: owner });
          const generalId = (yield* listChannelsOf(member))[0]?.id ?? "";
          yield* insertMessagesForTests({
            workspaceId: workspace.id,
            channelId: generalId,
            authorUserId: owner,
            count: 20_000,
          });
          const drizzle = drizzleOf(yield* Database);
          // Most messages link a page of their own; a few link none.
          yield* drizzle.execute(
            sql`update messages set link_previews = jsonb_build_array(jsonb_build_object(
                'source', 'page', 'url', 'https://p' || sequence || '.example.com/'))
              where channel_id = ${generalId}::uuid and sequence % 10 <> 0`,
          );
          // Fifty pages expired two days ago: those of messages 1 to 50,
          // whose multiples of ten no message links.
          yield* drizzle.execute(
            sql`insert into link_preview_pages (workspace_id, url, state, fetched_at, expires_at)
              select ${workspace.id}::uuid, 'https://p' || n || '.example.com/', 'none',
                now() - interval '3 days', now() - interval '2 days'
              from generate_series(1, 50) as n`,
          );
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              const locked = yield* tx.execute<{ readonly id: string }>(
                sweepLinkPreviewPagesLockStatement(),
                "objects",
              );
              // The sweep's own settings, as it runs.
              yield* tx.execute(sweepLinkPreviewPagesSettings);
              const result = yield* tx.execute(
                sql`explain (format json) ${sweepLinkPreviewPagesStatement(locked.map((row) => row.id))}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"messages_link_previews_idx"`);
          // Whether a doc lists the page, through its own index.
          assert.include(plan, `"Index Name":"doc_link_previews_page_id_idx"`);
          // The rows are what the plan reads: the five pages no message links go.
          const swept = yield* sweepLinkPreviewPages({ onlyWorkspaceIds: [workspace.id] });
          assert.deepStrictEqual(swept, { removed: 5, kept: 45 });
        }),
      ),
    planTestTimeout,
  );
});
