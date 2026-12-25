import { Effect, ManagedRuntime } from "effect";
import { createHash } from "node:crypto";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";
import type { TempLibrary, TempLibraryModule } from "./studioTempLibraryTypes.ts";

const versionsDir = (fileId: string) =>
  StudioDirectories.pipe(
    Effect.map((directories) => directories.libraryFilePaths(scopeA, fileId).versionsDir),
  );

/** Main's own Studio over a real store and files in temporary folders, for a window test to call. */
export const openTempLibrary: TempLibraryModule["openTempLibrary"] = async () => {
  const harness = makeStudioHarness();
  const runtime = ManagedRuntime.make(harness.layer);
  const handlers = await runtime.runPromise(makeStudioIpcHandlers);

  const library: TempLibrary = {
    add: (name, bytes) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const filePath = path.join(makeTempDir("zeke-card-pictures-"), name);
          writeFileSync(filePath, bytes);
          const studio = yield* Studio;
          const added = yield* studio.importAttachments({ chatId: null, filePaths: [filePath] });
          const fileId = added.ok ? added.data[0]?.fileId : undefined;
          return fileId ?? (yield* Effect.die(new Error(`${name} was not imported`)));
        }),
      ),
    addSecondVersion: (fileId, bytes) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const name = "second";
          writeFileSync(path.join(yield* versionsDir(fileId), name), bytes);
          const store = yield* StudioStore;
          yield* store.recordLibraryFileVersion(scopeA, {
            fileId,
            versionNumber: 2,
            snapshotPath: `library/${fileId}/versions/${name}`,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            sizeBytes: bytes.byteLength,
          });
        }),
      ),
    loseVersions: (fileId) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const directory = yield* versionsDir(fileId);
          for (const name of readdirSync(directory)) {
            rmSync(path.join(directory, name), { force: true });
          }
        }),
      ),
    openWorkspace: (which) => {
      const { accountId, workspaceId } = which === "a" ? scopeA : scopeB;
      return runtime.runPromise(harness.selectWorkspace(accountId, workspaceId));
    },
    // Copied both ways, as Electron does between the window and main.
    read: (request) =>
      runtime
        .runPromise(
          handlers[StudioIpcChannel.readStudioLibraryFilePreview](structuredClone(request)),
        )
        .then((answer) => structuredClone(answer)),
    close: async () => {
      await runtime.dispose();
      cleanupTempDirs();
    },
  };
  return library;
};
