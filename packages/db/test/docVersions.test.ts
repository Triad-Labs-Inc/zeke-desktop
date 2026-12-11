import { assert, describe, it } from "@effect/vitest";
import { docMaxVersionsPerDoc, docVersionMinIntervalMs } from "@zeke/shared/docRules";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  createDoc,
  createWorkspace,
  deleteDoc,
  type DocBlockInput,
  DocRoleNotAllowed,
  DocVersionNotFound,
  findDocAccess,
  findWorkspaceMember,
  getDocVersion,
  listDocVersions,
  projectDocBlocks,
  renameDoc,
  shareDoc,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * A doc's kept versions against the real local Postgres: when a
 * projection keeps one, the retention cap, and that every read stays
 * inside its doc and workspace.
 */

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    return { workspace, founder, add, memberOf, docOf };
  });

const makeDoc = (name = "Fernhill") =>
  Effect.gen(function* () {
    const team = yield* makeTeam(name);
    const member = yield* team.memberOf(team.founder);
    const created = yield* createDoc(member, { title: "Plan" });
    const access = yield* findDocAccess(member, created.id);
    const project = (
      blocks: ReadonlyArray<DocBlockInput>,
      editedAt: Date,
      snapshot: Uint8Array | undefined,
      options: { readonly maxVersions?: number } = {},
    ) =>
      projectDocBlocks({
        workspaceId: team.workspace.id,
        docId: created.id,
        formatVersion: 1,
        blocks,
        editedAt,
        snapshot,
        ...options,
      });
    return { team, member, access, docId: created.id, project };
  });

const block = (blockId: string, text: string): DocBlockInput => ({
  blockId,
  kind: "paragraph",
  text,
});

const bytes = (...values: ReadonlyArray<number>) => new Uint8Array(values);

const at = (minutes: number) => new Date(Date.UTC(2030, 0, 1, 0, minutes));

const versionNumbersOf = (rows: ReadonlyArray<{ readonly versionNumber: number }>) =>
  rows.map((row) => row.versionNumber);

