import {
  type DocImageContentType,
  docImageContentTypes,
  docImageStoreKey,
  docMaxImagesPerPublish,
  isDocImageSize,
} from "@zeke/shared/docImageRules";
import type { DocKind } from "@zeke/shared/docRules";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
  uuidArray,
} from "./Database.ts";
import { DocImageNotValid } from "./docImages.ts";
import { docImages, spacePublishes } from "./schema.ts";
import { SpacePublishRequestReused, startSpacePublishLocked } from "./spacePublishes.ts";
import type { NoSpaceAccess, SpaceAccess, SpaceRoleNotAllowed } from "./spaces.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";
import { checkStorageTakes, type StoragePoolFull } from "./workspaceStorage.ts";

/**
 * The images of a Space publish that has not finished
 * (`spacePublishes.ts`): a document with images has each one staged under
 * the pending publish's doc id before its seed is sent, then finishing the
 * publish moves the ones its state names to the new doc.
 *
 * - **Staging.** {@link stageSpacePublishImage} starts the publish, or
 *   finds it, as `startSpacePublish` does (the `edit` role read under the
 *   Space's lock), then inserts the image's row `storing`, counted toward
 *   the workspace's pool, with no `doc_id`: no read of a doc's images
 *   (`findDocImage`, `findPublicDocImage`) ever reaches it, and there is
 *   no read of a staged one. `slot` is the client's name for the image in
 *   this publish: a slot already `ready` answers that image, so a retry
 *   never stores it twice. The server writes the row before the bytes,
 *   then marks it `ready` ({@link markStagedPublishImageReady}), or
 *   `removing` ({@link markStagedPublishImagesRemoving}) when storing
 *   them fails, as `docImages.ts` does for a doc's. The publisher's
 *   abandoned publishes are dropped before, in their own transaction
 *   (`dropAbandonedSpacePublishes`).
 * - **Finishing.** `finishSpacePublish` takes the ids the state names, each
 *   a ready image staged for this publish by its publisher, and moves them
 *   to the doc; the rest turn `removing`.
 * - **Refusing.** A staging the server refuses (the pool full, too many
 *   images, bytes that are not an image) or whose bytes it fails to store
 *   drops the whole unfinished publish (`dropUnfinishedSpacePublish`), as
 *   does the client stopping before it sends the seed, so the images
 *   staged before stop counting toward the pool at once.
 * - **Dropping.** Every way a publish is dropped marks its staged images
 *   `removing` first (`spacePublishDrops.ts`), so they stop counting
 *   toward the pool and their bytes are swept. A row left `storing` is
 *   taken by the images' sweep, as any.
 *
 * Lock order: the Space, the publish row, then the storage row
 * (`workspaceStorage.ts`), as `finishSpacePublish` and every drop take them.
 */

/** The publish already has `docMaxImagesPerPublish` images staged. */
export class SpacePublishImagesTooMany extends Schema.TaggedError<
  SpacePublishImagesTooMany,
  { readonly brand: unique symbol }
>()("SpacePublishImagesTooMany", {}) {}

