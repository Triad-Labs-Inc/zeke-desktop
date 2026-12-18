import {
  docImageFormatVersionOf,
  docStartFormatVersion,
  type DocKind,
} from "@zeke/shared/docRules";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  onlyWorkspacesOf,
  type Transaction,
  toDatabaseError,
  uuidArray,
} from "./Database.ts";
import { type DocBlockInput, projectDocBlocksIn } from "./docProjection.ts";
import { type DocSummary, readSummary } from "./docReads.ts";
import { docVanished, type DocTitleNotValid, insertDoc, titleOrFail } from "./docs.ts";
import { docImages, spacePublishes } from "./schema.ts";
import { dropLockedPublishes } from "./spacePublishDrops.ts";
import {
  lockSpaceForEdit,
  type NoSpaceAccess,
  readSpaceMembers,
  type SpaceAccess,
  type SpaceRoleNotAllowed,
} from "./spaces.ts";
import { uuidShape, type NotAWorkspaceMember } from "./workspaces.ts";

/**
 * Publishing a copy of a document into a Space, for every kind, keyed by
 * a request id the client made (`space_publishes` in `schema.ts`):
 *
 * 1. {@link startSpacePublish} checks the publisher's `edit` role under the
 *    Space's lock and records the request with the new doc's id, or finds
 *    the one a retry (or a simultaneous request) already recorded. Nothing
 *    shows in the Space yet.
 * 2. The server seeds the room of that id with the document's state.
 * 3. {@link finishSpacePublish} checks the role again under the Space's
 *    lock, inserts the doc with its readable copy (`projectDocBlocksIn`)
 *    and marks the request finished, in one transaction: the doc appears
 *    in the Space whole and searchable, or not at all.
 *
 * Any step may stop and be retried with the same request id: each one
 * picks up what the last left. A publish that fails is dropped
 * ({@link dropSpacePublish}) and its room wiped, so a retry starts over;
 * one nobody retries is dropped after {@link spacePublishAbandonedAfterMs},
 * by the publisher's next publish ({@link dropAbandonedSpacePublishes}, run
 * first in its own transaction) or the hourly sweep
 * ({@link sweepAbandonedSpacePublishes}). Deleting the Space or the
 * workspace, or the publisher leaving either, drops their unfinished
 * publishes too (`spacePublishDrops.ts`), and the caller wipes the rooms.
 *
 * A document with images has them staged first, each under the pending
 * publish's doc id (`spacePublishImages.ts`), where nobody can read them;
 * finishing names the images the doc holds, and moves exactly those to
 * the new doc in the same transaction. Dropping a publish, by any of the
 * ways above, marks its staged images `removing`.
 *
 * A request id is the publisher's own in one workspace, so nobody can
 * reach another person's. Sent again for another Space or another kind, it
 * is {@link SpacePublishRequestReused}, never answered with the first doc.
 */

/** How long a publish may stay unfinished before it counts as abandoned and is dropped. */
export const spacePublishAbandonedAfterMs = 24 * 60 * 60 * 1000;

/** The request id was already used by this person for a publish into another Space or of another kind. */
export class SpacePublishRequestReused extends Schema.TaggedError<
  SpacePublishRequestReused,
  { readonly brand: unique symbol }
>()("SpacePublishRequestReused", {}) {}

/**
 * The seed names an image that is not a ready image staged for this
 * publish by its publisher: never one of another doc, person or publish.
 */
export class SpacePublishImageMissing extends Schema.TaggedError<
  SpacePublishImageMissing,
  { readonly brand: unique symbol }
>()("SpacePublishImageMissing", {}) {}

/** The unfinished publish was dropped meanwhile (it failed elsewhere): start over. */
export class SpacePublishDropped extends Schema.TaggedError<
  SpacePublishDropped,
  { readonly brand: unique symbol }
>()("SpacePublishDropped", {}) {}

/** What {@link startSpacePublish} answers. */
export type SpacePublishStarted =
  | {
      /** The doc's room is to be seeded under `docId`, then the publish finished. */
      readonly kind: "pending";
      readonly docId: string;
    }
  | {
      /** An earlier request with this id finished: its doc, `null` once deleted. */
      readonly kind: "finished";
      readonly doc: DocSummary | null;
    };

