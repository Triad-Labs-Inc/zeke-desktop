import {
  type DocBlockKind,
  type DocChangeKind,
  type DocKind,
  docMaxVersionsPerDoc,
  newestDocFormatVersionOf,
  docStartFormatVersion,
  docVersionMinIntervalMs,
} from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import type { DocAccess } from "./docs.ts";
import { readAudience } from "./docReads.ts";
import { docBlocks, docChangeMaxBlockIds, docChanges, docs, docVersions, users } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * A doc's readable copy in Postgres (`doc_blocks`) and the feed of its
 * changes (`doc_changes`), projected from the doc room's editing copy by
 * the doc projection queue (`apps/server/src/docs/docProjectionService.ts`).
 *
 * {@link projectDocBlocks} acts for nobody: the queue's consumer calls it
 * with the workspace and doc ids its own room stored and the room's
 * `readSnapshot` confirmed, never ids from a request. It writes only rows
 * of that doc in that workspace, under the lock of its `docs` row, and a
 * doc deleted meanwhile, or one in another workspace, is `missing`. The
 * reads take a `DocAccess`.
 */

/** One block of a doc's text, in document order, as `extractDocBlocks` in `@zeke/doc-format` reads it. */
export interface DocBlockInput {
  /** The block's permanent id, or `null` while it has none. */
  readonly blockId: string | null;
  readonly kind: DocBlockKind;
  readonly text: string;
}

/** One stored block of a doc's readable copy. */
export interface DocBlock {
  readonly blockId: string;
  readonly kind: DocBlockKind;
  readonly position: number;
  readonly text: string;
}

/** One change of a doc's readable copy, oldest first. */
export interface DocChange {
  readonly seq: number;
  readonly kind: DocChangeKind;
  readonly blockCount: number;
  readonly blocksAdded: number;
  readonly blocksUpdated: number;
  readonly blocksRemoved: number;
  readonly changedBlockIds: ReadonlyArray<string>;
  readonly createdAt: Date;
}

/**
 * Who has the doc now when the projection changed who made its latest edit
 * (`docs.edited_by_user_id`): their lists show it, so they hear
 * `DocsChanged`. Empty while the same person keeps editing, so a burst of
 * edits tells nobody.
 */
interface EditorChange {
  readonly editorChangedFor: ReadonlyArray<string>;
}

const noEditorChange: EditorChange = { editorChangedFor: [] };

/** What {@link projectDocBlocks} did. */
export type DocProjectionResult =
  | ({
      readonly kind: "updated";
      readonly seq: number;
      readonly blocksAdded: number;
      readonly blocksUpdated: number;
      readonly blocksRemoved: number;
    } & EditorChange)
  | ({ readonly kind: "unchanged" } & EditorChange)
  | { readonly kind: "stale" }
  | { readonly kind: "missing" }
  | { readonly kind: "wrong_kind" }
  | { readonly kind: "unsupported_format" }
  | {
      readonly kind: "shrink_blocked";
      readonly previousCount: number;
      readonly nextCount: number;
    };

/**
 * The shrink guard looks only at docs with at least this many blocks: a
 * small doc emptied by hand is a normal edit.
 */
export const docShrinkGuardMinBlocks = 10;

/**
 * A projection that keeps fewer than this share of the blocks (rounded
 * up) is refused: a drop of more than 80% at once is far likelier a
 * broken or empty read of the room than an edit, and the readable copy
 * is what search and agents see.
 */
export const docShrinkGuardMinKeepRatio = 0.2;

/** Whether replacing `previousCount` blocks with `nextCount` is refused by the shrink guard. */
export const isDocShrinkBlocked = (previousCount: number, nextCount: number) =>
  previousCount >= docShrinkGuardMinBlocks &&
  nextCount < Math.ceil(previousCount * docShrinkGuardMinKeepRatio);

// Lone UTF-16 surrogates, which have no UTF-8 form.
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

/**
 * `text` as a Postgres `text` column can hold it: without NUL characters,
 * and with each lone surrogate as U+FFFD. A doc's text comes from any
 * editor, and a value Postgres refuses would fail the projection forever.
 */
const storable = (text: string) => text.replaceAll("\u0000", "").replace(loneSurrogate, "�");

