import { assert, describe, it } from "@effect/vitest";
import { byOrder, orderKeyBetween } from "@zeke/shared/docOrder";
import { sql } from "drizzle-orm";
import { Deferred, Effect } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  createDoc,
  createDocFolder,
  createDocInSpace,
  createSpace,
  Database,
  listDocs,
  listSpaceDocs,
  listSpaces,
  shareDoc,
} from "../src/index.ts";
import { docs } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atDisposablePlanDatabase, migrationsFolder, planTestTimeout } from "./testDatabase.ts";

/** The statements of the migration `name`, run again over rows with no key. */
const statementsOf = (name: string) => {
  const folder = readdirSync(migrationsFolder).find((each) => each.endsWith(`_${name}`));
  assert.isDefined(folder);
  return readFileSync(join(migrationsFolder, folder ?? "", "migration.sql"), "utf8").split(
    "--> statement-breakpoint",
  );
};

/** Each migration in a transaction of its own, as a deploy runs them. */
const migrate = (name: string) =>
  Effect.gen(function* () {
    yield* inTransaction(drizzleOf(yield* Database), (tx) =>
      Effect.forEach(statementsOf(name), (statement) => tx.execute(sql.raw(statement))).pipe(
        Effect.mapError(toDatabaseError),
      ),
    );
  });

const takeOutOfFolders = (condition: ReturnType<typeof sql>) =>
  sql`update ${docs} set folder_id = null where ${condition}`;

interface Listed {
  readonly id: string;
  readonly position: string | null;
  readonly createdAt: Date;
}

const inOrder = (items: ReadonlyArray<Listed>) =>
  items
    .map((item) => ({ ...item, createdAt: item.createdAt.toISOString() }))
    .toSorted(byOrder)
    .map((item) => item.id);

