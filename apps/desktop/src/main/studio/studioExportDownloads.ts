import type { StudioDocumentExportResult } from "@zeke/shared/studioDocumentContracts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import type {
  StudioDocumentIpcAnswer,
  StudioExportDocumentIpcRequest,
  StudioSavedExport,
} from "../../studioIpc.ts";
import { writeDownload } from "../messageFiles/downloadFiles.ts";
import { safeDownloadName } from "../messageFiles/messageFileLists.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { defaultSaveFileNameFor } from "./studioPreviewReader.ts";

/**
 * Export straight to the Downloads folder, as the Slides editor's ⋯ menu
 * does: never over a file already there ("name (1).pdf" and on), written
 * whole or not at all, as a message file's download is. The page never
 * learns where: it gets an export id, and "Show in Finder" names that id.
 */

/** How many recent exports "Show in Finder" can still find. */
const rememberedExports = 20;

export const makeStudioExportDownloads = (deps: {
  readonly exportDocument: (
    request: StudioExportDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  /** The file's newest version number, or `null` when it cannot be read. */
  readonly latestVersionNumber: (
    request: StudioExportDocumentIpcRequest,
  ) => Effect.Effect<number | null>;
  readonly directories: StudioDirectoriesService;
}) => {
  // Export id to the file's path, oldest first.
  const saved = new Map<string, string>();

  const saveToDownloads = (
    request: StudioExportDocumentIpcRequest,
  ): Effect.Effect<StudioDocumentIpcAnswer<StudioSavedExport>> =>
    Effect.gen(function* () {
      const exported = yield* deps.exportDocument(request);
      if (!exported.ok) {
        return exported;
      }
      const folder = yield* deps.directories.downloadsFolder;
      if (folder === undefined) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not find your Downloads folder.",
        };
      }
      const { data } = exported;
      const bytes =
        data.encoding === "base64" && data.contentBase64 !== undefined
          ? Buffer.from(data.contentBase64, "base64")
          : Buffer.from(data.contentUtf8 ?? "", "utf8");
      // An older version's file says which version it is, as Save a copy's does.
      const latest = yield* deps.latestVersionNumber(request);
      const older = latest !== null && data.versionNumber < latest;
      const name = safeDownloadName(
        defaultSaveFileNameFor(data.fileName, older ? data.versionNumber : undefined),
      );
      const written = yield* Effect.promise(() =>
        writeDownload({
          folder,
          name,
          size: bytes.byteLength,
          body: new Blob([bytes]).stream(),
          progress: () => undefined,
          // Made here from the person's own deck: nothing to mark as downloaded.
          beforePlacing: async () => undefined,
        }),
      );
      if (!written.ok) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not save the export to your Downloads folder.",
        };
      }
      const exportId = randomUUID();
      saved.set(exportId, written.path);
      for (const oldest of saved.keys()) {
        if (saved.size <= rememberedExports) {
          break;
        }
        saved.delete(oldest);
      }
      return {
        ok: true as const,
        data: {
          exportId,
          fileName: path.basename(written.path),
          folderName: "Downloads",
          ...(data.warnings !== undefined && data.warnings.length > 0
            ? { warnings: data.warnings }
            : {}),
        },
      };
    });

  /** Shows a recent export in Finder; false when it is not one of them. */
  const showExport = (exportId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const filePath = saved.get(exportId);
      if (filePath === undefined) {
        return false;
      }
      yield* deps.directories.revealPath(filePath);
      return true;
    });

  return { saveToDownloads, showExport };
};