/** What {@link finishSpacePublish} answers. */
export interface SpacePublishFinished {
  readonly doc: DocSummary;
  /** Everyone in the Space, sorted, when this call made the doc; empty when an earlier one had. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/** The publish rows of one person's request id. */
const requestScope = (access: SpaceAccess, requestId: string) =>
  and(
    eq(spacePublishes.workspaceId, access.workspaceId),
    eq(spacePublishes.userId, access.userId),
    eq(spacePublishes.requestId, requestId),
  );

const publishColumns = {
  spaceId: spacePublishes.spaceId,
  kind: spacePublishes.kind,
  docId: spacePublishes.docId,
  finishedAt: spacePublishes.finishedAt,
};

/** A recorded request reused for another Space or kind. */
const isReused = (
  row: { readonly spaceId: string; readonly kind: DocKind },
  access: SpaceAccess,
  kind: DocKind,
) => row.spaceId !== access.spaceId || row.kind !== kind;

/** The finished publish's doc as its publisher sees it, `null` once deleted. */
const finishedDoc = (tx: Transaction, access: SpaceAccess, docId: string) =>
  Effect.map(
    readSummary(tx, access.workspaceId, access.userId, docId),
    (doc): DocSummary | null => doc ?? null,
  );

/**
 * Starts the publish of a `kind` doc into the Space `access` names under
 * the publisher's `requestId`, or finds the one already started: see the
 * top of this file. Requires `edit` role in the Space.
 */
export const startSpacePublish = (
  access: SpaceAccess,
  input: { readonly requestId: string; readonly kind: DocKind },
): Effect.Effect<
  SpacePublishStarted,
  | SpacePublishRequestReused
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.requestId)) {
      return yield* new SpacePublishRequestReused();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) => startSpacePublishLocked(tx, access, input));
  }).pipe(Effect.withSpan("startSpacePublish"));

/**
 * {@link startSpacePublish} inside `tx`, which it locks the Space in for
 * `edit` (`SpaceRoleNotAllowed` otherwise): records or finds the request.
 * `requestId` is a uuid.
 */
export const startSpacePublishLocked = (
  tx: Transaction,
  access: SpaceAccess,
  input: { readonly requestId: string; readonly kind: DocKind },
): Effect.Effect<
  SpacePublishStarted,
  | SpacePublishRequestReused
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError
> =>
  Effect.gen(function* () {
    yield* lockSpaceForEdit(tx, access, "share");
    // Simultaneous requests with one id wait here for the first to
    // commit, then read its row below.
    yield* tx
      .insert(spacePublishes)
      .values({
        workspaceId: access.workspaceId,
        userId: access.userId,
        requestId: input.requestId,
        spaceId: access.spaceId,
        kind: input.kind,
      })
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
    const [row] = yield* tx
      .select(publishColumns)
      .from(spacePublishes)
      .where(requestScope(access, input.requestId))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("A publish row vanished inside its own transaction."));
    }
    if (isReused(row, access, input.kind)) {
      return yield* new SpacePublishRequestReused();
    }
    if (row.finishedAt !== null) {
      return {
        kind: "finished",
        doc: yield* finishedDoc(tx, access, row.docId),
      } as const;
    }
    return { kind: "pending", docId: row.docId } as const;
  });

/**
 * Finishes the publish {@link startSpacePublish} started, once the doc's
 * room holds its state: checks `edit` role in the Space again under its
 * lock, then inserts the doc under the publish's id with the readable copy
 * of `blocks` read from the room's state (`snapshot`, kept as its first
 * version), and marks the publish finished, all in one transaction. A
 * publish another request finished meanwhile answers its doc. `docId` is
 * the doc id this attempt started with and seeded: a publish still
 * unfinished under another doc id is a newer attempt's (this one's was
 * dropped and started over meanwhile), so it is left alone and this
 * attempt is {@link SpacePublishDropped}.
 */