/** How many version rows still name `docId`, read past every capability. */
const countVersionRows = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ count: number }>(
        sql`select count(*)::int as count from doc_versions where doc_id = ${docId}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.count;
  });

describe("keeping doc versions", () => {
  it.live(
    "keeps version 1, rewrites it in place within the interval, and keeps version 2 after it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          yield* doc.project([block("a", "One")], at(0), bytes(1, 2, 3));
          const [first] = yield* listDocVersions(doc.access);
          assert.strictEqual(first?.byteLength, 3);
          assert.deepStrictEqual(first?.createdAt, at(0));

          // Within the interval: the same version (id and number) now holds the end state.
          yield* renameDoc(doc.access, { title: "Plan B" });
          yield* doc.project([block("a", "One!")], at(0.5), bytes(4, 5));
          const versions = yield* listDocVersions(doc.access);
          assert.deepStrictEqual(versionNumbersOf(versions), [1]);
          assert.strictEqual(versions[0]?.id, first?.id);
          assert.strictEqual(versions[0]?.title, "Plan B");
          assert.strictEqual(versions[0]?.byteLength, 2);
          assert.deepStrictEqual(versions[0]?.createdAt, at(0.5));
          if (first === undefined) {
            throw new Error("version 1 was not kept");
          }
          const rewritten = yield* getDocVersion(doc.access, first.id);
          assert.deepStrictEqual(rewritten.snapshot, bytes(4, 5));

          yield* doc.project([block("a", "One!!")], at(1.5), bytes(6, 7, 8, 9));
          const later = yield* listDocVersions(doc.access);
          assert.deepStrictEqual(versionNumbersOf(later), [2, 1]);
          assert.strictEqual(later[0]?.byteLength, 4);
          assert.deepStrictEqual(later[1]?.createdAt, at(0.5), "version 1 stays as it was");
          assert.strictEqual(
            at(1.5).getTime() - at(0.5).getTime(),
            docVersionMinIntervalMs,
            "the second version lands exactly one interval after the first's last write",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps nothing for an unchanged or shrink-blocked projection, or without usable bytes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          const many = Array.from({ length: 10 }, (_, index) => block(`b${index}`, `L${index}`));
          // No snapshot, then an empty one: the blocks change but no version is kept.
          yield* doc.project(many, at(0), undefined);
          yield* doc.project([...many, block("x", "X")], at(5), new Uint8Array());
          assert.deepStrictEqual(yield* listDocVersions(doc.access), []);

          const unchanged = yield* doc.project([...many, block("x", "X")], at(10), bytes(1));
          assert.strictEqual(unchanged.kind, "unchanged");
          const shrunk = yield* doc.project([block("b0", "L0")], at(20), bytes(2));
          assert.strictEqual(shrunk.kind, "shrink_blocked");
          assert.deepStrictEqual(yield* listDocVersions(doc.access), []);

          const updated = yield* doc.project([...many, block("y", "Y")], at(30), bytes(3));
          assert.strictEqual(updated.kind, "updated");
          assert.deepStrictEqual(versionNumbersOf(yield* listDocVersions(doc.access)), [1]);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps only the newest versions past the cap",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          for (let index = 0; index < 5; index += 1) {
            yield* doc.project([block("a", `Text ${index}`)], at(index), bytes(index + 1), {
              maxVersions: 3,
            });
          }
          assert.deepStrictEqual(versionNumbersOf(yield* listDocVersions(doc.access)), [5, 4, 3]);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps at most docMaxVersionsPerDoc by default",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .execute(
              sql`insert into doc_versions
                    (workspace_id, doc_id, version_number, title, format_version, snapshot, byte_length, created_at)
                  select ${doc.access.workspaceId}, ${doc.docId}, n, 'Plan', 1, '\\x01'::bytea, 1,
                         ${at(0).toISOString()}::timestamptz + make_interval(mins => n)
                  from generate_series(1, ${docMaxVersionsPerDoc}) as n`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* doc.project([block("a", "Newest")], at(docMaxVersionsPerDoc + 10), bytes(9, 9));
          const numbers = versionNumbersOf(yield* listDocVersions(doc.access));
          assert.strictEqual(numbers.length, docMaxVersionsPerDoc);
          assert.strictEqual(numbers[0], docMaxVersionsPerDoc + 1);
          assert.strictEqual(numbers.at(-1), 2);
        }),
      ),
    timeout,
  );
});

describe("reading doc versions", () => {
  it.live(
    "lists newest first without bytes and reads one version's exact bytes, for its owner and editors",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          const eda = yield* doc.team.add("Eda");
          yield* shareDoc(doc.access, { target: { kind: "user", userId: eda }, role: "edit" });
          const first = bytes(1, 2, 3, 250);
          yield* doc.project([block("a", "One")], at(0), first);
          yield* doc.project([block("a", "Two")], at(2), bytes(4));

          const editor = yield* doc.team.docOf(eda, doc.docId);
          for (const access of [doc.access, editor]) {
            const listed = yield* listDocVersions(access);
            assert.deepStrictEqual(versionNumbersOf(listed), [2, 1]);
            for (const row of listed) {
              assert.isFalse("snapshot" in row);
            }
            const oldest = listed[1];
            if (oldest === undefined) {
              throw new Error("version 1 was not listed");
            }
            const detail = yield* getDocVersion(access, oldest.id);
            assert.deepStrictEqual(detail.snapshot, first);
            assert.strictEqual(detail.versionNumber, 1);
            assert.strictEqual(detail.docId, doc.docId);
            assert.strictEqual(detail.formatVersion, 1);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses viewers and commenters, who could otherwise read text removed before sharing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          const vic = yield* doc.team.add("Vic");
          const cam = yield* doc.team.add("Cam");
          yield* shareDoc(doc.access, { target: { kind: "user", userId: vic }, role: "view" });
          yield* shareDoc(doc.access, { target: { kind: "user", userId: cam }, role: "comment" });
          yield* doc.project([block("a", "Draft")], at(0), bytes(1));
          const [kept] = yield* listDocVersions(doc.access);
          if (kept === undefined) {
            throw new Error("no version was kept");
          }
          const keptId: string = kept.id;
          for (const userId of [vic, cam]) {
            const access = yield* doc.team.docOf(userId, doc.docId);
            const listRefused: unknown = yield* Effect.flip(listDocVersions(access));
            assert.instanceOf(listRefused, DocRoleNotAllowed);
            const readRefused: unknown = yield* Effect.flip(getDocVersion(access, keptId));
            assert.instanceOf(readRefused, DocRoleNotAllowed);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a version of another doc or workspace, or an id that is not a uuid",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          const sibling = yield* createDoc(doc.member, { title: "Other" });
          const siblingAccess = yield* findDocAccess(doc.member, sibling.id);
          const elsewhere = yield* makeDoc("Elsewhere");
          yield* doc.project([block("a", "One")], at(0), bytes(1));
          yield* elsewhere.project([block("a", "One")], at(0), bytes(2));
          const [mine] = yield* listDocVersions(doc.access);
          const [theirs] = yield* listDocVersions(elsewhere.access);
          if (mine === undefined || theirs === undefined) {
            throw new Error("no versions were kept");
          }

          for (const [access, versionId] of [
            [siblingAccess, mine.id],
            [doc.access, theirs.id],
            [elsewhere.access, mine.id],
            [doc.access, "not-a-uuid"],
            [doc.access, "00000000-0000-4000-8000-000000000000"],
          ] as const) {
            const refused = yield* Effect.flip(getDocVersion(access, versionId));
            assert.instanceOf(refused, DocVersionNotFound, versionId);
          }
          assert.deepStrictEqual(yield* listDocVersions(siblingAccess), []);
        }),
      ),
    timeout,
  );

  it.live(
    "deletes every version with its doc",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc();
          yield* doc.project([block("a", "One")], at(0), bytes(1));
          yield* doc.project([block("a", "Two")], at(2), bytes(2));
          assert.strictEqual(yield* countVersionRows(doc.docId), 2);
          yield* deleteDoc(doc.member, doc.docId);
          assert.strictEqual(yield* countVersionRows(doc.docId), 0);
        }),
      ),
    timeout,
  );
});