/**
 * The longest block id stored. Ids come from the editor (a uuid), but a
 * doc's content can come from anywhere: a longer one would overflow the
 * `doc_blocks_doc_id_block_id_idx` btree entry (SQLSTATE 54000), failing
 * every projection of the doc.
 */
export const docBlockIdMaxLength = 128;

/**
 * The most characters of one block's text stored: well under Postgres'
 * 1 MB `tsvector` limit (SQLSTATE 54000) at four bytes a character. The
 * room keeps the whole text; only the readable copy is cut.
 */
export const docBlockTextMaxLength = 200_000;

/**
 * The rows `blocks` become: positions from 0 in order, each text cut to
 * {@link docBlockTextMaxLength}, and each block without a usable id (none,
 * longer than {@link docBlockIdMaxLength}, or one an earlier block took)
 * under the first free `unassigned:<position>`, so its text is still stored.
 */
const toRows = (blocks: ReadonlyArray<DocBlockInput>): ReadonlyArray<DocBlock> => {
  const taken = new Set<string>();
  const named = blocks.map((block) => {
    const blockId = block.blockId === null ? null : storable(block.blockId);
    if (
      blockId === null ||
      blockId === "" ||
      blockId.length > docBlockIdMaxLength ||
      taken.has(blockId)
    ) {
      return null;
    }
    taken.add(blockId);
    return blockId;
  });
  return blocks.map((block, position) => {
    let blockId = named[position] ?? null;
    if (blockId === null) {
      let candidate = `unassigned:${position}`;
      for (let suffix = 1; taken.has(candidate); suffix += 1) {
        candidate = `unassigned:${position}:${suffix}`;
      }
      taken.add(candidate);
      blockId = candidate;
    }
    // Cut before `storable`, which mends a surrogate pair the cut splits.
    const text = storable(block.text.slice(0, docBlockTextMaxLength));
    return { blockId, kind: block.kind, position, text };
  });
};

const sameBlock = (a: DocBlock, b: DocBlock) =>
  a.kind === b.kind && a.position === b.position && a.text === b.text;

/** How `next` differs from `previous`, matched by block id. */
const diffBlocks = (previous: ReadonlyArray<DocBlock>, next: ReadonlyArray<DocBlock>) => {
  const before = new Map(previous.map((block) => [block.blockId, block]));
  const nextIds = new Set(next.map((block) => block.blockId));
  const added: Array<DocBlock> = [];
  const updated: Array<DocBlock> = [];
  for (const block of next) {
    const old = before.get(block.blockId);
    if (old === undefined) {
      added.push(block);
    } else if (!sameBlock(old, block)) {
      updated.push(block);
    }
  }
  const removed = previous.filter((block) => !nextIds.has(block.blockId));
  return { added, updated, removed };
};

/** Whether two byte arrays hold the same bytes. */
const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);

/**
 * `docs.edited_by_user_id` for `userId`: the id while the account exists,
 * else `null`, so an account deleted since the edit never fails the update.
 */
const editorOf = (userId: string | null) =>
  userId === null
    ? sql<string | null>`null`
    : sql<string | null>`(select ${users.id} from ${users} where ${users.id} = ${userId})`;

/** Rows per insert: five values each, far under Postgres' 65535 bound parameters. */
const insertChunk = 1000;

