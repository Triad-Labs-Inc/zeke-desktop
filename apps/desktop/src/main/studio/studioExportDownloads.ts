import type { StudioDocumentExportResult } from "@zeke/shared/studioDocumentContracts";
import { sameStudioScope } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import type { StudioScope } from "@zeke/shared";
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

const scopeGone = {
  ok: false as const,
  error: "scope_mismatch" as const,
  message: "Active workspace changed. Please try again.",
};

/** How many recent exports "Show in Finder" can still find. */
const rememberedExports = 20;

export const makeStudioExportDownloads = (deps: {
  readonly exportDocument: (
    request: StudioExportDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  readonly directories: Pick<StudioDirectoriesService, "downloadsFolder" | "revealPath">;
  /** The workspace active now, or `null` when signed out. */
  readonly activeScope: Effect.Effect<StudioScope | null>;
}) => {
  // Export id to the file's path, oldest first.
  const saved = new Map<string, string>();

  const saveToDownloads = (
    request: StudioExportDocumentIpcRequest,
  ): Effect.Effect<StudioDocumentIpcAnswer<StudioSavedExport>> =>
    Effect.gen(function* () {
      // The workspace the export belongs to: a sign-out or a switch before the
      // file takes its name leaves nothing of it in Downloads.
      const scope = request.expectedScope ?? (yield* deps.activeScope);
      if (scope === null) {
        return scopeGone;
      }
      const stillActive = deps.activeScope.pipe(
        Effect.map((active) => sameStudioScope(active, scope)),
      );
      const exported = yield* deps.exportDocument({ ...request, expectedScope: scope });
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
      // Optional in the shared contract only for exports outside `prepareExport`, which always sets it.
      const isLatestVersion = data.isLatestVersion !== false;
      const name = safeDownloadName(
        defaultSaveFileNameFor(data.fileName, isLatestVersion ? undefined : data.versionNumber),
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
          stillWanted: () => Effect.runPromise(stillActive),
        }),
      );
      if (!written.ok && written.problem === "stopped") {
        return scopeGone;
      }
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
          versionNumber: data.versionNumber,
          isLatestVersion,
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
