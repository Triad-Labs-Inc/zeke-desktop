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
  type StudioCopiedFrom,
  type StudioCopiedFromEntry,
  studioCopiedFromListLimit,
  type StudioPrivateCopyAnswer,
  type StudioPrivateCopyFailureReason,
  type StudioPrivateCopyRequest,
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
import { checkDocImage, type CheckedDocImage } from "./studioDocImages.ts";
import {
  convertForPrivateCopy,
  type ImportedPrivateCopyImage,
  privateCopyImageIds,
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
 * Reading the images is the only call to the server, an ordinary read by
 * a member: the Space never learns a copy was taken.
 * Nothing here logs a title, a name or an id.
 */

/** The most image bytes one copy holds in memory while it downloads them. */
export const studioPrivateCopyMaxImageBytes = 256 * 1024 * 1024;

/** The most a window's state may hold: a Space document is at most `docMaxEncodedBytes`, plus unsent edits. */
export const studioPrivateCopyMaxStateBytes = 2 * docMaxEncodedBytes;

export interface StudioPrivateCopierDeps {
  readonly studio: Pick<
    StudioService,
    "inActiveScope" | "createDocument" | "importDocImages" | "settleImportedDocImages"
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

export interface StudioPrivateCopier {
  readonly take: (request: StudioPrivateCopyRequest) => Effect.Effect<StudioPrivateCopyAnswer>;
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

export const makeStudioPrivateCopier = (deps: StudioPrivateCopierDeps): StudioPrivateCopier => {
  const { studio, store } = deps;

  const take = (request: StudioPrivateCopyRequest): Effect.Effect<StudioPrivateCopyAnswer> =>
    Effect.gen(function* () {
      const noun = studioPrivateCopyKindOf(request.docKind)?.noun ?? "document";
      if (request.state.byteLength > studioPrivateCopyMaxStateBytes) {
        return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      }
      const imageIds = privateCopyImageIds(request.docKind, request.state, deps.converters);
      // With no image, the body is read here, before Studio is touched; with
      // images, once they are in the library, and read here for its kind.
      const plain = convertForPrivateCopy(
        request.docKind,
        request.state,
        new Map(),
        deps.converters,
      );
      if (
        imageIds === null ||
        imageIds.length > docMaxImagesPerPublish ||
        (imageIds.length === 0 && !plain.ok)
      ) {
        yield* Effect.logWarning("A Space document could not be read for a private copy.");
        return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      }
      const copyKind = studioPrivateCopyKindOf(request.docKind);
      if (copyKind === undefined) {
        return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      }

      // Every image downloaded and checked before anything is added.
      const downloaded: Array<{
        readonly imageId: string;
        readonly bytes: Uint8Array;
        readonly checked: CheckedDocImage;
      }> = [];
      if (imageIds.length > 0) {
        if (deps.tokenFor === undefined || deps.readImage === undefined) {
          return failed("failed", studioPrivateCopyNotices.imagesUnavailable);
        }
        const session = yield* deps.tokenFor(request.expectedScope.accountId);
        if (!session.found) {
          return failed("failed", session.notice);
        }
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
            return failed("failed", studioPrivateCopyNotices.imagesUnavailable);
          }
          held += bytes.byteLength;
          if (held > studioPrivateCopyMaxImageBytes) {
            return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
          }
          downloaded.push({ imageId, bytes, checked });
        }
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

      // The images into the library, all or none; then the document names them.
      let importedFileIds: ReadonlyArray<string> = [];
      let converted = plain;
      if (downloaded.length > 0) {
        const imported = yield* studio.importDocImages({
          expectedScope: request.expectedScope,
          images: downloaded.map((image) => image.bytes),
        });
        if (!imported.ok) {
          yield* Effect.logWarning(
            `A private copy's images were not added to Studio: ${imported.error}`,
          );
          return failed("failed", studioPrivateCopyNotices.failed);
        }
        importedFileIds = imported.data.map((image) => image.libraryFileId);
        const importedImages = new Map<string, ImportedPrivateCopyImage>(
          downloaded.map((image, index) => [
            image.imageId,
            {
              assetId: crypto.randomUUID(),
              libraryFileId: imported.data[index]?.libraryFileId ?? "",
              ...image.checked,
            },
          ]),
        );
        converted = convertForPrivateCopy(
          request.docKind,
          request.state,
          importedImages,
          deps.converters,
        );
      }
      const settleImages = (keep: boolean) =>
        importedFileIds.length === 0
          ? Effect.void
          : studio
              .settleImportedDocImages({
                expectedScope: request.expectedScope,
                fileIds: importedFileIds,
                keep,
              })
              .pipe(Effect.asVoid);

      let saved = false;
      const created = yield* Effect.gen(function* () {
        if (!converted.ok) {
          yield* Effect.logWarning("A Space document could not be read for a private copy.");
          return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
        }
        const answer = yield* studio.createDocument({
          expectedScope: request.expectedScope,
          kind: studioKind,
          title,
          relativePath: picked.data,
          initialBody: converted.initialBody,
          ...(converted.assets.length > 0 ? { initialAssets: converted.assets } : {}),
        });
        if (!answer.ok) {
          yield* Effect.logWarning(`A private copy was not saved to Studio: ${answer.error}`);
          return answer.error === "invalid_payload" || answer.error === "limit_exceeded"
            ? failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun))
            : failed("failed", studioPrivateCopyNotices.failed);
        }
        saved = true;
        return answer.data.file;
      }).pipe(
        // Stopped before the document was saved: its images go too.
        Effect.onInterrupt(() => (saved ? Effect.void : settleImages(false))),
      );
      if (!saved || "status" in created) {
        yield* settleImages(false);
        return "status" in created ? created : failed("failed", studioPrivateCopyNotices.failed);
      }
      yield* settleImages(true);
      const file = created;

      const recorded = yield* studio.inActiveScope(request.expectedScope, (scope) =>
        store
          .recordCopiedFrom(scope, {
            fileId: file.fileId,
            docId: request.docId,
            spaceId: request.spaceId,
            spaceName: request.spaceName,
            title: request.title.slice(0, 1_000),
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
