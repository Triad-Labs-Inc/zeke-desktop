import {
  type DocImageContentType,
  docImageContentTypes,
  docImageStoreKey,
  isDocImageSize,
} from "@zeke/shared/docImageRules";
import {
  canEditWithDocRole,
  docImageFormatVersionOf,
  isValidDocPublicLinkToken,
} from "@zeke/shared/docRules";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  onlyWorkspacesOf,
  toDatabaseError,
  uuidArray,
} from "./Database.ts";
import {
  type DocAccess,
  type DocFormatRaised,
  DocRoleNotAllowed,
  lockDocForEdit,
  NoDocAccess,
  raiseDocFormatVersion,
} from "./docs.ts";
import { docOfPublicLink, isLivePublicLink } from "./docPublicLinkRows.ts";
import { docImages, docPublicLinks, docs, workspaces } from "./schema.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";
import { checkStorageTakes, type StoragePoolFull } from "./workspaceStorage.ts";

/**
 * The images of docs (the `doc_images` table in `schema.ts`). The doc's
 * text holds only an image's id; the bytes are in the server's file store
 * under the row's `r2_key`, and every read of them goes through a row here.
 *
 * - **Adding.** An editor (`edit` on the doc, read again under the doc's
 *   lock) adds an image with {@link createDocImage}: one transaction that
 *   locks the doc, raises its stored format to what an image needs
 *   (`docImageFormatVersionOf`), checks the workspace's storage pool
 *   (`checkStorageTakes`, whose row is the last lock) and inserts the row
 *   `storing`, counted toward the pool and read by nobody. The server
 *   writes the row before the bytes, then marks it `ready`
 *   ({@link markDocImageReady}), or `removing`
 *   ({@link markDocImagesRemoving}) when storing them fails, so no stored
 *   byte is ever without a row. A row left `storing` (a request cut off,
 *   an undo that failed) is marked `removing` by the sweep after
 *   {@link docImageStoringMinutes} ({@link markStaleStoringDocImagesRemoving}).
 * - **Reading.** Anyone who may open the doc reads its ready images
 *   ({@link findDocImage}), viewers too; anyone with its public link reads
 *   them by the link's token ({@link findPublicDocImage}), which is the
 *   capability, as for the public page.
 * - **Copying.** Opening a version as a new doc copies the images the
 *   version names ({@link cloneDocImagesForCopy}): new rows `storing`
 *   under the new doc, counted toward the pool, for the server to copy
 *   the bytes to and then mark `ready` ({@link markDocImagesReady}).
 * - **Removing.** An image removed from the text keeps its row (an undo,
 *   or an older version, may name it again). Deleting the doc
 *   (`deleteDoc`) or its workspace (`deleteWorkspace`) marks its images
 *   `removing`; the hourly sweep deletes their bytes once they have been
 *   removing for {@link docImageRemovalGraceMinutes}
 *   ({@link listRemovingDocImages}: a store or copy still running for a
 *   row marked meanwhile has finished by then), then the rows
 *   ({@link deleteRemovedDocImages}), and marks any row a Worker from
 *   before images left `ready` without a doc ({@link markOrphanDocImagesRemoving}).
 *
 * The sweep acts for nobody on ids from our own rows, as the message files'
 * sweep does. Nothing here logs, or puts in an error, an id or a key.
 */

/** The image is not one of this doc's: an id that is not a uuid, another doc's, or one being removed. */
export class DocImageNotFound extends Schema.TaggedError<
  DocImageNotFound,
  { readonly brand: unique symbol }
>()("DocImageNotFound", {}) {}

/** The image's kind, size or sides are not ones a doc takes (`docImageRules.ts`). */
export class DocImageNotValid extends Schema.TaggedError<
  DocImageNotValid,
  { readonly brand: unique symbol }
>()("DocImageNotValid", {}) {}

/** One ready image of a doc, as stored. */
export interface DocImageRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly r2Key: string;
  readonly mimeType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly createdAt: Date;
}