export const finishSpacePublish = (
  access: SpaceAccess,
  input: {
    readonly requestId: string;
    /** The doc id {@link startSpacePublish} answered this attempt. */
    readonly docId: string;
    readonly kind: DocKind;
    readonly title?: string;
    /** The stored format of the room's state. */
    readonly formatVersion: number;
    readonly blocks: ReadonlyArray<DocBlockInput>;
    /** When the room stored the state, by its clock. */
    readonly editedAt: Date;
    readonly editedByUserId?: string | null | undefined;
    readonly snapshot: Uint8Array;
    /**
     * The images the room's state names: each must be a ready image this
     * publisher staged for this publish ({@link SpacePublishImageMissing}
     * otherwise). They move to the new doc; its other staged images turn
     * `removing`.
     */
    readonly imageIds?: ReadonlyArray<string>;
  },
): Effect.Effect<
  SpacePublishFinished,
  | DocTitleNotValid
  | SpacePublishImageMissing
  | SpacePublishRequestReused
  | SpacePublishDropped
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const title = yield* titleOrFail(input.title ?? "");
    if (!uuidShape.test(input.requestId) || !uuidShape.test(input.docId)) {
      return yield* new SpacePublishDropped();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, access, "share");
        const [row] = yield* tx
          .select(publishColumns)
          .from(spacePublishes)
          .where(requestScope(access, input.requestId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new SpacePublishDropped();
        }
        if (isReused(row, access, input.kind)) {
          return yield* new SpacePublishRequestReused();
        }
        if (row.finishedAt !== null) {
          const doc = yield* finishedDoc(tx, access, row.docId);
          if (doc === null) {
            return yield* new SpacePublishDropped();
          }
          return { doc, affectedUserIds: [] };
        }
        if (row.docId !== input.docId) {
          return yield* new SpacePublishDropped();
        }
        const imageIds = [...new Set(input.imageIds ?? [])];
        if (imageIds.some((id) => !uuidShape.test(id))) {
          return yield* new SpacePublishImageMissing();
        }
        // Every live staged image of the publish, locked in id order.
        const staged = yield* tx
          .select({ id: docImages.id, status: docImages.status })
          .from(docImages)
          .where(
            and(
              eq(docImages.publishDocId, row.docId),
              eq(docImages.workspaceId, access.workspaceId),
              eq(docImages.uploaderUserId, access.userId),
              isNull(docImages.docId),
              sql`${docImages.status} <> 'removing'`,
            ),
          )
          .orderBy(docImages.id)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const ready = new Set(
          staged.filter((image) => image.status === "ready").map((image) => image.id),
        );
        const named = imageIds.map((id) => id.toLowerCase());
        if (named.some((id) => !ready.has(id))) {
          return yield* new SpacePublishImageMissing();
        }
        // A prose doc with images needs the media format; a deck's layout
        // holds pictures at its first format, which an older app still reads.
        const formatVersion = Math.max(
          input.formatVersion,
          named.length > 0 ? docImageFormatVersionOf(input.kind) : docStartFormatVersion,
        );
        yield* insertDoc(tx, {
          id: row.docId,
          workspaceId: access.workspaceId,
          ownerId: access.userId,
          folderId: null,
          spaceId: access.spaceId,
          kind: input.kind,
          formatVersion,
          title,
        });
        yield* projectDocBlocksIn(tx, {
          workspaceId: access.workspaceId,
          docId: row.docId,
          formatVersion,
          kind: input.kind,
          blocks: input.blocks,
          editedAt: input.editedAt,
          editedByUserId: input.editedByUserId,
          snapshot: input.snapshot,
        });
        if (named.length > 0) {
          yield* tx
            .update(docImages)
            .set({ docId: row.docId, publishDocId: null, publishSlot: null })
            .where(sql`${docImages.id} = any(${uuidArray(named)})`)
            .pipe(Effect.mapError(toDatabaseError));
        }
        const unnamed = staged.map((image) => image.id).filter((id) => !named.includes(id));
        if (unnamed.length > 0) {
          yield* tx
            .update(docImages)
            .set({ status: "removing", removingAt: sql`now()` })
            .where(sql`${docImages.id} = any(${uuidArray(unnamed)})`)
            .pipe(Effect.mapError(toDatabaseError));
        }
        yield* tx
          .update(spacePublishes)
          .set({ finishedAt: sql`now()` })
          .where(requestScope(access, input.requestId))
          .pipe(Effect.mapError(toDatabaseError));
        const doc = yield* readSummary(tx, access.workspaceId, access.userId, row.docId);
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        return {
          doc: doc ?? (yield* docVanished),
          affectedUserIds: members.map((member) => member.userId).toSorted(),
        };
      }),
    );
  }).pipe(Effect.withSpan("finishSpacePublish"));

/**
 * Drops the publisher's unfinished publish of `requestId`, for a publish
 * that failed, so a retry starts over. `docId` is the doc id the failed
 * attempt worked on: a row for the same request id under another doc id
 * is a newer attempt's (this one's row was dropped and started over
 * meanwhile), and is left alone. Answers what became of it: `dropped`
 * (and its doc id) or `gone` when it was not there (or is a newer
 * attempt's), whose room the caller wipes, since no doc can ever take
 * that id now; `finished` when another request finished it, whose room is
 * the doc's and is kept. Needs no role: it only ever removes the person's
 * own unfinished row.
 */
