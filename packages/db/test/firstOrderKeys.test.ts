import { assert, describe, it } from "@effect/vitest";
import { byOrder, orderKeyBetween } from "@zeke/shared/docOrder";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzleOf, toDatabaseError } from "../src/Database.ts";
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

/** The migration that gave the first order keys, run again over rows that have none. */
const statements = () => {
  const name = readdirSync(migrationsFolder).find((each) => each.endsWith("_first_order_keys"));
  assert.isDefined(name);
  return readFileSync(join(migrationsFolder, name ?? "", "migration.sql"), "utf8").split(
    "--> statement-breakpoint",
  );
};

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
            for (const statement of statements()) {
              yield* execute(sql.raw(statement));
            }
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
});
