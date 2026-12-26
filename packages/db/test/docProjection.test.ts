import { assert, describe, it } from "@effect/vitest";
import { docFormatVersion, docTableFormatVersion, type DocBlockKind } from "@zeke/shared/docRules";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  createDoc,
  createWorkspace,
  deleteDoc,
  type DocBlockInput,
  docBlockTextMaxLength,
  findDocAccess,
  findWorkspaceMember,
  isDocShrinkBlocked,
  listDocBlocks,
  listDocChanges,
  projectDocBlocks,
} from "../src/index.ts";
import { docBlocks, docs, searchVectorOf } from "../src/schema.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * A doc's readable copy against the real local Postgres: the rows a
 * projection writes, its change feed, the shrink guard, and a doc gone or
 * in another workspace.
 */

const makeDoc = (name: string) =>
  Effect.gen(function* () {
    const owner = yield* insertUser("Owner");
    const workspace = yield* createWorkspace({ name, userId: owner });
    const member = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: owner });
    const doc = yield* createDoc(member, { title: "Plan" });
    const access = yield* findDocAccess(member, doc.id);
    const project = (blocks: ReadonlyArray<DocBlockInput>, editedAt = new Date()) =>
      projectDocBlocks({
        kind: "doc",
        workspaceId: workspace.id,
        docId: doc.id,
        formatVersion: 1,
        blocks,
        editedAt,
      });
    return { workspaceId: workspace.id, docId: doc.id, member, access, project };
  });

const block = (blockId: string | null, text: string, kind: DocBlockKind = "paragraph") => ({
  blockId,
  kind,
  text,
});

const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => block(`b${index}`, `Line ${index}`));

const editedAtOf = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ editedAt: docs.editedAt })
      .from(docs)
      .where(eq(docs.id, docId))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.editedAt;
  });

