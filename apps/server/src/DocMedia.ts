import {
  attachDocLinkPreview,
  cloneDocImagesForCopy,
  copyDocLinkPreviews,
  createDocImage,
  type Database,
  deleteRemovedDocImages,
  type DocAccess,
  type DocFormatRaised,
  type DocImageCreated,
  type DocImageRow,
  type DocLinkPreviewAttached,
  type DocLinkPreviewPage,
  findDocImage,
  findDocLinkPreviewPage,
  findPublicDocImage,
  findPublicDocLinkPreviewPage,
  listDocLinkPreviewPages,
  listPublicDocLinkPreviewPages,
  listRemovingDocImages,
  listStagedPublishImageIds,
  markDocImageReady,
  markDocImagesReady,
  markDocImagesRemoving,
  markOrphanDocImagesRemoving,
  markStaleStoringDocImagesRemoving,
  markStagedPublishImageReady,
  markStagedPublishImagesRemoving,
  type SpaceAccess,
  stageSpacePublishImage,
} from "@zeke/db";
import {
  type DocActionNotAllowed,
  DocImageNotFound,
  type DocLinkPreview,
  DocLinkPreviewNotFound,
  type DocNotFound,
  InvalidWorkspaceRequest,
  type SpaceActionNotAllowed,
  type SpaceNotFound,
  StoragePoolFull,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import type { LinkPreviewPicture } from "@zeke/shared/linkPreviewRules";
import {
  docImageContentTypeOf,
  docImageKindOf,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageMaxSide,
  docMaxImagesPerPublish,
  isDocImageSize,
} from "@zeke/shared/docImageRules";
import { docMaxLinkPreviewsPerDoc } from "@zeke/shared/docLinkPreviewRules";
import { canEditWithDocRole, type DocKind } from "@zeke/shared/docRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { storagePoolFullSentence } from "@zeke/shared/storagePool";
import { Context, Effect, Option } from "effect";
import { docActionNotAllowed, docNotFound } from "./Docs.ts";
import { publishRequestReused, spaceActionNotAllowed, spaceNotFound } from "./Spaces.ts";
import { type FileStore, storeMaxKeysPerRemove } from "./FileStore.ts";
import { readAtMost } from "./files/fileBodies.ts";
import type { SweepBudget } from "./sweepBudget.ts";
import { databaseFailures, memberFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * A doc's images and its list of link previews, for the routes in
 * `docImageRoutes.ts`, `docLinkPreviewRoutes.ts`, `docVersionRoutes.ts`
 * and `publicDocPage.ts`, after `Docs.accessOf` (or with a public link's
 * token alone), and the images' hourly sweep. The rules are `@zeke/db`'s
 * `docImages.ts` and `docLinkPreviews.ts`; reading a preview's page is
 * `LinkPreviews`'.
 *
 * An image's bytes go to the message files' store (`FileStore`) under the
 * row's `r2Key`, row first (`storing`, served to nobody), then the row
 * turns `ready` (`markDocImageReady`). Any failure after the row, a defect
 * or a request cut off included, turns it `removing`
 * (`markDocImagesRemoving`), so no stored byte is ever without a row, and
 * the sweep deletes whatever was stored; a row whose undo failed too is
 * left `storing`, and the sweep marks it after `docImageStoringMinutes`.
 * Its kind and size are read from
 * its bytes, never from the request: PNG, JPEG, GIF or WebP only, so the
 * server never stores or serves markup.
 *
 * Nothing here logs an id, a key, a link or a byte: fixed sentences only.
 */

/** A store that cannot be reached: the usual 503 body. */
export const docImageStoreUnavailable = new WorkspacesUnavailable({
  message: "Images cannot be stored or read right now. Try again in a moment.",
});

/**
 * A staged image let go before its stored bytes were marked: a newer try of
 * its slot replaced it, or its publish finished or was dropped meanwhile.
 * Unlike {@link docImageStoreUnavailable} it never drops the publish, which
 * may hold the newer try's image; a retry finds that image, or the finished
 * publish. The sweep deletes the bytes stored here.
 */
export const publishImageLetGo = new WorkspacesUnavailable({
  message: "This image could not be staged. Try again in a moment.",
});

/** The one answer for an image that is not one of this doc's. */
export const docImageNotFound = new DocImageNotFound({ message: "This image does not exist." });

/** The one answer for a page this doc does not list, or a picture it does not have. */
export const docLinkPreviewNotFound = new DocLinkPreviewNotFound({
  message: "This link preview does not exist.",
});

/** What can be wrong with an image's bytes. */
export type DocImageProblem = "too-large" | "not-an-image" | "too-many-pixels";

const imageRefusalSentences: Record<DocImageProblem, string> = {
  "too-large": `An image can be at most ${docImageMaxBytes / (1024 * 1024)} MB.`,
  "not-an-image": "Add a PNG, JPEG, GIF or WebP image.",
  "too-many-pixels": `An image can be at most ${docImageMaxPixels / 1_000_000} megapixels, and ${docImageMaxSide} pixels on a side.`,
};

/** The refusal of an image, by what is wrong with it. */
export const docImageRefusalOf = (problem: DocImageProblem) =>
  new InvalidWorkspaceRequest({ message: imageRefusalSentences[problem] });

const publishImagesTooMany = new InvalidWorkspaceRequest({
  message: `A document can be published with at most ${docMaxImagesPerPublish} images.`,
});

/** What {@link DocMedia.stagePublishImage} did. */
export type PublishImageStaged =
  { readonly kind: "staged"; readonly imageId: string } | { readonly kind: "finished" };

const linkPreviewLimitReached = new InvalidWorkspaceRequest({
  message: `This doc already has ${docMaxLinkPreviewsPerDoc} link previews, the most a doc can have.`,
});

const storageFull = ({ workspaceName }: { readonly workspaceName: string }) =>
  Effect.fail(new StoragePoolFull({ message: storagePoolFullSentence(workspaceName) }));

const noDocAccess = { NoDocAccess: () => Effect.fail(docNotFound) };

const roleNotAllowed = { DocRoleNotAllowed: () => Effect.fail(docActionNotAllowed) };

type Unavailable = WorkspaceNotFound | WorkspacesUnavailable;

/** An image's row with its bytes, streamed from the store. */
export interface DocImageBytes {
  readonly image: DocImageRow;
  readonly body: ReadableStream<Uint8Array>;
}

/** What {@link DocMedia.copyImages} did: the new id of each image copied, and the target's format now. */
export interface DocImagesCopied {
  readonly imageIds: ReadonlyMap<string, string>;
  readonly formatVersion: number;
  readonly formatVersionUpgraded: boolean;
}

/**
 * What a doc takes of an image's bytes, read from the bytes themselves:
 * PNG, JPEG, GIF or WebP within `docImageRules.ts`, refused otherwise.
 */
const readImageBytes = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    if (bytes.length > docImageMaxBytes) {
      return yield* docImageRefusalOf("too-large");
    }
    const kind = docImageKindOf(bytes);
    if (kind === null) {
      return yield* docImageRefusalOf("not-an-image");
    }
    const size = imageSizeOf(bytes);
    if (size === null || !isDocImageSize(bytes.length, size.width, size.height)) {
      return yield* docImageRefusalOf(size === null ? "not-an-image" : "too-many-pixels");
    }
    return {
      mimeType: docImageContentTypeOf(kind),
      size: bytes.length,
      width: size.width,
      height: size.height,
    };
  });

