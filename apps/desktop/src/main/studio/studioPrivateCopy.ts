import type { StudioScope } from "@zeke/shared";
import {
  defaultExtensionForDocumentKind,
  sanitizeDocumentFileStem,
  studioMaxDocumentTitleLength,
} from "@zeke/shared/studioDocumentContracts";
import { docImageMaxBytes, docMaxImagesPerPublish } from "@zeke/shared/docImageRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Layer } from "effect";
import {
  type PrivateCopyPicture,
  type StudioCopiedFrom,
  type StudioCopiedFromEntry,
  studioCopiedFromListLimit,
  type StudioPrivateCopyAnswer,
  type StudioPrivateCopyFailureReason,
  type StudioPrivateCopyRequest,
  studioPrivateCopyTextMaxLength,
} from "../../studioPrivateCopyIpc.ts";
import { studioPrivateCopyKindOf, studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { findSession } from "../accounts/accountSessions.ts";
import { readPictureBody } from "../pictureMemory/pictureMemory.ts";
import { ServerApi } from "../ServerApi.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { Studio, type StudioService } from "./Studio.ts";
import { studioStoreFailed } from "./studioCallParts.ts";
import { checkDocImage, type CheckedDocImage, type ImportedDocImages } from "./studioDocImages.ts";
import {
  cardPictureKey,
  convertForPrivateCopy,
  type FrozenCards,
  type ImportedPrivateCopyImage,
  privateCopyImageIds,
  type StudioPrivateCopyBody,
  type StudioPrivateCopyCardsInput,
  type StudioPrivateCopyConverters,
} from "./studioPrivateCopyConverters.ts";

/**
 * Taking a private copy of a Space document into Studio, the same way for
 * every kind (`studioPrivateCopyKinds.ts`, `studioPrivateCopyConverters.ts`):
 *
 * 1. The window's Yjs state is converted to a Studio body before Studio is
 *    touched; a state that does not read as its kind is refused here.
 * 2. A file name free in the active scope's library is picked from the
 *    document's title.
 * 3. The document is created through Studio's document ops, which
 *    calculate it with Studio's engine, stage it, and promote it into the
 *    library atomically (`promoteFileVersionToLibrary`): a failure leaves no
 *    file, row or staged copy behind, and a success is an ordinary Studio
 *    file, in the library list at once, that chats and agents can work on.
 * 4. Where it came from is recorded on the new file, on this computer only.
 *
 * A document with images (a kind whose converter collects some) has every
 * image it names downloaded from the server first, with the account's
 * session in this process, and each one checked by its bytes (PNG, JPEG,
 * GIF or WebP within `docImageRules.ts`); one that fails stops the copy
 * before Studio is touched. Then they are added to the library, all or
 * none (`importDocImages`), and the document names them as its assets. A
 * failure after that, the document's save included, removes every image
 * this copy added: nothing is left behind in Studio.
 *
 * A whiteboard's cards bring what they showed the person with them
 * (`request.cards`), read by the window as a member just before; a slide's
 * picture is added to the library with the document's own.
 *
 * Reading the images is the only call to the server from here, an ordinary
 * read by a member: the Space never learns a copy was taken.
 * Nothing here logs a title, a name or an id.
 */

/** The most image bytes one copy holds in memory while it downloads them. */
export const studioPrivateCopyMaxImageBytes = 256 * 1024 * 1024;

/** The most a window's state may hold: a Space document is at most `docMaxEncodedBytes`, plus unsent edits. */
export const studioPrivateCopyMaxStateBytes = 2 * docMaxEncodedBytes;

export interface StudioPrivateCopierDeps {
  readonly studio: Pick<
    StudioService,
    | "inActiveScope"
    | "createDocument"
    | "importDocImages"
    | "showImportedDocImages"
    | "purgeImportedDocImages"
  >;
  readonly store: Pick<
    StudioStoreService,
    "listActiveRelativePathsEndingWith" | "recordCopiedFrom" | "getCopiedFrom" | "listCopiedFrom"
  >;
  readonly now: () => Date;
  /** The session of `accountId`, which never leaves this process; needed for a document with images. */
  readonly tokenFor?: (
    accountId: string,
  ) => Effect.Effect<
    | { readonly found: true; readonly token: string }
    | { readonly found: false; readonly notice: string }
  >;
  /**
   * The bytes of one image of the Space document, at most
   * `docImageMaxBytes`, or `null` when the server has none or the read failed.
   */
  readonly readImage?: (
    token: string,
    workspaceId: string,
    docId: string,
    imageId: string,
  ) => Effect.Effect<Uint8Array | null>;
  /** Each kind's converter; the app's own when left out. */
  readonly converters?: StudioPrivateCopyConverters;
}

/** A request as it reaches main: what its cards hold is read when the copy is made. */
export type CheckedPrivateCopyRequest = Omit<StudioPrivateCopyRequest, "cards"> & {
  readonly cards?: {
    readonly cards: StudioPrivateCopyCardsInput;
    readonly pictures: ReadonlyArray<PrivateCopyPicture>;
  };
};

export interface StudioPrivateCopier {
  readonly take: (request: CheckedPrivateCopyRequest) => Effect.Effect<StudioPrivateCopyAnswer>;
  readonly copiedFrom: (
    fileId: string,
    expectedScope: StudioScope | undefined,
  ) => Effect.Effect<StudioCopiedFrom | null>;
  readonly listCopiedFrom: (
    expectedScope: StudioScope,
  ) => Effect.Effect<ReadonlyArray<StudioCopiedFromEntry>>;
}

const failed = (
  reason: StudioPrivateCopyFailureReason,
  message: string,
): StudioPrivateCopyAnswer => ({ status: "failed", reason, message });

/** The title the copy keeps: the document's, cut to Studio's limit. */
const copyTitleOf = (title: string) => {
  const trimmed = title.trim().slice(0, studioMaxDocumentTitleLength).trim();
  return trimmed === "" ? "Untitled" : trimmed;
};

/** `<stem><extension>`, or `<stem>-copy-<n><extension>` when a live file in the library has it. */
const pickFreeRelativePath = (
  store: StudioPrivateCopierDeps["store"],
  scope: StudioScope,
  stem: string,
  extension: string,
) =>
  Effect.gen(function* () {
    // Every candidate ends with the (ASCII) extension, so this reads every
    // live file it could collide with, however large the library.
    const paths = yield* store.listActiveRelativePathsEndingWith(scope, extension);
    const taken = new Set(paths.map((path) => path.toLowerCase()));
    const first = `${stem}${extension}`;
    if (!taken.has(first.toLowerCase())) {
      return first;
    }
    for (let n = 2; n <= 1_000; n += 1) {
      const candidate = `${stem}-copy-${n}${extension}`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${stem}-${Date.now()}${extension}`;
  });

/** One image of the Space document, downloaded and checked. */
interface DownloadedImage {
  readonly imageId: string;
  readonly bytes: Uint8Array;
  readonly checked: CheckedDocImage;
}

/** A step of {@link StudioPrivateCopier.take} that may stop the copy with its answer. */
type Step<A> =
  | { readonly done: true; readonly value: A }
  | { readonly done: false; readonly answer: StudioPrivateCopyAnswer };

const done = <A>(value: A): Step<A> => ({ done: true, value });
const stopped = <A = never>(answer: StudioPrivateCopyAnswer): Step<A> => ({ done: false, answer });

/** The body the copy saves, and the images it added to the library for it. */
interface ImportedCopy {
  readonly body: StudioPrivateCopyBody & { readonly ok: true };
  /** `null` for a document without images. */
  readonly images: ImportedDocImages | null;
}

export const makeStudioPrivateCopier = (deps: StudioPrivateCopierDeps): StudioPrivateCopier => {
  const { studio, store } = deps;

  /** Every image the document names, downloaded and checked before Studio is touched. */
  const downloadCopyImages = (
    request: CheckedPrivateCopyRequest,
    imageIds: ReadonlyArray<string>,
    noun: string,
  ): Effect.Effect<Step<ReadonlyArray<DownloadedImage>>> =>
    Effect.gen(function* () {
      if (imageIds.length === 0) {
        return done([]);
      }
      if (deps.tokenFor === undefined || deps.readImage === undefined) {
        return stopped(failed("failed", studioPrivateCopyNotices.imagesUnavailable));
      }
      const session = yield* deps.tokenFor(request.expectedScope.accountId);
      if (!session.found) {
        return stopped(failed("failed", session.notice));
      }
      const downloaded: Array<DownloadedImage> = [];
      let held = 0;
      for (const imageId of imageIds) {
        const bytes = yield* deps.readImage(
          session.token,
          request.expectedScope.workspaceId,
          request.docId,
          imageId,
        );
        const checked = bytes === null ? null : checkDocImage(bytes);
        if (bytes === null || checked === null) {
          yield* Effect.logWarning("An image of a Space document could not be downloaded.");
          return stopped(failed("failed", studioPrivateCopyNotices.imagesUnavailable));
        }
        held += bytes.byteLength;
        if (held > studioPrivateCopyMaxImageBytes) {
          return stopped(failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun)));
        }
        downloaded.push({ imageId, bytes, checked });
      }
      return done(downloaded);
    });

  /**
   * The images into the library, all or none, then the state converted to
   * a body that names them, for a document with at least one image. A body
   * that does not read removes the images again, in the scope they were
   * added in. The images are put in `added` as soon as they are in the
   * library, so a copy stopped from outside removes them too.
   */
  const importAndConvert = (
    request: CheckedPrivateCopyRequest,
    downloaded: ReadonlyArray<DownloadedImage>,
    noun: string,
    frozen: FrozenCards | null,
    added: { images: ImportedDocImages | null },
  ): Effect.Effect<Step<ImportedCopy>> =>
    Effect.gen(function* () {
      const notCopyable = Effect.as(
        Effect.logWarning("A Space document could not be read for a private copy."),
        stopped<ImportedCopy>(failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun))),
      );
      const imported = yield* studio.importDocImages({
        expectedScope: request.expectedScope,
        images: downloaded.map((image) => image.bytes),
      });
      if (!imported.ok) {
        yield* Effect.logWarning(
          `A private copy's images were not added to Studio: ${imported.error}`,
        );
        return stopped(failed("failed", studioPrivateCopyNotices.failed));
      }
      const images = imported.data;
      added.images = images;
      if (images.images.length !== downloaded.length) {
        yield* purgeImages(images);
        yield* Effect.logWarning("A private copy's images were not all added to Studio.");
        return stopped(failed("failed", studioPrivateCopyNotices.failed));
      }
      const importedImages = new Map<string, ImportedPrivateCopyImage>(
        downloaded.map((image, index) => [
          image.imageId,
          {
            assetId: crypto.randomUUID(),
            // Same length, checked above.
            libraryFileId: images.images[index]!.libraryFileId,
            ...image.checked,
          },
        ]),
      );
      const body = convertForPrivateCopy(
        request.docKind,
        request.state,
        importedImages,
        deps.converters,
        frozen,
      );
      if (!body.ok) {
        yield* purgeImages(images);
        return yield* notCopyable;
      }
      return done({ body, images });
    });

  /** Removes the images a copy added, in the scope they were added in, whichever is active now. */
  const purgeImages = (images: ImportedDocImages | null) =>
    images === null || images.images.length === 0
      ? Effect.void
      : studio.purgeImportedDocImages({
          scope: images.scope,
          fileIds: images.images.map((image) => image.libraryFileId),
        });

  const take = (request: CheckedPrivateCopyRequest): Effect.Effect<StudioPrivateCopyAnswer> =>
    Effect.gen(function* () {
      const noun = studioPrivateCopyKindOf(request.docKind)?.noun ?? "document";
      const notCopyable = failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      if (request.state.byteLength > studioPrivateCopyMaxStateBytes) {
        return notCopyable;
      }
      const imageIds = privateCopyImageIds(request.docKind, request.state, deps.converters);
      const frozen =
        request.cards === undefined ? null : { cards: request.cards.cards, copiedAt: deps.now() };
      const pictures = request.cards?.pictures ?? [];
      if (imageIds === null || imageIds.length + pictures.length > docMaxImagesPerPublish) {
        yield* Effect.logWarning("A Space document could not be read for a private copy.");
        return notCopyable;
      }
      const copyKind = studioPrivateCopyKindOf(request.docKind);
      if (copyKind === undefined) {
        return notCopyable;
      }
      // With no image, the body is read once, before Studio is touched.
      const bodyWithoutImages =
        imageIds.length + pictures.length === 0
          ? convertForPrivateCopy(
              request.docKind,
              request.state,
              new Map(),
              deps.converters,
              frozen,
            )
          : null;
      if (bodyWithoutImages !== null && !bodyWithoutImages.ok) {
        yield* Effect.logWarning("A Space document could not be read for a private copy.");
        return notCopyable;
      }

      const drawn = pictures.flatMap(({ id, bytes }) => {
        const checked = checkDocImage(bytes);
        return checked === null ? [] : [{ imageId: cardPictureKey(id), bytes, checked }];
      });
      if (drawn.length !== pictures.length) {
        return notCopyable;
      }
      const downloaded = yield* downloadCopyImages(request, imageIds, noun);
      if (!downloaded.done) {
        return downloaded.answer;
      }
      const studioKind = copyKind.studioKind;
      const title = copyTitleOf(request.copyTitle ?? request.title);

      const picked = yield* studio.inActiveScope(request.expectedScope, (scope) =>
        pickFreeRelativePath(
          store,
          scope,
          sanitizeDocumentFileStem(title),
          defaultExtensionForDocumentKind(studioKind),
        ).pipe(
          Effect.map((relativePath) => ({ ok: true as const, data: relativePath })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      );
      if (!picked.ok) {
        return picked === studioStoreFailed
          ? failed("failed", studioPrivateCopyNotices.failed)
          : failed("studio-unavailable", studioPrivateCopyNotices.studioUnavailable);
      }

      let saved = false;
      // What the copy added to the library, for the steps that stop it to remove.
      const added: { images: ImportedDocImages | null } = { images: null };
      const created = yield* Effect.gen(function* () {
        const prepared: Step<ImportedCopy> =
          bodyWithoutImages !== null && bodyWithoutImages.ok
            ? done({ body: bodyWithoutImages, images: null })
            : yield* importAndConvert(
                request,
                [...downloaded.value, ...drawn],
                noun,
                frozen,
                added,
              );
        if (!prepared.done) {
          return prepared;
        }
        const { body, images } = prepared.value;
        const answer = yield* studio.createDocument({
          expectedScope: request.expectedScope,
          kind: studioKind,
          title,
          relativePath: picked.data,
          initialBody: body.initialBody,
          ...(body.assets.length > 0 ? { initialAssets: body.assets } : {}),
        });
        if (!answer.ok) {
          yield* Effect.logWarning(`A private copy was not saved to Studio: ${answer.error}`);
          // Its images go, in the scope they were added in: the workspace
          // may have switched since, which is why this save failed.
          yield* purgeImages(images);
          return stopped(
            answer.error === "invalid_payload" || answer.error === "limit_exceeded"
              ? notCopyable
              : failed("failed", studioPrivateCopyNotices.failed),
          );
        }
        saved = true;
        return done(answer.data.file);
      }).pipe(
        // Stopped before the document was saved: its images go too.
        Effect.onInterrupt(() => (saved ? Effect.void : purgeImages(added.images))),
      );
      if (!created.done) {
        return created.answer;
      }
      const file = created.value;
      if (added.images !== null) {
        yield* studio.showImportedDocImages({
          expectedScope: request.expectedScope,
          fileIds: added.images.images.map((image) => image.libraryFileId),
        });
      }

      const recorded = yield* studio.inActiveScope(request.expectedScope, (scope) =>
        store
          .recordCopiedFrom(scope, {
            fileId: file.fileId,
            docId: request.docId,
            spaceId: request.spaceId,
            spaceName: request.spaceName,
            title: request.title.slice(0, studioPrivateCopyTextMaxLength),
            copiedAt: deps.now().toISOString(),
          })
          .pipe(
            Effect.as({ ok: true as const, data: null }),
            Effect.orElseSucceed(() => studioStoreFailed),
          ),
      );
      if (!recorded.ok) {
        // The copy is saved; only the note of where it came from is missing.
        yield* Effect.logWarning("Where a private copy came from could not be recorded.");
      }
      return { status: "saved", fileId: file.fileId, displayName: file.displayName } as const;
    });

  const copiedFrom = (fileId: string, expectedScope: StudioScope | undefined) =>
    studio
      .inActiveScope(expectedScope, (scope) =>
        store.getCopiedFrom(scope, fileId).pipe(
          Effect.map((from) => ({ ok: true as const, data: from })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      )
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : null)));

  const listCopiedFrom = (expectedScope: StudioScope) =>
    studio
      .inActiveScope(expectedScope, (scope) =>
        store.listCopiedFrom(scope, studioCopiedFromListLimit).pipe(
          Effect.map((entries) => ({ ok: true as const, data: entries })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      )
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : [])));

  return { take, copiedFrom, listCopiedFrom };
};

export class StudioPrivateCopy extends Context.Service<StudioPrivateCopy, StudioPrivateCopier>()(
  "@zeke/desktop/StudioPrivateCopy",
) {
  static readonly layer = Layer.effect(
    StudioPrivateCopy,
    Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      const accounts = yield* Accounts;
      const server = yield* ServerApi;
      return StudioPrivateCopy.of(
        makeStudioPrivateCopier({
          studio,
          store,
          now: () => new Date(),
          tokenFor: (accountId) =>
            Effect.map(findSession(accounts, accountId), (lookup) =>
              lookup.found
                ? ({ found: true, token: lookup.session.token } as const)
                : ({ found: false, notice: lookup.notice } as const),
            ),
          readImage: (token, workspaceId, docId, imageId) =>
            server.readDocImage(token, workspaceId, docId, imageId).pipe(
              Effect.flatMap((body) => readPictureBody(body, docImageMaxBytes)),
              Effect.map((bytes) => bytes ?? null),
              Effect.catch(() => Effect.succeed(null)),
            ),
        }),
      );
    }),
  );
}