/**
 * Replaces the readable copy of the doc `workspaceId`/`docId` with
 * `blocks`, in one transaction under the lock of its `docs` row, and
 * appends a `doc_changes` row when anything changed:
 *
 * - `missing` when the doc is gone or not in that workspace;
 * - `wrong_kind` when the doc is not of `kind` (a prose doc when left
 *   out): the room's copy is never read as another kind's;
 * - `unsupported_format` when `formatVersion` is outside the formats this
 *   server knows for the doc's kind (`docStartFormatVersion` up to
 *   `newestDocFormatVersionOf`), so an unknown
 *   future format never overwrites the copy or raises `docs.format_version`;
 *   when `formatVersion` is known and higher than `docs.format_version`
 *   (e.g. a table added in the room raised it), `docs.format_version` rises
 *   under the doc's lock so Postgres matches the room;
 * - `stale` when `editedAt` is older than the doc's `edited_at` after a
 *   projection already stored a copy: a slower job's older snapshot never
 *   replaces a newer one (the room's `updated_at` grows strictly with
 *   every edit, so a newer snapshot is always later). Nothing is written;
 * - `shrink_blocked` when {@link isDocShrinkBlocked}: `doc_blocks` stays
 *   as it was, and a `shrink_blocked` change is recorded (once until the
 *   next change of either kind);
 * - `unchanged` when every block is as stored, with no change row;
 * - `updated` otherwise.
 *
 * With `blocks: null` (a kind with no reader yet) the readable copy is
 * left empty and no change is recorded: the doc projects as `unchanged`,
 * moving its edit time and keeping its versions as below.
 *
 * With `unchanged` and `updated`, `docs.edited_at` moves to `editedAt`
 * when later: an edit that leaves the text as it was is still an edit.
 * `docs.edited_by_user_id` moves with it to `editedByUserId` when that is
 * given (`undefined` from a room from before it recorded editors leaves it
 * as it was): `null` when the room recorded nobody, and `null` too for an
 * account deleted since, so a projection never fails on it.
 *
 * With `unchanged` or `updated` and a `snapshot` (the room's whole Yjs
 * state the blocks were read from, 1 to `docMaxEncodedBytes` bytes), it
 * also keeps a version of the doc (`doc_versions`) unless the latest has
 * the same state, title and format. It adds a version when the doc has
 * none yet or its latest is at least `versionMinIntervalMs` older than
 * `editedAt`, and deletes the oldest past `maxVersions`. Sooner than
 * that, it replaces the latest version with a new row (a new id, the same
 * number) holding this state and time, so the end of every editing burst
 * is kept and no id ever names two states.
 */
