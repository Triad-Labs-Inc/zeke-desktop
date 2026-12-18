import {
  detectFileKind,
  fileContentTypes,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMaxSlideImageBytes,
  type StudioScope,
  studioSlideImageRefusals,
} from "@zeke/shared";
import { Effect } from "effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StudioAnswer, StudioSlidesImageImport } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { importAttachmentsToLibrary } from "./studioFileImport.ts";
import type { StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import type { StudioProjection } from "./studioProjection.ts";

/**
 * A picture for a slide, from a file picker, a drop or a paste, copied into
 * the Studio library through the attachment import every other file takes.
 * Only PNG, JPEG, GIF and WebP up to the slide image limit are taken, judged
 * by the bytes themselves rather than the name.
 */

const refused = (message: string): StudioAnswer<never> => ({
  ok: false,
  error: "invalid_request",
  message,
});

/** The picture's name with the extension its bytes call for, so the library files it as what it is. */
const nameWithExtension = (name: string, extension: string): string => {
  const safe = sanitizeAttachmentName(name.length > 0 ? name : "picture");
  const stem = safe.replace(/\.[^.]*$/, "");
  return `${stem.length > 0 ? stem : "picture"}.${extension}`;
};

const extensionByKind = { png: "png", jpeg: "jpg", gif: "gif", webp: "webp" } as const;

export const importSlidesImageToLibrary = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly fileLock?: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
}): Effect.Effect<StudioAnswer<StudioSlidesImageImport>> =>
  Effect.gen(function* () {
    const { bytes } = args;
    if (bytes.byteLength > studioMaxSlideImageBytes) {
      return refused(studioSlideImageRefusals.tooLarge);
    }
    const kind = bytes.byteLength > 0 ? detectFileKind(bytes) : null;
    if (kind === null) {
      return refused(studioSlideImageRefusals.notAPicture);
    }
    const fileName = nameWithExtension(args.name, extensionByKind[kind]);
    // The import copies from a path, so the checked bytes are written to a
    // private folder of their own first and that folder is removed after.
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "zeke-slide-image-"))),
      (folder) =>
        Effect.gen(function* () {
          const sourcePath = path.join(folder, fileName);
          yield* Effect.tryPromise(() => writeFile(sourcePath, bytes, { mode: 0o600 }));
          const imported = yield* importAttachmentsToLibrary({
            store: args.store,
            directories: args.directories,
            scope: args.scope,
            chatId: null,
            filePaths: [sourcePath],
            ...(args.fileLock !== undefined ? { fileLock: args.fileLock } : {}),
            ...(args.projection !== undefined ? { projection: args.projection } : {}),
            ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
            ...(args.onVersionCommitted !== undefined
              ? { onVersionCommitted: args.onVersionCommitted }
              : {}),
          });
          if (!imported.ok) {
            return imported;
          }
          const record = imported.data[0];
          if (record === undefined) {
            return {
              ok: false as const,
              error: "storage_error" as const,
              message: "Could not add the picture to your Studio library.",
            };
          }
          const mimeType = fileContentTypes[kind];
          return {
            ok: true as const,
            data: {
              libraryFileId: record.file.fileId,
              name: record.file.displayName,
              mimeType,
              dataUrl: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
            },
          };
        }),
      (folder) =>
        Effect.promise(() => rm(folder, { recursive: true, force: true })).pipe(Effect.ignore),
    ).pipe(
      Effect.catch(() =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not add the picture to your Studio library.",
        }),
      ),
    );
  });