describe("the first order keys", () => {
  it.live(
    "keep the arrangement every list showed, and may be given twice",
    () =>
      atDisposablePlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const drizzle = drizzleOf(yield* Database);
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const member = yield* team.memberOf(ada);
          const execute = (statement: ReturnType<typeof sql>) =>
            drizzle.execute(statement).pipe(Effect.mapError(toDatabaseError));
          /** Changed `hours` ago, whenever it was made. */
          const changed = (docId: string, hours: number) =>
            execute(
              sql`update ${docs} set updated_at = now() - ${hours}::int * interval '1 hour'
                  where ${docs.id} = ${docId}::uuid`,
            );

          const zebra = (yield* createDocFolder(member, { name: "Zebra" })).id;
          const apple = (yield* createDocFolder(member, { name: "apple" })).id;
          const quiet = (yield* createDoc(member, { title: "Quiet" })).id;
          const shared = (yield* createDoc(member, { title: "Shared" })).id;
          const busy = (yield* createDoc(member, { title: "Busy" })).id;
          yield* shareDoc(yield* team.docOf(ada, shared), {
            target: { kind: "user", userId: bram },
            role: "view",
          });
          const olderInApple = (yield* createDoc(member, { title: "1", folderId: apple })).id;
          const newerInApple = (yield* createDoc(member, { title: "2", folderId: apple })).id;
          yield* changed(busy, 1);
          yield* changed(shared, 2);
          yield* changed(quiet, 3);
          yield* changed(olderInApple, 1);
          yield* changed(newerInApple, 4);

          const createSpaceNamed = (name: string) =>
            Effect.map(
              createSpace(member, { name, members: { userIds: [bram], role: "edit" } }),
              (made) => made.space.id,
            );
          const zoo = yield* createSpaceNamed("Zoo");
          const design = yield* createSpaceNamed("design");
          const space = yield* team.spaceOf(ada, zoo);
          const inZoo = (yield* createDocInSpace(space, { title: "A" })).doc.id;
          const inZooToo = (yield* createDocInSpace(yield* team.spaceOf(bram, zoo), { title: "B" }))
            .doc.id;
          yield* changed(inZoo, 1);
          yield* changed(inZooToo, 5);
          // Past one digit of base 62.
          yield* execute(
            sql`insert into ${docs} (workspace_id, owner_id, space_id, title, updated_at)
                select ${team.workspaceId}::uuid, ${ada}, ${design}::uuid, lpad(n::text, 5, '0'),
                  now() - n * interval '1 minute' from generate_series(1, 4000) as n`,
          );
          const times = execute(
            sql`select md5(string_agg(id::text || updated_at::text || edited_at::text, ',' order by id)) as times from ${docs}`,
          ).pipe(Effect.map((result) => JSON.stringify(result.rows)));
          const before = yield* times;

          for (let run = 0; run < 2; run += 1) {
            yield* migrate("docs_leave_place");
            yield* migrate("first_doc_order_keys");
            yield* migrate("first_space_order_keys");
            const list = yield* listDocs(member);
            const own = list.docs.filter((each) => each.spaceId === null);
            assert.deepStrictEqual(
              inOrder([...own.filter((each) => each.folderId === null), ...list.folders]),
              [busy, shared, quiet, apple, zebra],
            );
            assert.deepStrictEqual(inOrder(own.filter((each) => each.folderId === apple)), [
              olderInApple,
              newerInApple,
            ]);
            assert.deepStrictEqual(inOrder(yield* listSpaceDocs(space)), [inZoo, inZooToo]);
            for (const person of [ada, bram]) {
              assert.deepStrictEqual(inOrder(yield* listSpaces(yield* team.memberOf(person))), [
                design,
                zoo,
              ]);
            }
            const many = yield* listSpaceDocs(yield* team.spaceOf(bram, design));
            assert.deepStrictEqual(
              inOrder(many.map((each) => ({ ...each, id: each.title }))),
              many.map((each) => each.title).toSorted(),
            );
            const keys = many.map((each) => each.position ?? "").toSorted();
            assert.strictEqual(new Set(keys).size, 4000);
            assert.strictEqual(keys[0], "d0000");
            assert.isDefined(orderKeyBetween(keys[61] ?? null, keys[62] ?? null));
            assert.strictEqual(yield* times, before);
          }
          // A doc made after it has none, and is on top.
          const late = (yield* createDocInSpace(space, { title: "Late" })).doc.id;
          assert.deepStrictEqual(inOrder(yield* listSpaceDocs(space)), [late, inZoo, inZooToo]);
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "wait for a live write of many docs instead of deadlocking with it",
    () =>
      atDisposablePlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const drizzle = drizzleOf(yield* Database);
          const ada = yield* team.add("Ada");
          const member = yield* team.memberOf(ada);
          const ids: Array<string> = [];
          for (let n = 0; n < 20; n += 1) {
            ids.push((yield* createDoc(member, { title: `Doc ${n}` })).id);
          }
          // Holds the oldest doc, then wants all the others, as a folder's deletion may:
          // the migration reaches that one last, when it would hold the others.
          const oldestHeld = yield* Deferred.make<void>();
          const migrationWaits = Effect.gen(function* () {
            for (let tries = 0; tries < 200; tries += 1) {
              // Read afresh: a transaction keeps the first answer otherwise.
              yield* drizzle.execute(sql`select pg_stat_clear_snapshot()`);
              const { rows } = yield* drizzle.execute(
                sql`select 1 from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'`,
              );
              if (rows.length > 0) return;
              yield* Effect.sleep("10 millis");
            }
            assert.fail("The migration never met the live write.");
          }).pipe(Effect.mapError(toDatabaseError));
          yield* Effect.all(
            [
              inTransaction(drizzle, (tx) =>
                Effect.gen(function* () {
                  yield* tx.execute(takeOutOfFolders(sql`${docs.id} = ${ids[0]}::uuid`));
                  yield* Deferred.succeed(oldestHeld, undefined);
                  yield* migrationWaits;
                  yield* tx.execute(takeOutOfFolders(sql`${docs.ownerId} = ${ada}`));
                }).pipe(Effect.mapError((error) => toDatabaseError({ cause: error }))),
              ),
              Effect.andThen(Deferred.await(oldestHeld), migrate("first_doc_order_keys")),
            ],
            { concurrency: "unbounded" },
          );
          const { docs: listed } = yield* listDocs(member);
          assert.isTrue(listed.every((each) => each.position !== null));
        }),
      ),
    planTestTimeout,
  );
});