/** How many images one run of the sweep looks at, for each of its steps. */
const sweepBatch = 200;

export class DocMedia extends Context.Service<
  DocMedia,
  {
    /**
     * Adds an image from `bytes` to the doc `access` names: its kind and
     * size are read from the bytes first, then the row (editors only, the
     * workspace's pool checked, the doc's format raised), then the bytes,
     * then the row turns `ready`. A doc deleted meanwhile answers 404.
     */
    readonly addImage: (
      access: DocAccess,
      bytes: Uint8Array,
    ) => Effect.Effect<
      DocImageCreated,
      InvalidWorkspaceRequest | DocActionNotAllowed | StoragePoolFull | DocNotFound | Unavailable
    >;

    /**
     * Stages an image from `bytes` for the publish of `requestId` into the
     * Space `access` names (`spacePublishImages.ts` in `@zeke/db`): its
     * kind and size read from the bytes, then the row (editors only, the
     * pool checked), then the bytes, then the row turns `ready`. A slot
     * already stored answers its image; a publish already finished stores
     * nothing.
     */
    readonly stagePublishImage: (
      access: SpaceAccess,
      input: { readonly requestId: string; readonly kind: DocKind; readonly slot: string },
      bytes: Uint8Array,
    ) => Effect.Effect<
      PublishImageStaged,
      | InvalidWorkspaceRequest
      | SpaceActionNotAllowed
      | SpaceNotFound
      | StoragePoolFull
      | Unavailable
    >;

    /** The ready images the person staged for the pending publish `docId`, sorted. */
    readonly stagedPublishImageIds: (
      access: SpaceAccess,
      docId: string,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /** A ready image of the doc, with its bytes, for anyone who may open it. */
    readonly image: (
      access: DocAccess,
      rawImageId: string,
    ) => Effect.Effect<DocImageBytes, DocImageNotFound | WorkspacesUnavailable>;

    /** A ready image of the doc whose public link `token` is, or `null` for anything else. */
    readonly publicImage: (
      token: string,
      rawImageId: string,
    ) => Effect.Effect<DocImageBytes | null, WorkspacesUnavailable>;

    /**
     * Copies the images `imageIds` of the doc `source` names into the doc
     * `target` names (a version opened as a new doc): new rows, then the
     * bytes, then the rows turn `ready`. When a copy of the bytes fails,
     * every new row turns `removing` and this fails with 503, so no half
     * copy is used.
     */
    readonly copyImages: (
      source: DocAccess,
      target: DocAccess,
      imageIds: ReadonlyArray<string>,
    ) => Effect.Effect<
      DocImagesCopied,
      DocActionNotAllowed | StoragePoolFull | DocNotFound | Unavailable
    >;

    /**
     * Lists on the doc `target` names the pages of `urls` the doc `source`
     * names lists (a version opened as a new doc), so its cards still
     * show; answers the target's format now. Never fails: a failure is
     * logged and lists nothing, and the copy's blocks show plain links.
     */
    readonly copyLinkPreviews: (
      source: DocAccess,
      target: DocAccess,
      urls: ReadonlyArray<string>,
    ) => Effect.Effect<DocFormatRaised>;

    /** Lists the workspace's page of `url` on the doc; editors only. */
    readonly attachLinkPreview: (
      access: DocAccess,
      url: string,
    ) => Effect.Effect<
      DocLinkPreviewAttached,
      | DocLinkPreviewNotFound
      | InvalidWorkspaceRequest
      | DocActionNotAllowed
      | DocNotFound
      | Unavailable
    >;

    /** A page the doc lists, for anyone who may open it. */
    readonly linkPreviewPage: (
      access: DocAccess,
      rawPageId: string,
    ) => Effect.Effect<DocLinkPreviewPage, DocLinkPreviewNotFound | WorkspacesUnavailable>;

    /**
     * Every page the doc lists, for anyone who may open it (viewers too);
     * empty while the workspace shows no link previews.
     */
    readonly linkPreviewPages: (
      access: DocAccess,
    ) => Effect.Effect<ReadonlyArray<DocLinkPreviewPage>, WorkspacesUnavailable>;

    /** A page the doc whose public link `token` is lists, or `null` for anything else. */
    readonly publicLinkPreviewPage: (
      token: string,
      rawPageId: string,
    ) => Effect.Effect<DocLinkPreviewPage | null, WorkspacesUnavailable>;

    /** Every page the doc whose public link `token` is lists. */
    readonly publicLinkPreviewPages: (
      token: string,
    ) => Effect.Effect<ReadonlyArray<DocLinkPreviewPage>, WorkspacesUnavailable>;

    /**
     * The hourly sweep: images left `storing` too long, and images left
     * `ready` with no doc, turn `removing`; then the bytes of images
     * `removing` for longer than `docImageRemovalGraceMinutes` are deleted (one store call per
     * `storeMaxKeysPerRemove` keys, within the run's `budget`), then their
     * rows. Never fails; a failure is logged and waits for the next run.
     */
    readonly sweep: (budget: SweepBudget) => Effect.Effect<void>;
  }
>()("@zeke/server/DocMedia") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = DocMedia.of({
    addImage: () => Effect.fail(workspacesUnavailable),
    stagePublishImage: () => Effect.fail(workspacesUnavailable),
    stagedPublishImageIds: () => Effect.fail(workspacesUnavailable),
    image: () => Effect.fail(workspacesUnavailable),
    publicImage: () => Effect.fail(workspacesUnavailable),
    copyImages: () => Effect.fail(workspacesUnavailable),
    copyLinkPreviews: (_source, target) =>
      Effect.succeed({ formatVersion: target.formatVersion, formatVersionUpgraded: false }),
    attachLinkPreview: () => Effect.fail(workspacesUnavailable),
    linkPreviewPage: () => Effect.fail(workspacesUnavailable),
    linkPreviewPages: () => Effect.fail(workspacesUnavailable),
    publicLinkPreviewPage: () => Effect.fail(workspacesUnavailable),
    publicLinkPreviewPages: () => Effect.fail(workspacesUnavailable),
    sweep: () => Effect.void,
  });

  /**
   * For a server with a database, over the message files' store.
   * `sweepOnly` keeps a test's sweep to its own workspaces.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    store: FileStore["Service"],
    options: { readonly sweepOnly?: ReadonlyArray<string> } = {},
  ) => {
    const run = runOn(database);
    const only = options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly };

    /** The bytes of `image`, or `None` (logged) when the store has none under its key. */
    const bytesOf = (image: DocImageRow) =>
      Effect.gen(function* () {
        const body = yield* store
          .read(image.r2Key, undefined)
          .pipe(
            Effect.catchTag("FileStoreUnavailable", () => Effect.fail(docImageStoreUnavailable)),
          );
        if (Option.isNone(body)) {
          yield* Effect.logWarning("A doc image's row named bytes the store did not have.");
        }
        return Option.map(body, (value): DocImageBytes => ({ image, body: value }));
      });

    /**
     * Turns the caller's own new rows `removing` after their bytes failed;
     * never fails. Rows it cannot mark stay `storing` for the sweep.
     */
    const undoImages = (access: DocAccess, imageIds: ReadonlyArray<string>) =>
      run(markDocImagesRemoving(access, imageIds)).pipe(
        Effect.catch(() =>
          Effect.logWarning("Doc images whose bytes failed could not be marked; the sweep will."),
        ),
      );

    /** Copies the bytes of one image under its clone's key; whether it did. */
    const copyBytes = (clone: {
      readonly sourceR2Key: string;
      readonly targetR2Key: string;
      readonly size: number;
    }) =>
      Effect.gen(function* () {
        const body = yield* store.read(clone.sourceR2Key, undefined);
        if (Option.isNone(body)) {
          return false;
        }
        const bytes = yield* readAtMost(body.value, clone.size);
        if (Option.isNone(bytes) || bytes.value.length !== clone.size) {
          return false;
        }
        yield* store.put(clone.targetR2Key, bytes.value);
        return true;
      }).pipe(Effect.orElseSucceed(() => false));

    return DocMedia.of({
      addImage: (access, bytes) =>
        Effect.gen(function* () {
          if (!canEditWithDocRole(access.docRole)) {
            return yield* docActionNotAllowed;
          }
          const read = yield* readImageBytes(bytes);
          // The row first: nothing is ever stored without a row naming it.
          const created = yield* run(createDocImage(access, read)).pipe(
            Effect.catchTags({
              ...memberFailures,
              ...noDocAccess,
              ...roleNotAllowed,
              StoragePoolFull: storageFull,
              DocImageNotValid: () => Effect.fail(docImageRefusalOf("too-many-pixels")),
            }),
          );
          return yield* Effect.gen(function* () {
            yield* store
              .put(created.image.r2Key, bytes)
              .pipe(Effect.mapError(() => docImageStoreUnavailable));
            const marked = yield* run(markDocImageReady(access, created.image.id)).pipe(
              Effect.catchTags(databaseFailures),
            );
            // The doc was deleted while the bytes were stored: its deletion
            // marked the row `removing`, and the sweep deletes the bytes.
            return marked === 1 ? created : yield* docNotFound;
          }).pipe(Effect.onError(() => undoImages(access, [created.image.id])));
        }),

      stagePublishImage: (access, input, bytes) =>
        Effect.gen(function* () {
          if (!canEditWithDocRole(access.spaceRole)) {
            return yield* spaceActionNotAllowed;
          }
          const read = yield* readImageBytes(bytes);
          const staging = yield* run(stageSpacePublishImage(access, { ...input, ...read })).pipe(
            Effect.catchTags({
              ...memberFailures,
              NoSpaceAccess: () => Effect.fail(spaceNotFound),
              SpaceRoleNotAllowed: () => Effect.fail(spaceActionNotAllowed),
              SpacePublishRequestReused: () => Effect.fail(publishRequestReused),
              SpacePublishImagesTooMany: () => Effect.fail(publishImagesTooMany),
              StoragePoolFull: storageFull,
              DocImageNotValid: () => Effect.fail(docImageRefusalOf("too-many-pixels")),
            }),
          );
          if (staging.kind === "finished") {
            return { kind: "finished" } as const;
          }
          const staged = { kind: "staged", imageId: staging.image.id } as const;
          if (staging.kind === "stored") {
            return staged;
          }
          const { docId, image } = staging;
          return yield* Effect.gen(function* () {
            yield* store
              .put(image.r2Key, bytes)
              .pipe(Effect.mapError(() => docImageStoreUnavailable));
            const marked = yield* run(markStagedPublishImageReady(access, docId, image.id)).pipe(
              Effect.catchTags(databaseFailures),
            );
            return marked === 1 ? staged : yield* publishImageLetGo;
          }).pipe(
            Effect.onError(() =>
              run(markStagedPublishImagesRemoving(access, docId, [image.id])).pipe(
                Effect.catch(() =>
                  Effect.logWarning(
                    "A staged image whose bytes failed could not be marked; the sweep will.",
                  ),
                ),
              ),
            ),
          );
        }),

      stagedPublishImageIds: (access, docId) =>
        run(listStagedPublishImageIds(access, docId)).pipe(Effect.catchTags(databaseFailures)),

      image: (access, rawImageId) =>
        Effect.gen(function* () {
          const image = yield* run(findDocImage(access, rawImageId)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              DocImageNotFound: () => Effect.fail(docImageNotFound),
            }),
          );
          const found = yield* bytesOf(image);
          return Option.isNone(found) ? yield* docImageNotFound : found.value;
        }),

      publicImage: (token, rawImageId) =>
        Effect.gen(function* () {
          const image = yield* run(findPublicDocImage(token, rawImageId)).pipe(
            Effect.catchTags(databaseFailures),
          );
          return image === null ? null : Option.getOrNull(yield* bytesOf(image));
        }),

      copyImages: (source, target, imageIds) =>
        Effect.gen(function* () {
          const cloned = yield* run(cloneDocImagesForCopy(source, target, imageIds)).pipe(
            Effect.catchTags({
              ...memberFailures,
              ...noDocAccess,
              ...roleNotAllowed,
              StoragePoolFull: storageFull,
            }),
          );
          const targetIds = cloned.clones.map((clone) => clone.targetImageId);
          return yield* Effect.gen(function* () {
            // One at a time: each holds up to `docImageMaxBytes` in memory.
            for (const clone of cloned.clones) {
              if (!(yield* copyBytes(clone))) {
                return yield* docImageStoreUnavailable;
              }
            }
            const marked = yield* run(markDocImagesReady(target, targetIds)).pipe(
              Effect.catchTags(databaseFailures),
            );
            if (marked !== targetIds.length) {
              return yield* docNotFound;
            }
            return {
              imageIds: new Map(
                cloned.clones.map((clone) => [clone.sourceImageId, clone.targetImageId]),
              ),
              formatVersion: cloned.formatVersion,
              formatVersionUpgraded: cloned.formatVersionUpgraded,
            };
          }).pipe(Effect.onError(() => undoImages(target, targetIds)));
        }),

      copyLinkPreviews: (source, target, urls) =>
        run(copyDocLinkPreviews(source, target, urls)).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("A version copy's link previews could not be listed.").pipe(
              Effect.as({ formatVersion: target.formatVersion, formatVersionUpgraded: false }),
            ),
          ),
        ),

      attachLinkPreview: (access, url) =>
        run(attachDocLinkPreview(access, url)).pipe(
          Effect.catchTags({
            ...memberFailures,
            ...noDocAccess,
            ...roleNotAllowed,
            DocLinkPreviewNotFound: () => Effect.fail(docLinkPreviewNotFound),
            DocLinkPreviewLimitReached: () => Effect.fail(linkPreviewLimitReached),
          }),
        ),

      linkPreviewPage: (access, rawPageId) =>
        run(findDocLinkPreviewPage(access, rawPageId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            DocLinkPreviewNotFound: () => Effect.fail(docLinkPreviewNotFound),
          }),
        ),

      linkPreviewPages: (access) =>
        run(listDocLinkPreviewPages(access)).pipe(Effect.catchTags(databaseFailures)),

      publicLinkPreviewPage: (token, rawPageId) =>
        run(findPublicDocLinkPreviewPage(token, rawPageId)).pipe(
          Effect.catchTags(databaseFailures),
        ),

      publicLinkPreviewPages: (token) =>
        run(listPublicDocLinkPreviewPages(token)).pipe(Effect.catchTags(databaseFailures)),

      sweep: (budget) =>
        Effect.gen(function* () {
          const stale = yield* run(
            markStaleStoringDocImagesRemoving({ limit: sweepBatch, ...only }),
          );
          const orphans = yield* run(markOrphanDocImagesRemoving({ limit: sweepBatch, ...only }));
          const removing = yield* run(listRemovingDocImages({ limit: sweepBatch, ...only }));
          let deleted = 0;
          for (let at = 0; at < removing.length; at += storeMaxKeysPerRemove) {
            if (budget.left() < 1) {
              break;
            }
            const chunk = removing.slice(at, at + storeMaxKeysPerRemove);
            budget.spend(1);
            const removed = yield* store.remove(chunk.map((image) => image.r2Key)).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (removed) {
              deleted += yield* run(deleteRemovedDocImages(chunk.map((image) => image.imageId)));
            }
          }
          yield* Effect.logInfo("Swept doc images.").pipe(
            Effect.annotateLogs({ stale, orphans, removing: removing.length, deleted }),
          );
        }).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("The doc images sweep failed; the next run goes on."),
          ),
        ),
    });
  };
}

/**
 * A listed page as the apps get it: its texts, whether its pictures can
 * be tried, never the pictures' addresses on the other site.
 */
export const toDocLinkPreview = (page: DocLinkPreviewPage): DocLinkPreview => ({
  pageId: page.id,
  url: page.url,
  state: page.state,
  ...(page.siteName === null ? {} : { siteName: page.siteName }),
  ...(page.title === null ? {} : { title: page.title }),
  ...(page.description === null ? {} : { description: page.description }),
  hasImage: page.state === "ready" && page.imageUrl !== null,
  hasIcon: page.state === "ready" && page.iconUrl !== null,
  ...(page.imageWidth === null || page.imageHeight === null
    ? {}
    : { imageWidth: page.imageWidth, imageHeight: page.imageHeight }),
});

/** The address on the other site of a listed page's picture, when it is ready to try. */
export const pictureAddressOf = (page: DocLinkPreviewPage, picture: LinkPreviewPicture) =>
  page.state !== "ready" ? null : picture === "image" ? page.imageUrl : page.iconUrl;