describe("projecting a doc's readable copy", () => {
  it.live("stores image and link preview blocks, with their captions and links as text", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const doc = yield* makeDoc("Fernhill");
        yield* doc.project([
          block("img", "A harbour at dawn", "image"),
          block("lp", "https://kestrel.example.com/", "linkPreview"),
        ]);
        assert.deepStrictEqual(yield* listDocBlocks(doc.access), [
          { blockId: "img", kind: "image", position: 0, text: "A harbour at dawn" },
          { blockId: "lp", kind: "linkPreview", position: 1, text: "https://kestrel.example.com/" },
        ]);
      }),
    ),
  );

  it.live(
    "stores each block in order, searchable by its words through the GIN index",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const result = yield* doc.project([
            block("h", "Kestrel Freight plan", "heading1"),
            block("p", "Ship the pallet_count report.", "paragraph"),
            block(null, "No id yet", "bulletItem"),
          ]);
          assert.deepStrictEqual(result, {
            kind: "updated",
            seq: 1,
            blocksAdded: 3,
            blocksUpdated: 0,
            blocksRemoved: 0,
            editorChangedFor: [],
          });
          assert.deepStrictEqual(yield* listDocBlocks(doc.access), [
            { blockId: "h", kind: "heading1", position: 0, text: "Kestrel Freight plan" },
            { blockId: "p", kind: "paragraph", position: 1, text: "Ship the pallet_count report." },
            { blockId: "unassigned:2", kind: "bulletItem", position: 2, text: "No id yet" },
          ]);

          const drizzle = drizzleOf(yield* Database);
          const matching = (word: string) =>
            drizzle
              .select({ blockId: docBlocks.blockId })
              .from(docBlocks)
              .where(
                and(
                  eq(docBlocks.docId, doc.docId),
                  sql`${searchVectorOf(docBlocks.text)} @@ to_tsquery('simple', ${word})`,
                ),
              )
              .pipe(
                Effect.mapError(toDatabaseError),
                Effect.map((rows) => rows.map((row) => row.blockId)),
              );
          assert.deepStrictEqual(yield* matching("kestrel"), ["h"]);
          assert.deepStrictEqual(yield* matching("count"), ["p"]);
          assert.deepStrictEqual(yield* matching("absent"), []);

          const indexes = yield* drizzle
            .execute<{ indexdef: string }>(
              sql`select indexdef from pg_indexes where indexname = 'doc_blocks_search_idx'`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          assert.include(indexes.rows[0]?.indexdef ?? "", "USING gin");
        }),
      ),
    timeout,
  );

  it.live(
    "records adds, edits, moves and removals with a growing seq, and moves edited_at",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const base = Date.now() + 60_000;
          const first = new Date(base);
          yield* doc.project([block("a", "One"), block("b", "Two"), block("c", "Three")], first);
          assert.deepStrictEqual(yield* editedAtOf(doc.docId), first);

          // Edit b, move c before a, remove nothing, add d.
          const second = new Date(base + 86_400_000);
          const result = yield* doc.project(
            [block("c", "Three"), block("a", "One"), block("b", "Two!"), block("d", "Four")],
            second,
          );
          assert.deepStrictEqual(result, {
            kind: "updated",
            seq: 2,
            blocksAdded: 1,
            blocksUpdated: 3,
            blocksRemoved: 0,
            editorChangedFor: [],
          });
          // Remove a.
          const third = new Date(base + 2 * 86_400_000);
          yield* doc.project([block("c", "Three"), block("b", "Two!"), block("d", "Four")], third);
          assert.deepStrictEqual(yield* editedAtOf(doc.docId), third);

          assert.deepStrictEqual(
            (yield* listDocBlocks(doc.access)).map((row) => [row.blockId, row.position, row.text]),
            [
              ["c", 0, "Three"],
              ["b", 1, "Two!"],
              ["d", 2, "Four"],
            ],
          );
          const changes = yield* listDocChanges(doc.access);
          assert.deepStrictEqual(
            changes.map((change) => ({
              seq: change.seq,
              kind: change.kind,
              blockCount: change.blockCount,
              added: change.blocksAdded,
              updated: change.blocksUpdated,
              removed: change.blocksRemoved,
              ids: [...change.changedBlockIds].toSorted(),
            })),
            [
              {
                seq: 1,
                kind: "updated",
                blockCount: 3,
                added: 3,
                updated: 0,
                removed: 0,
                ids: ["a", "b", "c"],
              },
              {
                seq: 2,
                kind: "updated",
                blockCount: 4,
                added: 1,
                updated: 3,
                removed: 0,
                ids: ["a", "b", "c", "d"],
              },
              {
                seq: 3,
                kind: "updated",
                blockCount: 3,
                added: 0,
                updated: 2,
                removed: 1,
                ids: ["a", "b", "d"],
              },
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an older snapshot of a doc that stayed empty, which records no change",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const base = Date.now() + 60_000;
          const newer = new Date(base + 86_400_000);
          assert.strictEqual((yield* doc.project([], newer)).kind, "unchanged");
          assert.deepStrictEqual(yield* doc.project([], new Date(base)), {
            kind: "stale",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an older snapshot than the one already projected",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const base = Date.now() + 60_000;
          const newer = new Date(base + 86_400_000);
          yield* doc.project([block("a", "Newer"), block("b", "Text")], newer);

          const result = yield* doc.project([block("a", "Older")], new Date(base));
          assert.deepStrictEqual(result, { kind: "stale" });
          assert.deepStrictEqual(
            (yield* listDocBlocks(doc.access)).map((row) => [row.blockId, row.text]),
            [
              ["a", "Newer"],
              ["b", "Text"],
            ],
          );
          assert.strictEqual((yield* listDocChanges(doc.access)).length, 1);
          assert.deepStrictEqual(yield* editedAtOf(doc.docId), newer);
        }),
      ),
    timeout,
  );

  it.live(
    "moves edited_at for a newer snapshot with the same blocks",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const base = Date.now() + 60_000;
          yield* doc.project([block("a", "One")], new Date(base));

          const later = new Date(base + 4 * 86_400_000);
          const result = yield* doc.project([block("a", "One")], later);
          assert.deepStrictEqual(result, { kind: "unchanged", editorChangedFor: [] });
          assert.deepStrictEqual(yield* editedAtOf(doc.docId), later);
          assert.strictEqual((yield* listDocChanges(doc.access)).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "writes nothing when the blocks are as stored",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          yield* doc.project([block("a", "One"), block("b", "Two")]);
          assert.deepStrictEqual(yield* doc.project([block("a", "One"), block("b", "Two")]), {
            kind: "unchanged",
            editorChangedFor: [],
          });
          assert.strictEqual((yield* listDocChanges(doc.access)).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "stores text Postgres would refuse, and never lets two blocks share an id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          yield* doc.project([
            block("unassigned:1", "Nul\u0000 here"),
            block(null, "Lone \ud83c"),
            block("unassigned:1", "Repeated id"),
          ]);
          assert.deepStrictEqual(
            (yield* listDocBlocks(doc.access)).map((row) => [row.blockId, row.text]),
            [
              ["unassigned:1", "Nul here"],
              ["unassigned:1:1", "Lone �"],
              ["unassigned:2", "Repeated id"],
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stores an oversized block id under an unassigned one, and cuts an oversized text",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          // Uncut, the id overflows the btree entry and the text nears the
          // tsvector limit: SQLSTATE 54000 on every try.
          const longText = Array.from({ length: 50_000 }, (_, index) => `w${index}`)
            .join(" ")
            .padEnd(250_000, "x");
          const result = yield* doc.project([
            block("i".repeat(3_000), "Long id"),
            block("p", longText),
          ]);
          assert.strictEqual(result.kind, "updated");
          const rows = yield* listDocBlocks(doc.access);
          assert.deepStrictEqual(
            rows.map((row) => [row.blockId, row.text.length]),
            [
              ["unassigned:0", "Long id".length],
              ["p", docBlockTextMaxLength],
            ],
          );
          assert.strictEqual(rows[1]?.text, longText.slice(0, docBlockTextMaxLength));
        }),
      ),
    timeout,
  );
});