/** What {@link createDocImage} answers: the image, and the doc's stored format now. */
export interface DocImageCreated extends DocFormatRaised {
  readonly image: DocImageRow;
}

/** One image {@link cloneDocImagesForCopy} made, and the one it copies. */
export interface DocImageClone {
  readonly sourceImageId: string;
  readonly sourceR2Key: string;
  readonly targetImageId: string;
  readonly targetR2Key: string;
  readonly mimeType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

/** What {@link cloneDocImagesForCopy} answers: the clones, and the new doc's stored format now. */
export interface DocImagesCloned extends DocFormatRaised {
  readonly clones: ReadonlyArray<DocImageClone>;
}

/** An image whose bytes the sweep is to delete. */
export interface RemovingDocImage {
  readonly imageId: string;
  readonly workspaceId: string;
  readonly r2Key: string;
}

const rowColumns = {
  id: docImages.id,
  workspaceId: docImages.workspaceId,
  docId: docImages.docId,
  r2Key: docImages.r2Key,
  mimeType: docImages.mimeType,
  size: docImages.size,
  width: docImages.width,
  height: docImages.height,
  createdAt: docImages.createdAt,
};

/** A ready row read with {@link rowColumns}: a ready row of a live doc always has its `docId`. */
const toRow = (row: {
  readonly id: string;
  readonly workspaceId: string;
  readonly docId: string | null;
  readonly r2Key: string;
  readonly mimeType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly createdAt: Date;
}): DocImageRow => {
  if (row.docId === null) {
    throw new Error("A live doc image row was missing its doc_id.");
  }
  return { ...row, docId: row.docId };
};

/** The valid uuids of `ids`, each once. */
const uuidsOf = (ids: ReadonlyArray<string>) => [
  ...new Set(ids.filter((id) => uuidShape.test(id)).map((id) => id.toLowerCase())),
];

/**
 * Adds an image to the doc `access` names, for its owner or an editor
 * ({@link DocRoleNotAllowed} otherwise, as their role reads under the
 * doc's lock). `input` is what the server read from the bytes: a content
 * type of `docImageContentTypes`, a size and sides within
 * `docImageRules.ts` ({@link DocImageNotValid} otherwise). Refused with
 * `StoragePoolFull` when the workspace's pool cannot take it. Raises the
 * doc's stored format to what an image needs (`docImageFormatVersionOf`).
 * The row is `storing` until the server stored the bytes
 * ({@link markDocImageReady}).
 */
export const createDocImage = (
  access: DocAccess,
  input: {
    readonly mimeType: string;
    readonly size: number;
    readonly width: number;
    readonly height: number;
  },
): Effect.Effect<
  DocImageCreated,
  | DocImageNotValid
  | DocRoleNotAllowed
  | NoDocAccess
  | NotAWorkspaceMember
  | StoragePoolFull
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canEditWithDocRole(access.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    const mimeType = docImageContentTypes.find((type) => type === input.mimeType);
    if (mimeType === undefined || !isDocImageSize(input.size, input.width, input.height)) {
      return yield* new DocImageNotValid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockDocForEdit(tx, access);
        const format = yield* raiseDocFormatVersion(
          tx,
          locked,
          docImageFormatVersionOf(locked.docKind),
        );
        yield* checkStorageTakes(tx, locked.workspaceId, input.size);
        const id = crypto.randomUUID();
        const [created] = yield* tx
          .insert(docImages)
          .values({
            id,
            workspaceId: locked.workspaceId,
            docId: locked.docId,
            uploaderUserId: locked.userId,
            r2Key: docImageStoreKey(locked.workspaceId, id),
            status: "storing",
            mimeType,
            size: input.size,
            width: input.width,
            height: input.height,
          })
          .returning(rowColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Creating a doc image returned no row."));
        }
        return { image: toRow(created), ...format };
      }),
    );
  }).pipe(Effect.withSpan("createDocImage"));

