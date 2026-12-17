import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzleOf } from "../src/Database.ts";
import { Database, findDocAccess, findWorkspaceMember, listDocs } from "../src/index.ts";
import { docs } from "../src/schema.ts";
import {
  atDatabase,
  migrationsFolder,
  planTestTimeout,
  withEmptyDatabase,
  withPgClient,
} from "./testDatabase.ts";

const spacesMigrationFolder = "20261217141008_spaces_and_doc_kind";

const applySqlFile = (url: string, filePath: string) =>
  withPgClient(url, async (client) => {
    const content = await readFile(filePath, "utf8");
    const statements = content
      .split("--> statement-breakpoint")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    await client.query("begin");
    try {
      for (const statement of statements) {
        await client.query(statement);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });

describe("Spaces migration preserves existing access", () => {
  it.live(
    "migrates a database with private, person-shared and channel-shared docs without changing anyone's access",
    () =>
      withEmptyDatabase("zeke_spaces_mig_", (dbUrl) =>
        Effect.gen(function* () {
          const folders = (yield* Effect.promise(() =>
            readdir(migrationsFolder, { withFileTypes: true }),
          ))
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .toSorted();
          const spacesIndex = folders.findIndex((name) => name === spacesMigrationFolder);
          assert.isAtLeast(spacesIndex, 1);

          // 1. Apply every migration before the Spaces migration.
          for (const folder of folders.slice(0, spacesIndex)) {
            yield* applySqlFile(dbUrl, join(migrationsFolder, folder, "migration.sql"));
          }

          // 2. Seed a workspace with private, person-shared, and channel-shared docs.
          const ids = yield* withPgClient(dbUrl, async (client) => {
            const ownerId = `u_owner_${crypto.randomUUID()}`;
            const adminId = `u_admin_${crypto.randomUUID()}`;
            const adaId = `u_ada_${crypto.randomUUID()}`;
            const bramId = `u_bram_${crypto.randomUUID()}`;
            const cleoId = `u_cleo_${crypto.randomUUID()}`;
            const outsiderId = `u_out_${crypto.randomUUID()}`;

            for (const [id, name] of [
              [ownerId, "Owner"],
              [adminId, "Admin"],
              [adaId, "Ada"],
              [bramId, "Bram"],
              [cleoId, "Cleo"],
              [outsiderId, "Outsider"],
            ]) {
              await client.query(`insert into users (id, name, email) values ($1, $2, $3)`, [
                id,
                name,
                `${id}@example.com`,
              ]);
            }
            const ws = await client.query<{ id: string }>(
              `insert into workspaces (name, created_by) values ('Pre-Spaces', $1) returning id`,
              [ownerId],
            );
            const workspaceId = ws.rows[0]!.id;
            for (const [userId, role] of [
              [ownerId, "owner"],
              [adminId, "admin"],
              [adaId, "member"],
              [bramId, "member"],
              [cleoId, "member"],
              [outsiderId, "member"],
            ]) {
              await client.query(
                `insert into workspace_members (workspace_id, user_id, role) values ($1, $2, $3)`,
                [workspaceId, userId, role],
              );
            }
            const ch = await client.query<{ id: string }>(
              `insert into channels (workspace_id, name, visibility, is_general, created_by)
               values ($1, 'ops', 'private', false, $2) returning id`,
              [workspaceId, adaId],
            );
            const channelId = ch.rows[0]!.id;
            for (const userId of [adaId, cleoId]) {
              await client.query(
                `insert into channel_members (channel_id, workspace_id, user_id) values ($1, $2, $3)`,
                [channelId, workspaceId, userId],
              );
            }
            const insertDoc = async (owner: string, title: string) =>
              (
                await client.query<{ id: string }>(
                  `insert into docs (workspace_id, owner_id, title) values ($1, $2, $3) returning id`,
                  [workspaceId, owner, title],
                )
              ).rows[0]!.id;

            const privateDocId = await insertDoc(adaId, "Private Notes");
            const personSharedDocId = await insertDoc(adaId, "Person Shared");
            const channelSharedDocId = await insertDoc(adaId, "Channel Shared");

            await client.query(
              `insert into doc_access (workspace_id, doc_id, user_id, role) values ($1, $2, $3, 'comment')`,
              [workspaceId, personSharedDocId, bramId],
            );
            await client.query(
              `insert into doc_access (workspace_id, doc_id, channel_id, role) values ($1, $2, $3, 'view')`,
              [workspaceId, channelSharedDocId, channelId],
            );
            return {
              workspaceId,
              ownerId,
              adminId,
              adaId,
              bramId,
              cleoId,
              outsiderId,
              privateDocId,
              personSharedDocId,
              channelSharedDocId,
            };
          });

          // 3. Record pre-migration access under the exact pre-migration SQL rule.
          const readPreMigrationRole = (userId: string, docId: string) =>
            withPgClient(dbUrl, async (client) => {
              const res = await client.query<{ role: string | null }>(
                `select case
                  when d.owner_id = $2 then 'edit'
                  else (
                    select (array['view','comment','edit'])[max(
                      case da.role when 'view' then 1 when 'comment' then 2 when 'edit' then 3 end
                    )]
                    from doc_access da
                    where da.workspace_id = $1 and da.doc_id = d.id
                      and (da.user_id = $2 or da.channel_id in (
                        select cm.channel_id from channel_members cm
                        where cm.workspace_id = $1 and cm.user_id = $2
                      ))
                  )
                end as role
                from docs d
                where d.workspace_id = $1 and d.id = $3`,
                [ids.workspaceId, userId, docId],
              );
              return res.rows[0]?.role ?? null;
            });

          const people = [
            ids.ownerId,
            ids.adminId,
            ids.adaId,
            ids.bramId,
            ids.cleoId,
            ids.outsiderId,
          ];
          const allDocs = [ids.privateDocId, ids.personSharedDocId, ids.channelSharedDocId];
          const beforeMatrix = new Map<string, string | null>();
          for (const person of people) {
            for (const docId of allDocs) {
              beforeMatrix.set(`${person}:${docId}`, yield* readPreMigrationRole(person, docId));
            }
          }

          // 4. Apply the Spaces migration and any later migrations.
          for (const folder of folders.slice(spacesIndex)) {
            yield* applySqlFile(dbUrl, join(migrationsFolder, folder, "migration.sql"));
          }

          const spaceColumns = yield* withPgClient(dbUrl, async (client) =>
            (
              await client.query<{ column_name: string; is_nullable: string }>(
                `select column_name, is_nullable from information_schema.columns
                 where table_schema = 'public' and table_name = 'spaces'
                 order by column_name`,
              )
            ).rows.map((row) => `${row.column_name}:${row.is_nullable}`),
          );
          assert.include(spaceColumns, "description:YES");
          assert.include(spaceColumns, "name:NO");

          // 5. Verify every existing doc has kind='doc' and space_id=null, and post-migration
          //    access through the real @zeke/db operations matches beforeMatrix 100%.
          yield* atDatabase(
            dbUrl,
            Effect.gen(function* () {
              const drizzle = drizzleOf(yield* Database);
              const migratedRows = yield* drizzle
                .select({ id: docs.id, kind: docs.kind, spaceId: docs.spaceId })
                .from(docs);
              assert.strictEqual(migratedRows.length, 3);
              for (const row of migratedRows) {
                assert.strictEqual(row.kind, "doc");
                assert.isNull(row.spaceId);
              }

              for (const person of people) {
                const member = yield* findWorkspaceMember({
                  workspaceId: ids.workspaceId,
                  userId: person,
                });
                const listed = yield* listDocs(member);
                const expectedListedIds = allDocs
                  .filter((docId) => beforeMatrix.get(`${person}:${docId}`) !== null)
                  .toSorted();
                assert.deepStrictEqual(listed.docs.map((d) => d.id).toSorted(), expectedListedIds);

                for (const docId of allDocs) {
                  const expectedRole = beforeMatrix.get(`${person}:${docId}`);
                  const actual = yield* findDocAccess(member, docId).pipe(Effect.option);
                  if (expectedRole === null) {
                    assert.isTrue(Option.isNone(actual));
                  } else {
                    assert.isTrue(Option.isSome(actual));
                    if (Option.isSome(actual)) {
                      assert.strictEqual(actual.value.docRole, expectedRole);
                      assert.strictEqual(actual.value.docKind, "doc");
                      assert.isNull(actual.value.spaceId);
                    }
                  }
                }
              }
            }),
          );
        }),
      ),
    planTestTimeout,
  );
});