/** One image staged for a publish. */
export interface StagedPublishImage {
  readonly id: string;
  readonly r2Key: string;
  readonly mimeType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

/** What {@link stageSpacePublishImage} answers. */
export type SpacePublishImageStaging =
  | {
      /** `stored`: the slot's image is ready already; `store`: store the bytes under `image.r2Key`, then mark it. */
      readonly kind: "store" | "stored";
      readonly docId: string;
      readonly image: StagedPublishImage;
    }
  | {
      /** The publish finished already: nothing is staged. */
      readonly kind: "finished";
    };

const stagedColumns = {
  id: docImages.id,
  r2Key: docImages.r2Key,
  mimeType: docImages.mimeType,
  size: docImages.size,
  width: docImages.width,
  height: docImages.height,
  status: docImages.status,
  uploaderUserId: docImages.uploaderUserId,
  publishSlot: docImages.publishSlot,
};

/**
 * Stages an image for the publish of `requestId` (see the top of this
 * file): `input` is what the server read from the bytes. Requires `edit`
 * in the Space. Refused with `StoragePoolFull` when the pool cannot take
 * it, {@link SpacePublishImagesTooMany} past `docMaxImagesPerPublish`.
 */
export const stageSpacePublishImage = (
  access: SpaceAccess,
  input: {
    readonly requestId: string;
    readonly kind: DocKind;
    readonly slot: string;
    readonly mimeType: string;
    readonly size: number;
    readonly width: number;
    readonly height: number;
  },
): Effect.Effect<
  SpacePublishImageStaging,
  | DocImageNotValid
  | SpacePublishImagesTooMany
  | SpacePublishRequestReused
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | StoragePoolFull
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const mimeType = docImageContentTypes.find((type) => type === input.mimeType);
    if (
      mimeType === undefined ||
      !isDocImageSize(input.size, input.width, input.height) ||
      !uuidShape.test(input.slot)
    ) {
      return yield* new DocImageNotValid();
    }
    if (!uuidShape.test(input.requestId)) {
      // As `startSpacePublish` answers a request id not of its form.
      return yield* new SpacePublishRequestReused();
    }
    const slot = input.slot.toLowerCase();
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const started = yield* startSpacePublishLocked(tx, access, {
          requestId: input.requestId,
          kind: input.kind,
        });
        if (started.kind === "finished") {
          return { kind: "finished" } as const;
        }
        const { docId } = started;
        // Simultaneous stagings of one publish take turns here.
        yield* tx
          .select({ docId: spacePublishes.docId })
          .from(spacePublishes)
          .where(eq(spacePublishes.docId, docId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        // Every live staged image of the publish, the slot's among them.
        const live = yield* tx
          .select(stagedColumns)
          .from(docImages)
          .where(
            and(
              eq(docImages.publishDocId, docId),
              isNull(docImages.docId),
              sql`${docImages.status} <> 'removing'`,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const existing = live.find((image) => image.publishSlot === slot);
        if (
          existing !== undefined &&
          existing.status === "ready" &&
          existing.uploaderUserId === access.userId
        ) {
          return {
            kind: "stored",
            docId,
            image: toStaged(existing),
          } as const;
        }
        if (existing !== undefined) {
          // An earlier try that never stored its bytes, or never said so:
          // its row is let go, and this try stores the slot afresh.
          yield* tx
            .update(docImages)
            .set({ status: "removing", removingAt: sql`now()` })
            .where(eq(docImages.id, existing.id))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const others = live.filter((image) => image.id !== existing?.id).length;
        if (others >= docMaxImagesPerPublish) {
          return yield* new SpacePublishImagesTooMany();
        }
        yield* checkStorageTakes(tx, access.workspaceId, input.size);
        const id = crypto.randomUUID();
        const [created] = yield* tx
          .insert(docImages)
          .values({
            id,
            workspaceId: access.workspaceId,
            docId: null,
            publishDocId: docId,
            publishSlot: slot,
            uploaderUserId: access.userId,
            r2Key: docImageStoreKey(access.workspaceId, id),
            status: "storing",
            mimeType,
            size: input.size,
            width: input.width,
            height: input.height,
          })
          .returning(stagedColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Staging a publish image returned no row."));
        }
        return { kind: "store", docId, image: toStaged(created) } as const;
      }),
    );
  }).pipe(Effect.withSpan("stageSpacePublishImage"));

const toStaged = (row: {
  readonly id: string;
  readonly r2Key: string;
  readonly mimeType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}): StagedPublishImage => ({
  id: row.id,
  r2Key: row.r2Key,
  mimeType: row.mimeType,
  size: row.size,
  width: row.width,
  height: row.height,
});

/**
 * Marks the staged image `imageId` of the publish `docId` `ready` once its
 * bytes are stored: only the caller's own row, still `storing` and still
 * staged (not moved to a doc, not marked `removing` by a drop meanwhile).
 * Takes no role: it finishes the caller's own write. Answers 1 when it
 * marked it, else 0: the row was let go meanwhile, by a newer try of its
 * slot or by the publish finishing or being dropped.
 */
export const markStagedPublishImageReady = (
  access: SpaceAccess,
  docId: string,
  imageId: string,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(docId) || !uuidShape.test(imageId)) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(docImages)
      .set({ status: "ready" })
      .where(
        and(
          eq(docImages.id, imageId),
          eq(docImages.workspaceId, access.workspaceId),
          eq(docImages.publishDocId, docId),
          eq(docImages.uploaderUserId, access.userId),
          isNull(docImages.docId),
          eq(docImages.status, "storing"),
        ),
      )
      .returning({ id: docImages.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("markStagedPublishImageReady"));

/**
 * Marks the caller's own staged images `imageIds` of the publish `docId`
 * `removing`, when storing their bytes failed: no longer counted toward
 * the pool, their bytes swept. Takes no role. Answers how many.
 */
export const markStagedPublishImagesRemoving = (
  access: SpaceAccess,
  docId: string,
  imageIds: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = [...new Set(imageIds.filter((id) => uuidShape.test(id)))];
    if (!uuidShape.test(docId) || ids.length === 0) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`with locked as materialized (
              select id from ${docImages}
              where id = any(${uuidArray(ids)})
                and workspace_id = ${access.workspaceId}::uuid
                and publish_doc_id = ${docId}::uuid
                and uploader_user_id = ${access.userId}
                and doc_id is null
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
  }).pipe(Effect.withSpan("markStagedPublishImagesRemoving"));

/**
 * The ids of the ready images the caller staged for the publish `docId`,
 * sorted: what a seed may name. One statement.
 */
export const listStagedPublishImageIds = (
  access: SpaceAccess,
  docId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(docId)) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: docImages.id })
      .from(docImages)
      .where(
        and(
          eq(docImages.workspaceId, access.workspaceId),
          eq(docImages.publishDocId, docId),
          eq(docImages.uploaderUserId, access.userId),
          isNull(docImages.docId),
          eq(docImages.status, "ready"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id).toSorted();
  }).pipe(Effect.withSpan("listStagedPublishImageIds"));