/**
 * The ready image `imageId` of the doc `access` names, for anyone who may
 * open it (viewers too); {@link DocImageNotFound} for any other id. One
 * statement by primary key.
 */
export const findDocImage = (
  access: DocAccess,
  imageId: string,
): Effect.Effect<DocImageRow, DocImageNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(imageId)) {
      return yield* new DocImageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select(rowColumns)
      .from(docImages)
      .where(
        and(
          eq(docImages.id, imageId),
          eq(docImages.workspaceId, access.workspaceId),
          eq(docImages.docId, access.docId),
          eq(docImages.status, "ready"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? yield* new DocImageNotFound() : toRow(row);
  }).pipe(Effect.withSpan("findDocImage"));

/**
 * The ready image `imageId` of the doc whose public link is `token`, while
 * its workspace allows public links, or `null` for anything else (a token
 * of no link, an image of another doc). The token is the capability, as
 * for `readPublicDocByToken`: a token or an id not of its form is never
 * sent to Postgres. One statement.
 */
export const findPublicDocImage = (
  token: string,
  imageId: string,
): Effect.Effect<DocImageRow | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isValidDocPublicLinkToken(token) || !uuidShape.test(imageId)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select(rowColumns)
      .from(docPublicLinks)
      .innerJoin(docs, docOfPublicLink)
      .innerJoin(workspaces, eq(workspaces.id, docPublicLinks.workspaceId))
      .innerJoin(
        docImages,
        and(
          eq(docImages.docId, docPublicLinks.docId),
          eq(docImages.workspaceId, docPublicLinks.workspaceId),
        ),
      )
      .where(and(isLivePublicLink(token), eq(docImages.id, imageId), eq(docImages.status, "ready")))
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? null : toRow(row);
  }).pipe(Effect.withSpan("findPublicDocImage"));

/**
 * Copies the images `sourceImageIds` of the doc `source` names into the
 * doc `target` names, for opening a version as a new doc: both in one
 * workspace, the person an editor of both ({@link DocRoleNotAllowed}
 * otherwise; the target's role is read again under its lock). Each ready
 * image of the source among the ids (others are skipped) gets a new row
 * `storing` under the target, with a new id and store key, counted toward the pool
 * at once (`StoragePoolFull` when the pool cannot take them all), and the
 * target's stored format rises to what an image needs
 * (`docImageFormatVersionOf`) when there is one. Answers each clone with
 * the image it copies, in the order of the source ids, for the server to
 * copy the bytes and rewrite the ids in the copied text: then
 * {@link markDocImagesReady}, or {@link markDocImagesRemoving} when a copy
 * fails.
 */