export const dropSpacePublish = (
  access: SpaceAccess,
  input: { readonly requestId: string; readonly docId: string },
): Effect.Effect<"dropped" | "gone" | "finished", DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.requestId) || !uuidShape.test(input.docId)) {
      return "gone";
    }
    const attempt = and(
      requestScope(access, input.requestId),
      eq(spacePublishes.docId, input.docId),
    );
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({ finishedAt: spacePublishes.finishedAt })
          .from(spacePublishes)
          .where(attempt)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return "gone" as const;
        }
        if (row.finishedAt !== null) {
          return "finished" as const;
        }
        yield* dropLockedPublishes(tx, [input.docId]);
        return "dropped" as const;
      }),
    );
  }).pipe(Effect.withSpan("dropSpacePublish"));

/** What {@link dropUnfinishedSpacePublish} did. */
export type SpacePublishRequestDrop =
  { readonly kind: "dropped"; readonly docId: string } | { readonly kind: "finished" | "gone" };

/**
 * Drops the publisher's own unfinished publish of `requestId` in the Space
 * `access` names, whatever its doc id, for a publish whose images were
 * refused or that its client stopped before sending the seed: its staged
 * images turn `removing` at once, so they stop counting toward the pool.
 * A finished publish (`finished`), one in another Space, and none at all
 * (`gone`) are left alone. On `dropped` the caller wipes the doc id's
 * room. Needs no role: it only ever removes the person's own unfinished
 * row. Lock order: the publish row, then (through the images' triggers)
 * the storage row.
 */
export const dropUnfinishedSpacePublish = (
  access: SpaceAccess,
  requestId: string,
): Effect.Effect<SpacePublishRequestDrop, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(requestId)) {
      return { kind: "gone" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({ docId: spacePublishes.docId, finishedAt: spacePublishes.finishedAt })
          .from(spacePublishes)
          .where(and(requestScope(access, requestId), eq(spacePublishes.spaceId, access.spaceId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return { kind: "gone" } as const;
        }
        if (row.finishedAt !== null) {
          return { kind: "finished" } as const;
        }
        yield* dropLockedPublishes(tx, [row.docId]);
        return { kind: "dropped", docId: row.docId } as const;
      }),
    );
  }).pipe(Effect.withSpan("dropUnfinishedSpacePublish"));

/**
 * Drops the publisher's publishes left unfinished for longer than
 * {@link spacePublishAbandonedAfterMs}, in its own short transaction, and
 * answers their doc ids, sorted, for the caller to wipe their rooms. Run
 * before each publish's start and each image's staging, never inside
 * them: their transactions then take the storage row last, as
 * `workspaceStorage.ts` requires. Needs no role: it only ever removes the
 * person's own unfinished rows.
 */
export const dropAbandonedSpacePublishes = (
  access: Pick<SpaceAccess, "workspaceId" | "userId">,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const abandoned = yield* tx
          .select({ docId: spacePublishes.docId })
          .from(spacePublishes)
          .where(
            and(
              eq(spacePublishes.workspaceId, access.workspaceId),
              eq(spacePublishes.userId, access.userId),
              isNull(spacePublishes.finishedAt),
              lt(
                spacePublishes.createdAt,
                sql`now() - make_interval(secs => ${spacePublishAbandonedAfterMs / 1000})`,
              ),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        return yield* dropLockedPublishes(
          tx,
          abandoned.map((row) => row.docId),
        );
      }),
    );
  }).pipe(Effect.withSpan("dropAbandonedSpacePublishes"));

/** How many abandoned publishes one run of {@link sweepAbandonedSpacePublishes} drops. */
const abandonedPublishesPerSweep = 200;

/**
 * The hourly sweep for publishes left unfinished for longer than
 * {@link spacePublishAbandonedAfterMs}, across every workspace and person:
 * drops at most `limit` of them, oldest first, and answers their doc ids
 * for the caller to wipe their rooms. `onlyWorkspaceIds` keeps it to those
 * workspaces: tests share one Postgres, and one test's sweep must not take
 * another's.
 */
export const sweepAbandonedSpacePublishes = (
  options: { readonly limit?: number; readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const limit = options.limit ?? abandonedPublishesPerSweep;
    if (limit < 1) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Skips rows a publish holds, so the sweep never waits on one.
        const rows = yield* tx
          .execute<{ readonly doc_id: string }>(
            sql`select doc_id from ${spacePublishes}
                where finished_at is null
                  and created_at < now() - make_interval(secs => ${spacePublishAbandonedAfterMs / 1000})
                  and ${onlyWorkspacesOf(options.onlyWorkspaceIds)}
                order by created_at
                limit ${limit}
                for update skip locked`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        return yield* dropLockedPublishes(
          tx,
          rows.map((row) => row.doc_id),
        );
      }),
    );
  }).pipe(Effect.withSpan("sweepAbandonedSpacePublishes"));
