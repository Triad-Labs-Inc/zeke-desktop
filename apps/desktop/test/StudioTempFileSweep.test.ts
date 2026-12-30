import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, writeFileSync } from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import { cleanupStaleTempFiles } from "../src/studio/fsHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { countCalls, makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/** A thread with one file saved to the library, as a run's end leaves it. */
const makeThread = Effect.gen(function* () {
  const studio = yield* Studio;
  const store = yield* StudioStore;
  const directories = yield* StudioDirectories;
  const created = yield* studio.createChat({ title: "Sweep", expectedScope: scopeA });
  if (!created.ok) throw new Error(created.message);
  const { chatId } = created.data;
  const { workDir } = yield* directories.ensureChatWorkDir(scopeA, chatId);
  writeFileSync(path.join(workDir, "saved.md"), "Saved");
  const recover = recoverInterruptedScopeStorage(store, directories, scopeA);
  yield* recover;
  const [file] = yield* store.listLibraryFiles(scopeA);
  const { currentDir } = directories.libraryFilePaths(scopeA, file!.fileId);
  return { chatId, workDir, currentDir, scopeDir: directories.scopeDir(scopeA), recover };
});

describe("Studio's sweep of files a crash left half written", () => {
  it.live("removes Studio's own wherever it writes them, and never a person's file", () =>
    Effect.gen(function* () {
      const { chatId, workDir, currentDir, scopeDir, recover } = yield* makeThread;
      const own = [
        currentDir,
        path.join(currentDir, "..", "original"),
        path.join(currentDir, "..", "versions"),
        path.join(scopeDir, "imports", "some-import"),
        path.join(scopeDir, "previews"),
        path.join(scopeDir, "worktrees"),
        path.join(scopeDir, "worktrees", chatId),
        workDir,
      ].map((dir) => path.join(dir, `.tmp-${randomUUID()}`));
      own.push(path.join(workDir, "..", `.tmp-staged-${randomUUID()}`));
      const checkout = path.join(scopeDir, "worktrees", chatId, "codebase");
      const olderCheckout = path.join(scopeDir, "worktrees", "older-thread");
      for (const dir of [checkout, olderCheckout]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, ".git"), "gitdir: elsewhere");
      }
      const kept = [
        path.join(workDir, ".tmp-notes.txt"),
        path.join(workDir, ".stage-plan.md"),
        path.join(workDir, `.tmp-export-${randomUUID()}`),
        path.join(workDir, `.tmp-${randomUUID()}.md`),
        path.join(workDir, "clone", `.tmp-${randomUUID()}`),
        ...[
          checkout,
          olderCheckout,
          path.join(scopeDir, "codebases", "repo"),
          path.join(scopeDir, "snapshots", chatId),
        ].flatMap((dir) => [
          path.join(dir, ".tmp-notes.txt"),
          path.join(dir, `.tmp-${randomUUID()}`),
        ]),
      ];
      for (const file of [...own, ...kept]) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "x");
      }
      const report = yield* recover;
      assert.deepStrictEqual(own.filter(existsSync), []);
      assert.deepStrictEqual(
        kept.filter((file) => !existsSync(file)),
        [],
      );
      assert.strictEqual(report.removedTempFiles, own.length);
    }).pipe(Effect.provide(makeStudioHarness().layer)),
  );

  it.live("never reads what is inside a worktree", () =>
    Effect.gen(function* () {
      const { scopeDir, recover } = yield* makeThread;
      const addPackages = (count: number) => {
        for (const thread of ["first", "second", "third"]) {
          for (let index = 0; index < count; index += 1) {
            const modules = path.join(scopeDir, "worktrees", thread, "codebase", "node_modules");
            mkdirSync(path.join(modules, `package-${index}`), { recursive: true });
          }
        }
      };
      const countReads = Effect.gen(function* () {
        const waited = yield* countCalls(promises, "readdir", recover);
        return waited + (yield* countCalls(fs, "readdirSync", recover));
      });
      addPackages(1);
      const few = yield* countReads;
      addPackages(50);
      assert.isAbove(few, 0);
      assert.strictEqual(yield* countReads, few);
    }).pipe(Effect.provide(makeStudioHarness().layer)),
  );

  it("removes nothing more once it is stopped", async () => {
    const dir = makeTempDir();
    const leftovers = [1, 2, 3].map(() => path.join(dir, `.tmp-${randomUUID()}`));
    for (const file of leftovers) writeFileSync(file, "x");
    const { signal } = new AbortController();
    // Stopped as soon as one is gone.
    Object.defineProperty(signal, "aborted", { get: () => !leftovers.every(existsSync) });
    assert.strictEqual(await cleanupStaleTempFiles(dir, { maxDepth: 0, signal }), 1);
    assert.lengthOf(leftovers.filter(existsSync), 2);
  });
});
