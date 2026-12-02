import { assert, describe, it } from "@effect/vitest";
import { drizzle as drizzleOnClient } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { Effect } from "effect";
import { localDatabaseUrl } from "../src/index.ts";
import { planTestTimeout } from "./testDatabase.ts";

/**
 * The migrations that add `messages.position`, against a database that
 * already holds messages: a scratch database migrated up to the one
 * before them, seeded with raw rows (an empty channel, a conversation
 * whose clock went back, a linked channel with a band, held rows and a
 * thread, a channel whose band rows lost their copy), then migrated to the
 * end. The fill must give every row the position the rules give
 * (`messagePositions.ts`), each copy its top position, and run twice to
 * no change.
 */

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

/** The migrations of positions: added, filled, then required. */
const isPositionsMigration = (name: string) => name.includes("_message_positions");

const band = 2n ** 44n;

/** A scratch database, its name of the plan databases' form (their stale clean-up drops it). */
const scratchName = () => `zeke_plan_${Date.now()}_${crypto.randomUUID().replaceAll("-", "")}`;

const urlOf = (name: string) => {
  const url = new URL(localDatabaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

const withClient = async <A>(url: string, run: (client: Client) => Promise<A>) => {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
};

/** Today's rule one row after another: `pos_i = greatest(2 * created_µs + 1, pos_{i-1} + 2)`. */
const stepRule = (micros: ReadonlyArray<bigint>) => {
  let previous = -1n;
  return micros.map((value) => {
    const c = 2n * value + 1n;
    previous = c > previous + 2n ? c : previous + 2n;
    return previous;
  });
};

/** A time in microseconds as a Slack `ts`. */
const tsOf = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, "0")}`;

/** A time in microseconds as a Postgres timestamp literal. */
const timeOf = (micros: bigint) =>
  `to_timestamp(${micros / 1_000_000n}) + interval '${micros % 1_000_000n} microseconds'`;

/** Every message of the database, with its exact time, by channel and sequence. */
const read = (client: Client) =>
  client.query<{
    id: string;
    channel_id: string;
    sequence: string;
    position: string;
    created_us: string;
  }>(
    `select id, channel_id, sequence::text, position::text,
      (extract(epoch from created_at) * 1000000)::bigint::text as created_us
    from messages order by channel_id, sequence`,
  );

describe("the migration of messages' positions", () => {
  it.live(
    "fills every existing row by the rules: Zeke's rows in sequence order, band rows by their Slack time below their link, held rows in order, orphans with Zeke's rows; twice to no change",
    () =>
      Effect.promise(async () => {
        const name = scratchName();
        const url = urlOf(name);
        const before = mkdtempSync(join(tmpdir(), "zeke-positions-"));
        await withClient(localDatabaseUrl, (admin) => admin.query(`create database "${name}"`));
        try {
          for (const entry of readdirSync(migrationsFolder)) {
            if (!isPositionsMigration(entry)) {
              cpSync(join(migrationsFolder, entry), join(before, entry), { recursive: true });
            }
          }
          await withClient(url, (client) =>
            migrate(drizzleOnClient({ client }), { migrationsFolder: before }),
          );

          const now = BigInt(Date.now()) * 1000n;
          const minute = 60_000_000n;
          const workspace = crypto.randomUUID();
          const empty = crypto.randomUUID();
          const pair = crypto.randomUUID();
          const linked = crypto.randomUUID();
          const orphaned = crypto.randomUUID();
          const ids = {
            pairOne: crypto.randomUUID(),
            pairTwo: crypto.randomUUID(),
            pairThree: crypto.randomUUID(),
            before: crypto.randomUUID(),
            first: crypto.randomUUID(),
            heldParent: crypto.randomUUID(),
            heldReply: crypto.randomUUID(),
            top: crypto.randomUUID(),
            live: crypto.randomUUID(),
            orphanZeke: crypto.randomUUID(),
            orphanBand: crypto.randomUUID(),
            orphanLater: crypto.randomUUID(),
          };
          // The linked channel: one Zeke message before the link, the band's top
          // row at the link (30 minutes ago), a boundary read 10 minutes ago, so
          // two Slack messages after the link are held at its place.
          const top = 2n + band;
          const boundary = now - 10n * minute;
          const sequenceOfTs = (ts: bigint) => top - 1n - (boundary - ts);
          const firstTs = now - 30n * 24n * 60n * minute + 100n;
          const heldParentTs = now - 20n * minute;
          const heldReplyTs = now - 15n * minute;
          const message = (
            id: string,
            channel: string,
            sequence: bigint,
            micros: bigint,
            extra: { slackHistory?: boolean; parent?: string; deleted?: boolean } = {},
          ) =>
            `('${id}', '${workspace}', '${channel}', ${sequence}, gen_random_uuid(), '', ${timeOf(micros)},
              ${extra.slackHistory === true}, ${extra.parent === undefined ? "null" : `'${extra.parent}'`},
              ${extra.deleted === true ? "now()" : "null"})`;
          await withClient(url, async (client) => {
            // Raw rows: their foreign keys (workspace, users, link) are not the point.
            await client.query("set session_replication_role = replica");
            await client.query(
              `insert into channels (id, workspace_id, kind, name, visibility, people_key) values
                ('${empty}', '${workspace}', 'channel', 'empty', 'public', null),
                ('${pair}', '${workspace}', 'conversation', null, 'private', 'a,b'),
                ('${linked}', '${workspace}', 'channel', 'linked', 'public', null),
                ('${orphaned}', '${workspace}', 'channel', 'orphaned', 'public', null)`,
            );
            await client.query(
              `insert into messages (id, workspace_id, channel_id, sequence, client_message_id, text,
                  created_at, slack_history, parent_message_id, deleted_at) values
                ${[
                  // The conversation: the clock went back between its second and third.
                  message(ids.pairOne, pair, 1n, now - 50n * minute),
                  message(ids.pairTwo, pair, 2n, now - 40n * minute),
                  message(ids.pairThree, pair, 3n, now - 45n * minute),
                  message(ids.before, linked, 1n, now - 60n * minute),
                  message(ids.first, linked, sequenceOfTs(firstTs), (firstTs / 1000n) * 1000n, {
                    slackHistory: true,
                  }),
                  message(ids.heldParent, linked, sequenceOfTs(heldParentTs), heldParentTs, {
                    slackHistory: true,
                  }),
                  message(ids.heldReply, linked, sequenceOfTs(heldReplyTs), heldReplyTs, {
                    slackHistory: true,
                    parent: ids.heldParent,
                  }),
                  message(ids.top, linked, top, now - 30n * minute, { deleted: true }),
                  message(ids.live, linked, top + 1n, now - 5n * minute),
                  // Band rows whose copy went with its link row.
                  message(ids.orphanZeke, orphaned, 1n, now - 50n * minute),
                  message(ids.orphanBand, orphaned, 2n, now - 90n * minute, { slackHistory: true }),
                  message(ids.orphanLater, orphaned, 3n, now - 40n * minute),
                ].join(",\n")}`,
            );
            await client.query(
              `update messages set reply_count = 1, last_reply_at = ${timeOf(heldReplyTs)},
                last_reply_sequence = ${sequenceOfTs(heldReplyTs)}
              where id = '${ids.heldParent}'`,
            );
            await client.query(
              `insert into slack_history_copies (workspace_id, link_id, channel_id, top, boundary_ts,
                  oldest_ts, replies_until, state)
                values ('${workspace}', gen_random_uuid(), '${linked}', ${top}, '${tsOf(boundary)}',
                  '${tsOf(firstTs - 1_000_000n)}', '${tsOf(now)}', 'done')`,
            );
          });

          await withClient(url, (client) =>
            migrate(drizzleOnClient({ client }), { migrationsFolder }),
          );

          const result = await withClient(url, async (client) => {
            const rows = (await read(client)).rows;
            const copy = (
              await client.query<{ top_position: string }>(
                "select top_position::text from slack_history_copies",
              )
            ).rows[0];
            // Run twice: the fill changes nothing more.
            const fill = readFileSync(
              join(
                migrationsFolder,
                readdirSync(migrationsFolder).find((entry) =>
                  entry.endsWith("_message_positions_fill"),
                ) ?? "",
                "migration.sql",
              ),
              "utf8",
            );
            // In one transaction, as a migration runs (its lock needs one).
            await client.query("begin");
            for (const statement of fill.split("--> statement-breakpoint")) {
              await client.query(statement);
            }
            await client.query("commit");
            const again = (await read(client)).rows;
            return { rows, copy, again };
          });

          const position = (id: string) =>
            BigInt(result.rows.find((row) => row.id === id)?.position ?? "0");
          const ofChannel = (channel: string) =>
            result.rows.filter((row) => row.channel_id === channel);
          assert.deepStrictEqual(result.again, result.rows);
          assert.lengthOf(ofChannel(empty), 0);
          // The conversation and the orphaned channel: today's rule in sequence order.
          for (const channel of [pair, orphaned]) {
            const rows = ofChannel(channel);
            assert.deepStrictEqual(
              rows.map((row) => BigInt(row.position)),
              stepRule(rows.map((row) => BigInt(row.created_us))),
            );
          }
          // The linked channel: Zeke's rows by the rule, band rows by their exact
          // Slack time below the top row, the held parent and reply in order.
          const zeke = [ids.before, ids.top, ids.live];
          assert.deepStrictEqual(
            zeke.map(position),
            stepRule(
              zeke.map((id) => BigInt(result.rows.find((row) => row.id === id)?.created_us ?? "0")),
            ),
          );
          const topPosition = position(ids.top);
          assert.strictEqual(BigInt(result.copy?.top_position ?? "0"), topPosition);
          assert.strictEqual(position(ids.first), 2n * firstTs);
          assert.deepStrictEqual(
            [position(ids.heldParent), position(ids.heldReply)],
            [topPosition - 3n, topPosition - 1n],
          );
          assert.isBelow(Number(position(ids.first)), Number(position(ids.before)));
        } finally {
          rmSync(before, { recursive: true, force: true });
          await withClient(localDatabaseUrl, (admin) =>
            admin.query(`drop database if exists "${name}" with (force)`),
          );
        }
      }),
    planTestTimeout,
  );
});