export const cloneDocImagesForCopy = (
  source: DocAccess,
  target: DocAccess,
  sourceImageIds: ReadonlyArray<string>,
): Effect.Effect<
  DocImagesCloned,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | StoragePoolFull | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (source.workspaceId !== target.workspaceId || source.userId !== target.userId) {
      return yield* new NoDocAccess();
    }
    if (!canEditWithDocRole(source.docRole) || !canEditWithDocRole(target.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    const ids = uuidsOf(sourceImageIds);
    if (ids.length === 0) {
      return { clones: [], formatVersion: target.formatVersion, formatVersionUpgraded: false };
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockDocForEdit(tx, target);
        const sources = yield* tx
          .select(rowColumns)
          .from(docImages)
          .where(
            and(
              sql`${docImages.id} = any(${uuidArray(ids)})`,
              eq(docImages.workspaceId, source.workspaceId),
              eq(docImages.docId, source.docId),
              eq(docImages.status, "ready"),
            ),
          )
          .orderBy(asc(docImages.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (sources.length === 0) {
          return {
            clones: [],
            formatVersion: locked.formatVersion,
            formatVersionUpgraded: false,
          };
        }
        const order = new Map(ids.map((id, index) => [id, index]));
        const ordered = sources.toSorted(
          (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
        );
        const format = yield* raiseDocFormatVersion(
          tx,
          locked,
          docImageFormatVersionOf(locked.docKind),
        );
        yield* checkStorageTakes(
          tx,
          locked.workspaceId,
          ordered.reduce((total, image) => total + image.size, 0),
        );
        const clones = ordered.map((image): DocImageClone => {
          const targetImageId = crypto.randomUUID();
          return {
            sourceImageId: image.id,
            sourceR2Key: image.r2Key,
            targetImageId,
            targetR2Key: docImageStoreKey(locked.workspaceId, targetImageId),
            mimeType: image.mimeType,
            size: image.size,
            width: image.width,
            height: image.height,
          };
        });
        yield* tx
          .insert(docImages)
          .values(
            clones.map((clone) => ({
              id: clone.targetImageId,
              workspaceId: locked.workspaceId,
              docId: locked.docId,
              uploaderUserId: locked.userId,
              r2Key: clone.targetR2Key,
              status: "storing" as const,
              mimeType: clone.mimeType,
              size: clone.size,
              width: clone.width,
              height: clone.height,
            })),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return { clones, ...format };
      }),
    );
  }).pipe(Effect.withSpan("cloneDocImagesForCopy"));

/**
 * Marks the images `imageIds` of the doc `access` names that
 * `access.userId` added `ready` once their bytes are stored: only rows
 * still `storing` (not ones the doc's or the workspace's deletion, an
 * undo or the sweep marked `removing` meanwhile) of a doc that still
 * exists (deleting the doc clears `doc_id`). Takes no role, as {@link markDocImagesRemoving}: it finishes the
 * caller's own write. Answers how many it marked, for the server to treat
 * fewer than it asked for as a failed store. One statement, locking the
 * rows in id order.
 */
export const markDocImagesReady = (
  access: DocAccess,
  imageIds: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = uuidsOf(imageIds);
    if (ids.length === 0) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`with locked as materialized (
              select id from ${docImages}
              where id = any(${uuidArray(ids)})
                and workspace_id = ${access.workspaceId}::uuid
                and doc_id = ${access.docId}::uuid
                and uploader_user_id = ${access.userId}
                and status = 'storing'
              order by id
              for update
            )
            update ${docImages} as image
            set status = 'ready'
            from locked
            where image.id = locked.id
            returning image.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("markDocImagesReady"));

/** {@link markDocImagesReady} for one image: answers 1 when it was marked, else 0. */
export const markDocImageReady = (
  access: DocAccess,
  imageId: string,
): Effect.Effect<number, DatabaseError, Database> => markDocImagesReady(access, [imageId]);

/**
 * Starts removing the images `imageIds` of the doc `access` names that
 * `access.userId` uploaded, when storing or copying their bytes failed:
 * marks them `removing`, so no read serves them and they stop counting
 * toward the pool, for the sweep to delete whatever was stored. Ids of
 * another doc or uploader are left alone. Takes no role: it undoes the
 * caller's own write, which the person's role may have lost meanwhile.
 * Answers how many it marked. One statement.
 */
export const markDocImagesRemoving = (
  access: DocAccess,
  imageIds: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = uuidsOf(imageIds);
    if (ids.length === 0) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`with locked as materialized (
              select id from ${docImages}
              where id = any(${uuidArray(ids)})
                and workspace_id = ${access.workspaceId}::uuid
                and doc_id = ${access.docId}::uuid
                and uploader_user_id = ${access.userId}
                and status in ('storing', 'ready')
              order by id
              for update
            )
            update ${docImages} as image
            set status = 'removing', removing_at = now()
            from locked
            where image.id = locked.id
            returning image.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("markDocImagesRemoving"));

/**
 * How long an image may stay `storing` before the sweep takes it for a
 * store that will never finish: far longer than one request lives.
 */
export const docImageStoringMinutes = 15;

/**
 * The sweep: marks at most `limit` images left `storing` for longer than
 * `olderThanMinutes` ({@link docImageStoringMinutes} unless a test says)
 * `removing`, oldest first (`doc_images_storing_idx`), for nobody: an
 * upload or a copy cut off, or whose undo failed, so its space is freed
 * and whatever it stored is swept. Rows another statement holds are
 * skipped. Answers how many.
 */
export const markStaleStoringDocImagesRemoving = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  readonly olderThanMinutes?: number;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`with stale as (
            select id from ${docImages}
            where status = 'storing'
              and created_at < now() - make_interval(mins => ${input.olderThanMinutes ?? docImageStoringMinutes})
              and ${onlyWorkspacesOf(input.onlyWorkspaceIds)}
            order by created_at
            limit ${input.limit}
            for update skip locked
          )
          update ${docImages} as image set status = 'removing', removing_at = now()
          from stale where image.id = stale.id
          returning image.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("markStaleStoringDocImagesRemoving"));

/**
 * The sweep: marks at most `limit` images left `ready` with no doc
 * `removing`, for nobody: a doc deleted by a Worker from before images (a
 * rollback) or removed via `users` deletion cascading `docs.owner_id`
 * leaves its images so. An image staged for a publish not finished
 * (`spacePublishImages.ts`) has no doc yet and is left alone: dropping the
 * publish marks it. Rows another statement holds are skipped. Answers
 * how many. `onlyWorkspaceIds` keeps it to those workspaces, for tests, as
 * {@link listRemovingDocImages}.
 */
export const markOrphanDocImagesRemoving = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`with orphans as (
            select id from ${docImages}
            where doc_id is null and publish_doc_id is null and status <> 'removing'
              and ${onlyWorkspacesOf(input.onlyWorkspaceIds)}
            order by created_at
            limit ${input.limit}
            for update skip locked
          )
          update ${docImages} as image set status = 'removing', removing_at = now()
          from orphans where image.id = orphans.id
          returning image.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("markOrphanDocImagesRemoving"));

/**
 * How long the sweep leaves an image `removing` before deleting its bytes:
 * a doc deleted while one of its images was still being stored or copied
 * marks the row at once, and the store's write must land before the
 * sweep's delete, or the bytes would outlive their row.
 */
export const docImageRemovalGraceMinutes = 15;

/**
 * The sweep: at most `limit` images `removing` for longer than
 * `graceMinutes` ({@link docImageRemovalGraceMinutes} unless a test says),
 * oldest first (`doc_images_removing_idx`), whose bytes are to be deleted.
 * Ids and keys only. `onlyWorkspaceIds` keeps it to those workspaces'
 * rows: tests share one Postgres, and one test's sweep must not take
 * another's.
 */
export const listRemovingDocImages = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  readonly graceMinutes?: number;
}): Effect.Effect<ReadonlyArray<RemovingDocImage>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .execute<{ readonly id: string; readonly workspace_id: string; readonly r2_key: string }>(
        sql`select id, workspace_id, r2_key from ${docImages}
          where status = 'removing'
            and removing_at < now() - make_interval(mins => ${input.graceMinutes ?? docImageRemovalGraceMinutes})
            and ${onlyWorkspacesOf(input.onlyWorkspaceIds)}
          order by removing_at
          limit ${input.limit}`,
        "objects",
      )
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.map((rows) =>
          rows.map((row) => ({
            imageId: row.id,
            workspaceId: row.workspace_id,
            r2Key: row.r2_key,
          })),
        ),
      );
  }).pipe(Effect.withSpan("listRemovingDocImages"));

/** Deletes the rows of `imageIds` that are `removing`, once their bytes are gone. Answers how many. */
export const deleteRemovedDocImages = (
  imageIds: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = uuidsOf(imageIds);
    if (ids.length === 0) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .delete(docImages)
      .where(and(inArray(docImages.id, ids), eq(docImages.status, "removing")))
      .returning({ id: docImages.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("deleteRemovedDocImages"));