export const projectDocBlocks = (input: {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
  /** The doc's kind as its room holds it; a prose doc when left out. */
  readonly kind?: DocKind | undefined;
  /** The readable copy, or `null` for a kind with no reader yet. */
  readonly blocks: ReadonlyArray<DocBlockInput> | null;
  readonly editedAt: Date;
  /** Who made the edit at `editedAt`, as the room recorded it (see above). */
  readonly editedByUserId?: string | null | undefined;
  readonly snapshot?: Uint8Array | undefined;
  /** Defaults to `docVersionMinIntervalMs`. */
  readonly versionMinIntervalMs?: number | undefined;
  /** Defaults to `docMaxVersionsPerDoc`; a test lowers it. */
  readonly maxVersions?: number | undefined;
}): Effect.Effect<DocProjectionResult, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !uuidShape.test(input.docId)) {
      return { kind: "missing" } as const;
    }
    const next = input.blocks === null ? [] : toRows(input.blocks);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* (): Effect.fn.Return<DocProjectionResult, DatabaseError> {
        const scope = and(
          eq(docBlocks.workspaceId, input.workspaceId),
          eq(docBlocks.docId, input.docId),
        );
        const [doc] = yield* tx
          .select({
            kind: docs.kind,
            formatVersion: docs.formatVersion,
            editedAt: docs.editedAt,
            editedByUserId: docs.editedByUserId,
            title: docs.title,
          })
          .from(docs)
          .where(and(eq(docs.workspaceId, input.workspaceId), eq(docs.id, input.docId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (doc === undefined) {
          return { kind: "missing" };
        }
        if (doc.kind !== (input.kind ?? "doc")) {
          return { kind: "wrong_kind" };
        }
        const newestFormat = newestDocFormatVersionOf(doc.kind);
        if (
          !Number.isSafeInteger(input.formatVersion) ||
          input.formatVersion < docStartFormatVersion ||
          input.formatVersion > newestFormat ||
          doc.formatVersion > newestFormat
        ) {
          return { kind: "unsupported_format" };
        }
        const [last] = yield* tx
          .select({ seq: docChanges.seq, kind: docChanges.kind })
          .from(docChanges)
          .where(
            and(eq(docChanges.workspaceId, input.workspaceId), eq(docChanges.docId, input.docId)),
          )
          .orderBy(sql`${docChanges.seq} desc`)
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        // A kind with no reader records no change: a kept version shows a
        // projection already stored its snapshot's time.
        const [kept] =
          last === undefined && input.blocks === null
            ? yield* tx
                .select({ id: docVersions.id })
                .from(docVersions)
                .where(
                  and(
                    eq(docVersions.workspaceId, input.workspaceId),
                    eq(docVersions.docId, input.docId),
                  ),
                )
                .limit(1)
                .pipe(Effect.mapError(toDatabaseError))
            : [];
        // Before the first projection `edited_at` is the doc's creation
        // time by Postgres' clock, not a snapshot's, so it decides nothing.
        if (
          (last !== undefined || kept !== undefined) &&
          input.editedAt.getTime() < doc.editedAt.getTime()
        ) {
          return { kind: "stale" };
        }
        if (input.formatVersion > doc.formatVersion) {
          yield* tx
            .execute(
              sql`update ${docs} set format_version = greatest(format_version, ${input.formatVersion}::integer)
                where ${docs.workspaceId} = ${input.workspaceId}::uuid
                  and ${docs.id} = ${input.docId}::uuid`,
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const nextSeq = (last?.seq ?? 0) + 1;
        const previous =
          input.blocks === null
            ? []
            : yield* tx
                .select({
                  blockId: docBlocks.blockId,
                  kind: docBlocks.kind,
                  position: docBlocks.position,
                  text: docBlocks.text,
                })
                .from(docBlocks)
                .where(scope)
                .pipe(Effect.mapError(toDatabaseError));

        if (isDocShrinkBlocked(previous.length, next.length)) {
          if (last?.kind !== "shrink_blocked") {
            yield* tx
              .insert(docChanges)
              .values({
                workspaceId: input.workspaceId,
                docId: input.docId,
                seq: nextSeq,
                kind: "shrink_blocked",
                blockCount: previous.length,
                blocksAdded: 0,
                blocksUpdated: 0,
                blocksRemoved: 0,
                changedBlockIds: [],
              })
              .pipe(Effect.mapError(toDatabaseError));
          }
          return {
            kind: "shrink_blocked",
            previousCount: previous.length,
            nextCount: next.length,
          };
        }

        // A formatting-only edit (bold, a link's target) leaves every
        // block as it was but changes the Yjs state, so a version is kept
        // whether or not the blocks changed.
        const keepVersion = Effect.gen(function* () {
          const snapshot = input.snapshot;
          if (
            snapshot === undefined ||
            snapshot.byteLength === 0 ||
            snapshot.byteLength > docMaxEncodedBytes
          ) {
            return;
          }
          const versionScope = and(
            eq(docVersions.workspaceId, input.workspaceId),
            eq(docVersions.docId, input.docId),
          );
          const [latest] = yield* tx
            .select({
              id: docVersions.id,
              versionNumber: docVersions.versionNumber,
              title: docVersions.title,
              formatVersion: docVersions.formatVersion,
              snapshot: docVersions.snapshot,
              createdAt: docVersions.createdAt,
            })
            .from(docVersions)
            .where(versionScope)
            .orderBy(desc(docVersions.versionNumber))
            .limit(1)
            .pipe(Effect.mapError(toDatabaseError));
          if (
            latest !== undefined &&
            latest.title === doc.title &&
            latest.formatVersion === input.formatVersion &&
            sameBytes(latest.snapshot, snapshot)
          ) {
            return;
          }
          const minIntervalMs = input.versionMinIntervalMs ?? docVersionMinIntervalMs;
          const replacesLatest =
            latest !== undefined &&
            input.editedAt.getTime() - latest.createdAt.getTime() < minIntervalMs;
          // A version's bytes never change under its id: a client that
          // previewed it copies exactly what it saw, or gets not found once
          // a newer state replaced it under a new id.
          if (replacesLatest) {
            yield* tx
              .delete(docVersions)
              .where(and(versionScope, eq(docVersions.id, latest.id)))
              .pipe(Effect.mapError(toDatabaseError));
          }
          const versionNumber = replacesLatest
            ? latest.versionNumber
            : (latest?.versionNumber ?? 0) + 1;
          yield* tx
            .insert(docVersions)
            .values({
              workspaceId: input.workspaceId,
              docId: input.docId,
              versionNumber,
              title: doc.title,
              formatVersion: input.formatVersion,
              snapshot,
              byteLength: snapshot.byteLength,
              createdAt: input.editedAt,
            })
            .pipe(Effect.mapError(toDatabaseError));
          const maxVersions = input.maxVersions ?? docMaxVersionsPerDoc;
          // Numbers count up by one and only the oldest are ever deleted,
          // so the newest `maxVersions` are the numbers above this.
          if (versionNumber > maxVersions) {
            yield* tx
              .delete(docVersions)
              .where(and(versionScope, lte(docVersions.versionNumber, versionNumber - maxVersions)))
              .pipe(Effect.mapError(toDatabaseError));
          }
        });

        const { added, updated, removed } = diffBlocks(previous, next);
        const editedBy = input.editedByUserId;
        const moveEditedAt = Effect.gen(function* () {
          const [moved] = yield* tx
            .update(docs)
            .set(
              editedBy === undefined
                ? { editedAt: input.editedAt }
                : { editedAt: input.editedAt, editedByUserId: editorOf(editedBy) },
            )
            .where(and(eq(docs.workspaceId, input.workspaceId), eq(docs.id, input.docId)))
            .returning({ editedByUserId: docs.editedByUserId })
            .pipe(Effect.mapError(toDatabaseError));
          if (moved === undefined || moved.editedByUserId === doc.editedByUserId) {
            return noEditorChange;
          }
          return {
            editorChangedFor: yield* readAudience(tx, input.workspaceId, input.docId),
          } satisfies EditorChange;
        });
        const later = input.editedAt.getTime() > doc.editedAt.getTime();
        if (added.length === 0 && updated.length === 0 && removed.length === 0) {
          const editor = later ? yield* moveEditedAt : noEditorChange;
          yield* keepVersion;
          return { kind: "unchanged", ...editor };
        }

        // Unchanged rows keep their positions; every other row is deleted,
        // then the added and changed ones inserted, so a reorder never
        // meets the unique (doc, position) or (doc, block) index halfway.
        const stale = [...removed, ...updated].map((block) => block.blockId);
        for (let start = 0; start < stale.length; start += insertChunk) {
          yield* tx
            .delete(docBlocks)
            .where(and(scope, inArray(docBlocks.blockId, stale.slice(start, start + insertChunk))))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const fresh = [...added, ...updated];
        for (let start = 0; start < fresh.length; start += insertChunk) {
          yield* tx
            .insert(docBlocks)
            .values(
              fresh.slice(start, start + insertChunk).map((block) => ({
                workspaceId: input.workspaceId,
                docId: input.docId,
                blockId: block.blockId,
                kind: block.kind,
                position: block.position,
                text: block.text,
              })),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        const changedBlockIds = [...added, ...updated, ...removed]
          .map((block) => block.blockId)
          .slice(0, docChangeMaxBlockIds);
        yield* tx
          .insert(docChanges)
          .values({
            workspaceId: input.workspaceId,
            docId: input.docId,
            seq: nextSeq,
            kind: "updated",
            blockCount: next.length,
            blocksAdded: added.length,
            blocksUpdated: updated.length,
            blocksRemoved: removed.length,
            changedBlockIds,
          })
          .pipe(Effect.mapError(toDatabaseError));
        const editor = later ? yield* moveEditedAt : noEditorChange;
        yield* keepVersion;
        return {
          kind: "updated",
          seq: nextSeq,
          blocksAdded: added.length,
          blocksUpdated: updated.length,
          blocksRemoved: removed.length,
          ...editor,
        };
      }),
    );
  }).pipe(Effect.withSpan("projectDocBlocks"));

/** The readable copy of the doc `access` names, in document order. */
export const listDocBlocks = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<DocBlock>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        blockId: docBlocks.blockId,
        kind: docBlocks.kind,
        position: docBlocks.position,
        text: docBlocks.text,
      })
      .from(docBlocks)
      .where(and(eq(docBlocks.workspaceId, access.workspaceId), eq(docBlocks.docId, access.docId)))
      .orderBy(asc(docBlocks.position))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listDocBlocks"));

/** The changes of the readable copy of the doc `access` names, oldest first. */
export const listDocChanges = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<DocChange>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        seq: docChanges.seq,
        kind: docChanges.kind,
        blockCount: docChanges.blockCount,
        blocksAdded: docChanges.blocksAdded,
        blocksUpdated: docChanges.blocksUpdated,
        blocksRemoved: docChanges.blocksRemoved,
        changedBlockIds: docChanges.changedBlockIds,
        createdAt: docChanges.createdAt,
      })
      .from(docChanges)
      .where(
        and(eq(docChanges.workspaceId, access.workspaceId), eq(docChanges.docId, access.docId)),
      )
      .orderBy(asc(docChanges.seq))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listDocChanges"));
