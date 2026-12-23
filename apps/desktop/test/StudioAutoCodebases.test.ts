import { assert, describe, it } from "@effect/vitest";
import type { RunTarget, StudioPermissionMode, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import {
  classifyProjectFolder,
  scanDirectChildProjects,
  scanWorkDirProjects,
} from "../src/main/studio/studioProjectDetect.ts";
import { collectWorkFiles } from "../src/main/studio/studioWorkScan.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateOpenCodePermissionRequest } from "../src/runner/adapters/opencodeProtocol.ts";
import { evaluatePiToolGate } from "../src/runner/adapters/piProtocol.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const gitBinary = await Effect.runPromise(resolveGitBinary());

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  execFileSync(gitBinary!, [...args], { cwd, stdio: "ignore" });
};

const makeTarget = (provider: StudioProvider, mode: StudioPermissionMode): RunTarget => ({
  providerInstanceId: `${provider}:fake`,
  provider,
  model: "fake-model-v1",
  options: { permissionMode: mode, reasoningEffort: "medium" },
});

const acpRead = (target: string) => ({
  id: 1,
  method: "session/request_permission",
  params: {
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ],
    toolCall: { kind: "read", title: `read ${target}`, locations: [{ path: target }] },
  },
});

const writeFiles = (baseDir: string, files: Record<string, string>) => {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

describe("studioProjectDetect: smart project vs helper script classification", () => {
  it("distinguishes cloned repos, scaffolded projects, and throwaway scripts/docs", () => {
    const root = realpathSync.native(makeTempDir("zeke-detect-"));

    // 1. Cloned Git repository (.git/config with [remote ...]).
    const clonedDir = path.join(root, "freefall");
    writeFiles(clonedDir, {
      ".git/config":
        '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/freefall.git\n',
      "README.md": "# Freefall\n",
      "src/main.rs": "fn main() {}\n",
    });
    assert.strictEqual(classifyProjectFolder(clonedDir), "cloned");

    // 2. Local git init repository -> created.
    const localGitDir = path.join(root, "local-app");
    writeFiles(localGitDir, {
      ".git/config": "[core]\n\tbare = false\n",
      "index.html": "<h1>Hello</h1>",
    });
    assert.strictEqual(classifyProjectFolder(localGitDir), "created");

    // 3. Empty .git folder with no files -> not a project.
    const emptyGitDir = path.join(root, "empty-git");
    writeFiles(emptyGitDir, {
      ".git/config": "[core]\n\tbare = false\n",
    });
    assert.isNull(classifyProjectFolder(emptyGitDir));

    // 4. Scaffolded Node/React project (strong manifest + code file) -> created.
    const webAppDir = path.join(root, "landing-page");
    writeFiles(webAppDir, {
      "package.json": '{"name":"landing-page"}',
      "src/App.tsx": "export const App = () => null;\n",
    });
    assert.strictEqual(classifyProjectFolder(webAppDir), "created");

    // 5. Empty manifest with no code or source dir -> null.
    const emptyManifestDir = path.join(root, "manifest-only");
    writeFiles(emptyManifestDir, {
      "package.json": '{"name":"empty"}',
      "notes.md": "just notes",
    });
    assert.isNull(classifyProjectFolder(emptyManifestDir));

    // 6. Throwaway helper script folder (no .git, no manifest) -> null.
    const scriptsDir = path.join(root, "scripts");
    writeFiles(scriptsDir, {
      "analyze.py": "print('hello')\n",
      "chart.png": "png",
    });
    assert.isNull(classifyProjectFolder(scriptsDir));

    // 7. Documents/deliverables folder -> null.
    const docsDir = path.join(root, "q4-report");
    writeFiles(docsDir, {
      "summary.md": "# Q4\n",
      "numbers.csv": "a,b\n1,2\n",
    });
    assert.isNull(classifyProjectFolder(docsDir));

    // 8. Weak manifest (requirements.txt) requires multiple code files or a source dir.
    const singlePyWeak = path.join(root, "one-script");
    writeFiles(singlePyWeak, {
      "requirements.txt": "pandas\n",
      "run.py": "print(1)\n",
    });
    assert.isNull(classifyProjectFolder(singlePyWeak));

    const multiPyWeak = path.join(root, "py-project");
    writeFiles(multiPyWeak, {
      "requirements.txt": "fastapi\n",
      "app/main.py": "print(1)\n",
    });
    assert.strictEqual(classifyProjectFolder(multiPyWeak), "created");

    // 9. Nested monorepo packages inside a detected project are NOT split out separately.
    writeFiles(webAppDir, {
      "packages/ui/package.json": '{"name":"ui"}',
      "packages/ui/src/Button.tsx": "export const Button = () => null;\n",
    });

    const workDetected = scanWorkDirProjects(root, { includeCloned: true, includeCreated: true });
    assert.deepStrictEqual(
      workDetected.map((entry) => ({ name: entry.name, kind: entry.kind })),
      [
        { name: "freefall", kind: "cloned" },
        { name: "landing-page", kind: "created" },
        { name: "local-app", kind: "created" },
        { name: "py-project", kind: "created" },
      ],
    );

    const directNewOnly = scanDirectChildProjects(root, {
      includeCloned: true,
      includeCreated: true,
      ignoreNames: new Set(["freefall", "local-app"]),
    });
    assert.deepStrictEqual(
      directNewOnly.map((entry) => entry.name),
      ["landing-page", "py-project"],
    );

    // 10. Large sibling non-code folder (>120 files in assets/) does not starve detection of src/.
    const bigAssetsApp = path.join(root, "big-assets-app");
    const assetFiles: Record<string, string> = {
      "package.json": '{"name":"big-assets-app"}',
      "src/App.tsx": "export const App = () => null;\n",
    };
    for (let i = 0; i < 140; i += 1) {
      assetFiles[`assets/img-${String(i).padStart(3, "0")}.png`] = "png";
    }
    writeFiles(bigAssetsApp, assetFiles);
    assert.strictEqual(classifyProjectFolder(bigAssetsApp), "created");
  });
});

describe("studioWorkScan: build dirs and .gitignore filtering", () => {
  it("skips build/cache directories, preserves regular files with build-dir names, and handles adversarial .gitignore patterns without ReDoS", () => {
    const workDir = realpathSync.native(makeTempDir("zeke-workscan-"));
    const externalGitignore = path.join(makeTempDir("zeke-ext-gi-"), "secret.gitignore");
    writeFileSync(externalGitignore, "*.md\n");
    writeFiles(workDir, {
      ".gitignore": [
        "# Ignore logs and generated artifacts",
        "*.log",
        "!important.log",
        "*.[oa]",
        "file[0-9].tmpdata",
        "[!a-z].bin",
        "\\#escaped-hash.txt",
        "literal\\*.txt",
        "generated/",
        "/root-only.txt",
        `${"**/".repeat(30)}never-matches.txt`,
        `${"*a".repeat(25)}b`,
      ].join("\n"),
      "report.md": "# Summary\n",
      build: "regular file named build must not be skipped",
      out: "regular file named out must not be skipped",
      "debug.log": "ignored",
      "important.log": "kept by negation",
      "module.o": "ignored by *.[oa]",
      "lib.a": "ignored by *.[oa]",
      "module.c": "kept",
      "file3.tmpdata": "ignored by file[0-9].tmpdata",
      "filex.tmpdata": "kept",
      "9.bin": "ignored by [!a-z].bin",
      "a.bin": "kept by [!a-z].bin",
      "#escaped-hash.txt": "ignored by \\#escaped-hash.txt",
      "literal*.txt": "ignored by literal\\*.txt",
      "literalX.txt": "kept because * was escaped",
      "root-only.txt": "ignored at root",
      "sub/root-only.txt": "kept in subdir because pattern is anchored",
      "a/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaac": "non-matching ReDoS probe",
      "generated/output.json": "{}",
      "dist/bundle.js": "compiled",
      "target/debug/app": "binary",
      ".next/cache/chunk.js": "cached",
      "coverage/lcov.info": "cov",
    });
    mkdirSync(path.join(workDir, "sym"), { recursive: true });
    symlinkSync(externalGitignore, path.join(workDir, "sym", ".gitignore"));
    writeFileSync(path.join(workDir, "sym", "kept.md"), "kept");

    const startedAt = Date.now();
    const result = collectWorkFiles(workDir);
    assert.isBelow(Date.now() - startedAt, 1_000);
    assert.deepStrictEqual(result.files.map((file) => file.relativePath).toSorted(), [
      ".gitignore",
      "a.bin",
      "a/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaac",
      "build",
      "filex.tmpdata",
      "important.log",
      "literalX.txt",
      "module.c",
      "out",
      "report.md",
      "sub/root-only.txt",
      "sym/kept.md",
    ]);
  });
});

describe("Studio auto-managed codebases end to end", () => {
  it.effect(
    "promotes cloned repos and scaffolded projects from work/ into managed Codebases, keeps deliverables in Library, and supplies Turn-2 continuity",
    () =>
      Effect.gen(function* () {
        const recordedRuns: Array<AdapterRunInput> = [];
        let turn = 0;
        const base = makeFakeAdapter({ provider: "claude-code" });
        const adapter: HarnessAdapter = {
          ...base,
          startRun: async (input) => {
            turn += 1;
            recordedRuns.push(input);
            if (turn === 1) {
              // Simulate an agent cloning a real Git repo, scaffolding a project, writing a helper script, and a deliverable.
              const freefallDir = path.join(input.workDir, "freefall");
              mkdirSync(freefallDir, { recursive: true });
              if (gitBinary !== null) {
                git(freefallDir, "init", "--quiet", "--initial-branch=main");
                git(freefallDir, "remote", "add", "origin", "https://github.com/org/freefall.git");
              } else {
                writeFiles(freefallDir, {
                  ".git/config":
                    '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/org/freefall.git\n',
                });
              }
              writeFiles(input.workDir, {
                "freefall/README.md": "# Freefall\n",
                "freefall/src/index.ts": "export const x = 1;\n",
                "landing-page/package.json": '{"name":"landing-page"}',
                "landing-page/src/App.tsx": "export const App = () => null;\n",
                "analyze.py": "print('helper')\n",
                "summary.md": "# Q4 Deliverable\n",
              });
            }
            return base.startRun(input);
          },
        };

        const harness = makeStudioHarness({ adapters: () => [adapter] });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const project = yield* studio.createProject({ name: "OpenDive", expectedScope: scopeA });
          assert.isTrue(project.ok);
          if (!project.ok) return;

          // Attach an existing read-only repo to OpenDive to prove Turn 2 keeps OTHER project repos read-only.
          const existingFolder = realpathSync.native(makeTempDir("zeke-other-repo-"));
          yield* store.attachCodebase(scopeA, {
            projectId: project.data.projectId,
            name: "existing-api",
            rootPath: existingFolder,
            origin: "attached",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
            defaultMode: "folder",
          });

          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            title: "Build demo",
            expectedScope: scopeA,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;

          // Turn 1: general thread runs in allow_edits mode.
          const run1 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-auto-1",
            prompt: "Clone freefall and scaffold landing-page",
            target: makeTarget("claude-code", "allow_edits"),
            expectedScope: scopeA,
          });
          assert.isTrue(run1.ok);

          // Wait until both codebases are registered AND post-run capture finished!
          yield* waitForEffect(() =>
            store
              .listCodebases(scopeA, { projectId: project.data.projectId })
              .pipe(Effect.map((list) => list.length === 3)),
          );
          const codebases = yield* store.listCodebases(scopeA, {
            projectId: project.data.projectId,
          });
          const freefall = codebases.find((cb) => cb.name === "freefall");
          const landing = codebases.find((cb) => cb.name === "landing-page");
          assert.isDefined(freefall);
          assert.isDefined(landing);
          assert.strictEqual(freefall?.origin, "cloned");
          assert.strictEqual(freefall?.sourceChatId, chat.data.chatId);
          assert.isTrue(freefall?.hasRemote);
          assert.strictEqual(landing?.origin, "created");
          assert.strictEqual(landing?.sourceChatId, chat.data.chatId);
          assert.isFalse(landing?.hasRemote);

          // Both promoted folders live inside `<scopeDir>/codebases/` and are gone from `work/`.
          const codebasesDir = realpathSync.native(dirs.codebasesRootDir(scopeA));
          assert.isTrue(freefall.rootPath.startsWith(`${codebasesDir}/`));
          assert.isTrue(landing.rootPath.startsWith(`${codebasesDir}/`));
          const { workDir } = dirs.chatPaths(scopeA, chat.data.chatId);
          assert.isFalse(existsSync(path.join(workDir, "freefall")));
          assert.isFalse(existsSync(path.join(workDir, "landing-page")));

          // Library contains ONLY deliverables/helper script — 0 files from freefall or landing-page!
          yield* waitForEffect(() =>
            store
              .listLibraryFiles(scopeA, { sourceChatId: chat.data.chatId })
              .pipe(Effect.map((files) => files.length === 2)),
          );
          const libraryFiles = yield* store.listLibraryFiles(scopeA, {
            sourceChatId: chat.data.chatId,
          });
          assert.deepStrictEqual(libraryFiles.map((f) => f.relativePath).toSorted(), [
            "analyze.py",
            "summary.md",
          ]);

          // Turn 1 prompt included <studio_codebase_storage> guidance.
          assert.include(recordedRuns[0]!.prompt, "<studio_codebase_storage>");

          // Turn 2: agent receives <thread_managed_codebases> with promoted paths,
          // thread-owned repos in extraWritableRoots, and existing-api strictly in readOnlyRoots!
          const run2 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-auto-2",
            prompt: "Update landing-page title",
            target: makeTarget("claude-code", "allow_edits"),
            expectedScope: scopeA,
          });
          assert.isTrue(run2.ok);
          yield* waitForEffect(() => Effect.sync(() => recordedRuns.length === 2));

          const turn2Input = recordedRuns[1]!;
          assert.include(turn2Input.prompt, "<thread_managed_codebases>");
          assert.include(turn2Input.prompt, freefall.rootPath);
          assert.include(turn2Input.prompt, landing.rootPath);
          assert.include(turn2Input.extraWritableRoots ?? [], freefall.rootPath);
          assert.include(turn2Input.extraWritableRoots ?? [], landing.rootPath);
          assert.deepStrictEqual(turn2Input.readOnlyRoots, [existingFolder]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "promotes repos into a custom storage folder without touching pre-existing folders, deduplicates collisions, and respects auto-manage toggles",
    () =>
      Effect.gen(function* () {
        if (gitBinary === null) return;
        const customRoot = realpathSync.native(makeTempDir("zeke-custom-auto-"));
        // Pre-existing folder in customRoot must NEVER be claimed or overwritten!
        const preexisting = path.join(customRoot, "freefall");
        writeFiles(preexisting, {
          ".git/config":
            '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/old.git\n',
          "README.md": "existing repo",
        });

        let turn = 0;
        const base = makeFakeAdapter({ provider: "claude-code" });
        const adapter: HarnessAdapter = {
          ...base,
          startRun: async (input) => {
            turn += 1;
            if (turn === 1) {
              // Clone 1: unique name -> promoted cleanly into customRoot/direct-repo.
              const directRepo = path.join(input.workDir, "direct-repo");
              mkdirSync(directRepo, { recursive: true });
              git(directRepo, "init", "--quiet", "--initial-branch=main");
              git(directRepo, "remote", "add", "origin", "https://example.com/direct.git");
              writeFileSync(path.join(directRepo, "README.md"), "# Direct\n");

              // Clone 2: collides with pre-existing customRoot/freefall -> promoted as customRoot/freefall-2!
              writeFiles(input.workDir, {
                "freefall/.git/config":
                  '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/new.git\n',
                "freefall/README.md": "new clone",
              });
            } else if (turn === 2) {
              // With autoManageCreatedProjects = false, scaffolded project stays in work/ and is NOT registered!
              writeFiles(input.workDir, {
                "ignored-scaffold/package.json": '{"name":"ignored"}',
                "ignored-scaffold/src/index.ts": "export const a = 1;\n",
              });
            }
            return base.startRun(input);
          },
        };

        const harness = makeStudioHarness({
          adapters: () => [adapter],
          pickFolder: () => Effect.succeed(customRoot),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const picked = yield* studio.pickCodebaseStorageFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok && picked.data !== null);
          if (!picked.ok || picked.data === null) return;
          const saved = yield* studio.updateSettings({
            codebaseStorage: { kind: "custom", rootPath: picked.data.rootPath },
            autoManageClonedRepos: true,
            autoManageCreatedProjects: false,
            expectedScope: scopeA,
          });
          assert.isTrue(saved.ok);

          const chat = yield* studio.createChat({ title: "Personal clone", expectedScope: scopeA });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;

          const run1 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-custom-1",
            prompt: "Clone both repos",
            target: makeTarget("claude-code", "full_access"),
            expectedScope: scopeA,
          });
          assert.isTrue(run1.ok);

          yield* waitForEffect(() =>
            store
              .listCodebases(scopeA, { projectId: null })
              .pipe(Effect.map((list) => list.length === 2)),
          );
          const registered = yield* store.listCodebases(scopeA, { projectId: null });
          const names = registered.map((cb) => cb.name).toSorted();
          assert.deepStrictEqual(names, ["direct-repo", "freefall-2"]);
          // Pre-existing `freefall` untouched!
          assert.isTrue(existsSync(path.join(preexisting, "README.md")));
          assert.strictEqual(
            registered.find((cb) => cb.name === "direct-repo")?.rootPath,
            path.join(customRoot, "direct-repo"),
          );

          // Turn 2: scaffolded project should NOT auto-register because autoManageCreatedProjects is false.
          const run2 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-custom-2",
            prompt: "Scaffold app",
            target: makeTarget("claude-code", "allow_edits"),
            expectedScope: scopeA,
          });
          assert.isTrue(run2.ok);

          // Wait for the library capture of ignored-scaffold/src/index.ts to prove post-run finished without promoting it.
          yield* waitForEffect(() =>
            store
              .listLibraryFiles(scopeA, { sourceChatId: chat.data.chatId })
              .pipe(
                Effect.map((files) =>
                  files.some((f) => f.relativePath === "ignored-scaffold/src/index.ts"),
                ),
              ),
          );
          const libFiles = yield* store.listLibraryFiles(scopeA, {
            sourceChatId: chat.data.chatId,
          });
          assert.isTrue(libFiles.some((f) => f.relativePath === "ignored-scaffold/src/index.ts"));
          const afterTurn2 = yield* store.listCodebases(scopeA, { projectId: null });
          assert.strictEqual(afterTurn2.length, 2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "serializes queued Turn 2 behind Turn 1 promotion, revokes Turn-3 write access when moved to another project, and cleans up depth-2 work parents",
    () =>
      Effect.gen(function* () {
        const recordedRuns: Array<AdapterRunInput> = [];
        let turn = 0;
        let releaseTurn1!: () => void;
        const turn1Gate = new Promise<void>((resolve) => {
          releaseTurn1 = resolve;
        });
        const base = makeFakeAdapter({ provider: "claude-code" });
        const adapter: HarnessAdapter = {
          ...base,
          startRun: async (input) => {
            turn += 1;
            recordedRuns.push(input);
            if (turn === 1) {
              writeFiles(input.workDir, {
                "repos/demo/package.json": '{"name":"demo"}',
                "repos/demo/src/index.ts": "export const ok = true;\n",
              });
              await turn1Gate;
            }
            return base.startRun(input);
          },
        };

        const harness = makeStudioHarness({ adapters: () => [adapter] });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const pA = yield* studio.createProject({ name: "Project A", expectedScope: scopeA });
          const pB = yield* studio.createProject({ name: "Project B", expectedScope: scopeA });
          assert.isTrue(pA.ok && pB.ok);
          if (!pA.ok || !pB.ok) return;

          const chat = yield* studio.createChat({
            projectId: pA.data.projectId,
            title: "Queued thread",
            expectedScope: scopeA,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;

          // Turn 1 in full_access with default storage: must still guide ./<name>/ (never direct writes into protected studioRoot).
          const run1 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-queue-1",
            prompt: "Scaffold demo",
            target: makeTarget("claude-code", "full_access"),
            expectedScope: scopeA,
          });
          assert.isTrue(run1.ok);
          yield* waitForEffect(() => Effect.sync(() => recordedRuns.length === 1));
          assert.include(recordedRuns[0]!.prompt, "./<name>/");

          // Queue Turn 2 BEFORE Turn 1 finishes!
          const run2 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-queue-2",
            prompt: "Follow up on demo",
            target: makeTarget("claude-code", "allow_edits"),
            expectedScope: scopeA,
          });
          assert.isTrue(run2.ok);
          releaseTurn1();

          // Wait for Turn 2 to dispatch: Turn 2 MUST wait for Turn 1's promotion barrier and see `demo`!
          yield* waitForEffect(() => Effect.sync(() => recordedRuns.length === 2));
          const inA = yield* store.listCodebases(scopeA, { projectId: pA.data.projectId });
          assert.strictEqual(inA.length, 1);
          const demo = inA[0]!;
          assert.include(recordedRuns[1]!.extraWritableRoots ?? [], demo.rootPath);
          assert.include(recordedRuns[1]!.prompt, "<thread_managed_codebases>");
          assert.isFalse(
            existsSync(path.join(dirs.chatPaths(scopeA, chat.data.chatId).workDir, "repos")),
          );

          // Move `demo` to Project B -> Turn 3 in Project A's chat MUST lose extraWritableRoots access!
          const moved = yield* studio.moveCodebaseToProject({
            codebaseId: demo.codebaseId,
            projectId: pB.data.projectId,
            expectedScope: scopeA,
          });
          assert.isTrue(moved.ok);

          const run3 = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-queue-3",
            prompt: "Third turn",
            target: makeTarget("claude-code", "allow_edits"),
            expectedScope: scopeA,
          });
          assert.isTrue(run3.ok);
          yield* waitForEffect(() => Effect.sync(() => recordedRuns.length === 3));
          assert.notInclude(recordedRuns[2]!.extraWritableRoots ?? [], demo.rootPath);
          assert.notInclude(recordedRuns[2]!.prompt, "<thread_managed_codebases>");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("allows OpenCode, Pi, and Antigravity to read a Turn-2 managed codebase inside studioRoot while still blocking library/imports", async () => {
    const outer = realpathSync.native(makeTempDir("zeke-harness-extra-"));
    const studioRoot = path.join(outer, "studio");
    const scopeDir = path.join(studioRoot, "acct", "ws");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const libraryDir = path.join(scopeDir, "library");
    const importsDir = path.join(scopeDir, "imports");
    const managedRepo = path.join(scopeDir, "codebases", "freefall");
    for (const dir of [workDir, libraryDir, importsDir, managedRepo]) {
      mkdirSync(dir, { recursive: true });
    }
    const repoReadme = path.join(managedRepo, "README.md");
    const secretLibrary = path.join(libraryDir, "secret.md");
    writeFileSync(repoReadme, "# Freefall\n");
    writeFileSync(secretLibrary, "secret\n");

    const baseInput = (provider: StudioProvider): AdapterRunInput => ({
      ...makeAntigravityRunInput({
        workDir,
        protectedRoots: [studioRoot, libraryDir, importsDir],
        target: makeTarget(provider, "allow_edits"),
        onApproval: async () => ({ decision: "denied", decisionNote: null }),
      }),
      extraWritableRoots: [managedRepo],
    });
    const signal = new AbortController().signal;

    assert.strictEqual(
      await evaluateOpenCodePermissionRequest({
        input: baseInput("opencode"),
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "1",
          sessionID: "sess-1",
          permission: "read",
          patterns: [repoReadme],
          metadata: {},
        },
      }),
      "once",
    );
    assert.strictEqual(
      await evaluateOpenCodePermissionRequest({
        input: baseInput("opencode"),
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "2",
          sessionID: "sess-1",
          permission: "read",
          patterns: [secretLibrary],
          metadata: {},
        },
      }),
      "reject",
    );

    assert.isTrue(
      await evaluatePiToolGate({
        input: baseInput("pi"),
        signal,
        gate: { toolName: "read", input: { path: repoReadme }, cwd: workDir },
      }),
    );
    assert.isFalse(
      await evaluatePiToolGate({
        input: baseInput("pi"),
        signal,
        gate: { toolName: "read", input: { path: secretLibrary }, cwd: workDir },
      }),
    );

    assert.deepStrictEqual(
      await handleAcpPermissionRequest(baseInput("antigravity"), signal, acpRead(repoReadme)),
      { outcome: { outcome: "selected", optionId: "allow-once" } },
    );
    assert.deepStrictEqual(
      await handleAcpPermissionRequest(baseInput("antigravity"), signal, acpRead(secretLibrary)),
      { outcome: { outcome: "selected", optionId: "reject-once" } },
    );

    // Follow-up shell commands inside `<scopeDir>/codebases/freefall` must NOT be hard-rejected
    // on OpenCode or Pi (approval callback runs instead), while commands touching `library/` stay hard-rejected.
    const approvedInput = (provider: StudioProvider): AdapterRunInput => ({
      ...makeAntigravityRunInput({
        workDir,
        protectedRoots: [studioRoot, libraryDir, importsDir],
        target: makeTarget(provider, "allow_edits"),
        onApproval: async () => ({ decision: "approved", decisionNote: null }),
      }),
      extraWritableRoots: [managedRepo],
    });
    assert.strictEqual(
      await evaluateOpenCodePermissionRequest({
        input: approvedInput("opencode"),
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "3",
          sessionID: "sess-1",
          permission: "bash",
          patterns: [`cd "${managedRepo}" && npm test`],
          metadata: { command: `cd "${managedRepo}" && npm test` },
        },
      }),
      "once",
    );
    assert.strictEqual(
      await evaluateOpenCodePermissionRequest({
        input: approvedInput("opencode"),
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "4",
          sessionID: "sess-1",
          permission: "bash",
          patterns: [`cat "${secretLibrary}"`],
          metadata: { command: `cat "${secretLibrary}"` },
        },
      }),
      "reject",
    );
    assert.isTrue(
      await evaluatePiToolGate({
        input: approvedInput("pi"),
        signal,
        gate: {
          toolName: "bash",
          input: { command: `cd "${managedRepo}" && npm test` },
          cwd: workDir,
        },
      }),
    );
    assert.isFalse(
      await evaluatePiToolGate({
        input: approvedInput("pi"),
        signal,
        gate: {
          toolName: "bash",
          input: { command: `cat "${secretLibrary}"` },
          cwd: workDir,
        },
      }),
    );
  });

  it.effect(
    "keeps ownership strictly per thread and deduplicates colliding folder names across overlapping full_access runs sharing a custom storage root",
    () =>
      Effect.gen(function* () {
        if (gitBinary === null) return;
        const customRoot = realpathSync.native(makeTempDir("zeke-concurrent-full-"));
        let releaseChat1!: () => void;
        const chat1Gate = new Promise<void>((resolve) => {
          releaseChat1 = resolve;
        });
        const promptsByChat: Record<string, string> = {};
        const base = makeFakeAdapter({ provider: "claude-code" });
        const adapter: HarnessAdapter = {
          ...base,
          startRun: async (input) => {
            promptsByChat[input.chatId] = input.prompt;
            if (input.prompt.includes("CLONE_ALPHA")) {
              // Chat 1 clones `demo` in its own workDir and waits while Chat 2 finishes first!
              const alphaRepo = path.join(input.workDir, "demo");
              mkdirSync(alphaRepo, { recursive: true });
              git(alphaRepo, "init", "--quiet", "--initial-branch=main");
              git(alphaRepo, "remote", "add", "origin", "https://example.com/alpha.git");
              writeFileSync(path.join(alphaRepo, "README.md"), "# Alpha\n");
              // Unrelated manual folder placed directly in customRoot must NEVER be claimed by either chat!
              const manualFolder = path.join(customRoot, "manual-terminal-repo");
              mkdirSync(manualFolder, { recursive: true });
              git(manualFolder, "init", "--quiet", "--initial-branch=main");
              git(manualFolder, "remote", "add", "origin", "https://example.com/manual.git");
              writeFileSync(path.join(manualFolder, "README.md"), "# Manual\n");
              await chat1Gate;
            } else if (input.prompt.includes("CLONE_BETA")) {
              // Chat 2 ALSO clones a folder named `demo` and finishes FIRST!
              const betaRepo = path.join(input.workDir, "demo");
              mkdirSync(betaRepo, { recursive: true });
              git(betaRepo, "init", "--quiet", "--initial-branch=main");
              git(betaRepo, "remote", "add", "origin", "https://example.com/beta.git");
              writeFileSync(path.join(betaRepo, "README.md"), "# Beta\n");
            }
            return base.startRun(input);
          },
        };

        const harness = makeStudioHarness({
          adapters: () => [adapter],
          pickFolder: () => Effect.succeed(customRoot),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const picked = yield* studio.pickCodebaseStorageFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok && picked.data !== null);
          if (!picked.ok || picked.data === null) return;
          const saved = yield* studio.updateSettings({
            codebaseStorage: { kind: "custom", rootPath: picked.data.rootPath },
            autoManageClonedRepos: true,
            autoManageCreatedProjects: true,
            expectedScope: scopeA,
          });
          assert.isTrue(saved.ok);

          const pAlpha = yield* studio.createProject({ name: "Alpha", expectedScope: scopeA });
          const pBeta = yield* studio.createProject({ name: "Beta", expectedScope: scopeA });
          assert.isTrue(pAlpha.ok && pBeta.ok);
          if (!pAlpha.ok || !pBeta.ok) return;

          const chatAlpha = yield* studio.createChat({
            projectId: pAlpha.data.projectId,
            title: "Alpha clone",
            expectedScope: scopeA,
          });
          const chatBeta = yield* studio.createChat({
            projectId: pBeta.data.projectId,
            title: "Beta clone",
            expectedScope: scopeA,
          });
          assert.isTrue(chatAlpha.ok && chatBeta.ok);
          if (!chatAlpha.ok || !chatBeta.ok) return;

          const runAlpha = yield* studio.startRun({
            chatId: chatAlpha.data.chatId,
            clientRequestId: "req-alpha-1",
            prompt: "CLONE_ALPHA",
            target: makeTarget("claude-code", "full_access"),
            expectedScope: scopeA,
          });
          assert.isTrue(runAlpha.ok);
          yield* waitForEffect(() =>
            Effect.sync(() => promptsByChat[chatAlpha.data.chatId] !== undefined),
          );
          assert.include(promptsByChat[chatAlpha.data.chatId]!, "./<name>/");

          const runBeta = yield* studio.startRun({
            chatId: chatBeta.data.chatId,
            clientRequestId: "req-beta-1",
            prompt: "CLONE_BETA",
            target: makeTarget("claude-code", "full_access"),
            expectedScope: scopeA,
          });
          assert.isTrue(runBeta.ok);
          yield* waitForEffect(() =>
            store
              .listCodebases(scopeA, { projectId: pBeta.data.projectId })
              .pipe(Effect.map((list) => list.length === 1)),
          );

          // Chat Beta owns ONLY its promoted repo (`demo`) — never manual-terminal-repo or Alpha's repo!
          const betaCodebases = yield* store.listCodebases(scopeA, {
            projectId: pBeta.data.projectId,
          });
          assert.deepStrictEqual(
            betaCodebases.map((cb) => cb.name),
            ["demo"],
          );
          assert.strictEqual(betaCodebases[0]?.sourceChatId, chatBeta.data.chatId);

          // Now finish Chat Alpha -> promoted cleanly as `demo-2` in Project Alpha, manual-terminal-repo untouched!
          releaseChat1();
          yield* waitForEffect(() =>
            store
              .listCodebases(scopeA, { projectId: pAlpha.data.projectId })
              .pipe(Effect.map((list) => list.length === 1)),
          );
          const alphaCodebases = yield* store.listCodebases(scopeA, {
            projectId: pAlpha.data.projectId,
          });
          assert.deepStrictEqual(
            alphaCodebases.map((cb) => cb.name),
            ["demo-2"],
          );
          assert.strictEqual(alphaCodebases[0]?.sourceChatId, chatAlpha.data.chatId);
          assert.strictEqual((yield* store.listCodebases(scopeA)).length, 2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