describe("the shrink guard", () => {
  it("refuses a drop of more than 80% of a doc with ten blocks or more", () => {
    assert.isTrue(isDocShrinkBlocked("doc", 15, 0));
    assert.isTrue(isDocShrinkBlocked("doc", 15, 2));
    assert.isFalse(isDocShrinkBlocked("doc", 15, 3));
    assert.isFalse(isDocShrinkBlocked("doc", 9, 0));
    assert.isTrue(isDocShrinkBlocked("doc", 10, 1));
    assert.isFalse(isDocShrinkBlocked("doc", 10, 2));
    assert.isTrue(isDocShrinkBlocked("sheets", 15, 0));
    assert.isFalse(isDocShrinkBlocked("whiteboard", 15, 0));
  });

  it.live(
    "lets a whiteboard be cleared at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { member, workspaceId } = yield* makeDoc("Fernhill");
          const board = yield* createDoc(member, { title: "Ideas", kind: "whiteboard" });
          const project = (blocks: ReadonlyArray<DocBlockInput>) =>
            projectDocBlocks({
              kind: "whiteboard",
              workspaceId,
              docId: board.id,
              formatVersion: 1,
              blocks,
              editedAt: new Date(),
            });
          yield* project(numbered(15));
          assert.strictEqual((yield* project([])).kind, "updated");
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a 15-block copy that would shrink to 1 or 0, and records it once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          yield* doc.project(numbered(15));
          assert.deepStrictEqual(yield* doc.project([block("b0", "Line 0")]), {
            kind: "shrink_blocked",
            previousCount: 15,
            nextCount: 1,
          });
          assert.deepStrictEqual(yield* doc.project([]), {
            kind: "shrink_blocked",
            previousCount: 15,
            nextCount: 0,
          });
          assert.strictEqual((yield* listDocBlocks(doc.access)).length, 15);
          const changes = yield* listDocChanges(doc.access);
          assert.deepStrictEqual(
            changes.map((change) => [change.seq, change.kind, change.blockCount]),
            [
              [1, "updated", 15],
              [2, "shrink_blocked", 15],
            ],
          );
          assert.deepStrictEqual(changes[1]?.changedBlockIds, []);

          // A normal shrink, 15 to 10, goes through.
          const result = yield* doc.project(numbered(10));
          assert.strictEqual(result.kind, "updated");
          assert.strictEqual((yield* listDocBlocks(doc.access)).length, 10);
        }),
      ),
    timeout,
  );

  it.live(
    "lets a small doc be emptied",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          yield* doc.project(numbered(9));
          const result = yield* doc.project([]);
          assert.strictEqual(result.kind, "updated");
          assert.deepStrictEqual(yield* listDocBlocks(doc.access), []);
        }),
      ),
    timeout,
  );
});

describe("a doc the projection cannot reach", () => {
  it.live(
    "is missing once deleted, or under another workspace's id, and gets no rows",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          const other = yield* makeDoc("Elsewhere");
          const crossed = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: other.workspaceId,
            docId: doc.docId,
            formatVersion: 1,
            blocks: [block("a", "One")],
            editedAt: new Date(),
          });
          assert.deepStrictEqual(crossed, { kind: "missing" });
          assert.deepStrictEqual(yield* listDocBlocks(doc.access), []);

          const notUuid = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: "nope",
            docId: doc.docId,
            formatVersion: 1,
            blocks: [],
            editedAt: new Date(),
          });
          assert.deepStrictEqual(notUuid, { kind: "missing" });

          yield* deleteDoc(doc.member, doc.docId);
          assert.deepStrictEqual(yield* doc.project([block("a", "One")]), { kind: "missing" });
        }),
      ),
    timeout,
  );

  it.live(
    "never overwrites the copy from a format newer than this code knows, and raises docs.format_version for known newer formats",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const doc = yield* makeDoc("Fernhill");
          yield* doc.project([block("a", "One")]);
          const future = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: doc.workspaceId,
            docId: doc.docId,
            formatVersion: docFormatVersion + 1,
            blocks: [block("z", "Future")],
            editedAt: new Date(),
          });
          assert.deepStrictEqual(future, { kind: "unsupported_format" });
          assert.deepStrictEqual(
            (yield* listDocBlocks(doc.access)).map((row) => row.blockId),
            ["a"],
          );

          // A doc room that raised its format to v3 on a table edit raises
          // Postgres' `docs.format_version` and stores the `table` block row.
          const raised = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: doc.workspaceId,
            docId: doc.docId,
            formatVersion: docTableFormatVersion,
            blocks: [block("t1", "Check\tStatus\nCI\tPending", "table")],
            editedAt: new Date(Date.now() + 1_000),
          });
          assert.strictEqual(raised.kind, "updated");
          const storedBlocks = yield* listDocBlocks(doc.access);
          assert.deepStrictEqual(
            storedBlocks.map(({ blockId, kind, text }) => ({ blockId, kind, text })),
            [{ blockId: "t1", kind: "table", text: "Check\tStatus\nCI\tPending" }],
          );
          const refreshed = yield* findDocAccess(doc.member, doc.docId);
          assert.strictEqual(refreshed.formatVersion, docTableFormatVersion);

          // Non-integer formatVersion is refused.
          const nonInt = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: doc.workspaceId,
            docId: doc.docId,
            formatVersion: 1.5,
            blocks: [block("x", "Bad")],
            editedAt: new Date(Date.now() + 2_000),
          });
          assert.deepStrictEqual(nonInt, { kind: "unsupported_format" });

          // A stale projection with a higher formatVersion must NOT mutate docs.format_version.
          const staleDoc = yield* makeDoc("StaleCheck");
          const staleBase = Date.now() + 60_000;
          const tNew = new Date(staleBase + 86_400_000);
          yield* staleDoc.project([block("a", "Fresh")], tNew);
          const staleRes = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: staleDoc.workspaceId,
            docId: staleDoc.docId,
            formatVersion: docTableFormatVersion,
            blocks: [block("t", "Old", "table")],
            editedAt: new Date(staleBase),
          });
          assert.deepStrictEqual(staleRes, { kind: "stale" });
          assert.strictEqual(
            (yield* findDocAccess(staleDoc.member, staleDoc.docId)).formatVersion,
            1,
          );

          // If Postgres already holds a future format (> docFormatVersion), a delayed older projection
          // must return unsupported_format and leave doc_blocks untouched.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(docs)
            .set({ formatVersion: docFormatVersion + 1 })
            .where(eq(docs.id, doc.docId))
            .pipe(Effect.mapError(toDatabaseError));
          const delayed = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: doc.workspaceId,
            docId: doc.docId,
            formatVersion: docFormatVersion,
            blocks: [block("overwrite", "Should not land")],
            editedAt: new Date(Date.now() + 5_000),
          });
          assert.deepStrictEqual(delayed, { kind: "unsupported_format" });
          assert.deepStrictEqual(
            (yield* listDocBlocks(doc.access)).map((row) => row.blockId),
            ["t1"],
          );
        }),
      ),
    timeout,
  );
});
