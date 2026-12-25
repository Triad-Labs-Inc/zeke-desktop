import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import {
  inspectStudioDiffSummary,
  isSafeChangedFilePath,
  parseNumstatZ,
  parsePorcelainStatusZ,
  readStudioFileDiff,
  StudioGitError,
} from "../src/main/studio/studioGitDiff.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const gitBinary = await Effect.runPromise(resolveGitBinary());

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    gitBinary!,
    ["-c", "user.name=Zeke Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

const makeGitRepo = (name = "repo", commit = true): string => {
  const parent = makeTempDir("zeke-diff-repo-");
  const repo = path.join(parent, name);
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  if (commit) {
    writeFileSync(path.join(repo, "README.md"), "# Repo\n\nFirst line\nSecond line\n");
    writeFileSync(path.join(repo, "old name.txt"), "rename me\n");
    writeFileSync(path.join(repo, "gone.txt"), "one\ntwo\n");
    writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 5]));
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "-m", "Initial commit");
  }
  return realpathSync.native(repo);
};

/** Copies saved with no known content, as in a repo that also has it publicly. */
const copiesAt = (paths: ReadonlyArray<string>, startCommit: string | null = null) => ({
  files: paths.map((file) => ({ path: file, blobId: "", sizeBytes: 0 })),
  startCommit,
});

const runGitEffect = <A>(effect: Effect.Effect<A, StudioGitError>) => Effect.exit(effect);

describe("studioGitDiff: parsing Git output", () => {
  it("reads NUL-delimited porcelain status with renames, spaces, and untracked files", () => {
    const entries = parsePorcelainStatusZ(
      " M README.md\0R  new name.txt\0old name.txt\0?? notes with spaces.md\0D  gone.txt\0",
    );
    assert.deepStrictEqual(entries, [
      { x: " ", y: "M", path: "README.md", origPath: null },
      { x: "R", y: " ", path: "new name.txt", origPath: "old name.txt" },
      { x: "?", y: "?", path: "notes with spaces.md", origPath: null },
      { x: "D", y: " ", path: "gone.txt", origPath: null },
    ]);
  });

  it("reads numstat -z, including renames and binary files", () => {
    const entries = parseNumstatZ("3\t1\tREADME.md\x000\t0\t\0old.txt\0new.txt\0-\t-\tlogo.bin\0");
    assert.deepStrictEqual(entries, [
      { path: "README.md", oldPath: null, additions: 3, deletions: 1, binary: false },
      { path: "new.txt", oldPath: "old.txt", additions: 0, deletions: 0, binary: false },
      { path: "logo.bin", oldPath: null, additions: 0, deletions: 0, binary: true },
    ]);
  });

  it("accepts only plain relative paths", () => {
    assert.isTrue(isSafeChangedFilePath("src/app.ts"));
    assert.isTrue(isSafeChangedFilePath("notes with spaces.md"));
    for (const bad of [
      "",
      "../outside",
      "a/../../b",
      "/etc/passwd",
      "a\0b",
      "./a",
      "a//b",
      "C:\\x",
    ]) {
      assert.isFalse(isSafeChangedFilePath(bad), bad);
    }
  });
});

describe.skipIf(gitBinary === null)("studioGitDiff: real Git checkouts", () => {
  it.effect("sums staged, unstaged, new, renamed, deleted, and binary changes", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      writeFileSync(
        path.join(repo, "README.md"),
        "# Repo\n\nFirst line changed\nSecond line\nThird line\n",
      );
      git(repo, "mv", "old name.txt", "new name.txt");
      git(repo, "rm", "--quiet", "gone.txt");
      writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 9, 9, 9, 0]));
      writeFileSync(path.join(repo, "notes with spaces.md"), "one\ntwo\nthree\n");
      writeFileSync(path.join(repo, "staged.ts"), "export const a = 1;\n");
      git(repo, "add", "staged.ts");
      mkdirSync(path.join(repo, "src"));
      writeFileSync(path.join(repo, "src", "picture.png"), Buffer.from([137, 80, 0, 71]));

      const summary = yield* inspectStudioDiffSummary({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
      });
      assert.isTrue(summary.hasGitRepo);
      assert.isFalse(summary.clean);
      assert.isFalse(summary.truncated);
      assert.strictEqual(summary.branch, "main");
      const byPath = new Map(summary.files.map((file) => [file.path, file]));
      assert.deepStrictEqual(
        summary.files.map((file) => file.path),
        [
          "README.md",
          "gone.txt",
          "logo.bin",
          "new name.txt",
          "notes with spaces.md",
          "src/picture.png",
          "staged.ts",
        ],
      );
      const readme = byPath.get("README.md")!;
      assert.strictEqual(readme.status, "modified");
      assert.strictEqual(readme.additions, 2);
      assert.strictEqual(readme.deletions, 1);
      assert.isFalse(readme.staged);
      assert.isTrue(readme.unstaged);
      const renamed = byPath.get("new name.txt")!;
      assert.strictEqual(renamed.status, "renamed");
      assert.strictEqual(renamed.oldPath, "old name.txt");
      assert.isTrue(renamed.staged);
      assert.strictEqual(byPath.get("gone.txt")!.status, "deleted");
      assert.strictEqual(byPath.get("gone.txt")!.deletions, 2);
      assert.isTrue(byPath.get("logo.bin")!.binary);
      const notes = byPath.get("notes with spaces.md")!;
      assert.strictEqual(notes.status, "untracked");
      assert.strictEqual(notes.additions, 3);
      assert.isTrue(byPath.get("src/picture.png")!.binary);
      assert.strictEqual(byPath.get("staged.ts")!.status, "added");
      assert.strictEqual(byPath.get("staged.ts")!.additions, 1);
      // README +2 -1, gone -2, notes +3, staged +1.
      assert.strictEqual(summary.totalAdditions, 6);
      assert.strictEqual(summary.totalDeletions, 3);
    }),
  );

  it.effect("reads one file's hunks, a new file in full, a rename, and a binary file", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      writeFileSync(
        path.join(repo, "README.md"),
        "# Repo\n\nFirst line changed\nSecond line\nThird line\n",
      );
      git(repo, "mv", "old name.txt", "new name.txt");
      writeFileSync(path.join(repo, "notes with spaces.md"), "one\ntwo");
      writeFileSync(path.join(repo, "logo.bin"), Buffer.from([0, 9, 9, 9, 0]));
      const args = { git: gitBinary!, folder: repo };

      const readme = yield* readStudioFileDiff({ ...args, filePath: "README.md" });
      assert.strictEqual(readme.status, "modified");
      assert.strictEqual(readme.additions, 2);
      assert.strictEqual(readme.deletions, 1);
      assert.isFalse(readme.truncated);
      assert.strictEqual(readme.hunks.length, 1);
      const lines = readme.hunks[0]!.lines;
      assert.deepStrictEqual(
        lines.find((line) => line.kind === "del"),
        { kind: "del", oldLine: 3, newLine: null, text: "First line" },
      );
      assert.deepStrictEqual(
        lines.filter((line) => line.kind === "add").map((line) => [line.newLine, line.text]),
        [
          [3, "First line changed"],
          [5, "Third line"],
        ],
      );

      const notes = yield* readStudioFileDiff({ ...args, filePath: "notes with spaces.md" });
      assert.strictEqual(notes.status, "untracked");
      assert.strictEqual(notes.additions, 2);
      assert.deepStrictEqual(
        notes.hunks[0]!.lines.map((line) => line.text),
        ["one", "two"],
      );
      assert.include(notes.patch, "+++ b/notes with spaces.md");

      const renamed = yield* readStudioFileDiff({ ...args, filePath: "new name.txt" });
      assert.strictEqual(renamed.status, "renamed");
      assert.strictEqual(renamed.oldPath, "old name.txt");
      assert.include(renamed.patch, "rename from old name.txt");

      const logo = yield* readStudioFileDiff({ ...args, filePath: "logo.bin" });
      assert.isTrue(logo.binary);
      assert.deepStrictEqual(logo.hunks, []);
      assert.strictEqual(logo.patch, "");
    }),
  );

  it.effect("keeps the delete when Git calls a private copy a rename of the deleted file", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const settings = "A=1\nB=2\nC=3\nD=4\n";
      writeFileSync(path.join(repo, "sample.env"), settings);
      git(repo, "add", "sample.env");
      git(repo, "commit", "--quiet", "-m", "Add a sample");
      git(repo, "rm", "--quiet", "sample.env");
      writeFileSync(path.join(repo, ".env"), settings);
      git(repo, "add", ".env");
      const args = { git: gitBinary!, folder: repo };
      const shown = yield* inspectStudioDiffSummary({
        ...args,
        baseBranch: "main",
        privateCopies: copiesAt([".env"]),
      });
      assert.deepStrictEqual(
        shown.files.map((file) => [file.path, file.status]),
        [["sample.env", "deleted"]],
      );
      const hidden = yield* runGitEffect(
        readStudioFileDiff({ ...args, filePath: ".env", privateCopies: copiesAt([".env"]) }),
      );
      assert.isTrue(Exit.isFailure(hidden));
      const kept = yield* readStudioFileDiff({
        ...args,
        filePath: "sample.env",
        privateCopies: copiesAt([".env"]),
      });
      assert.strictEqual(kept.deletions, 4);
    }),
  );

  it.effect("lists the whole repo only when a changed file looks like a private copy", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const folder = makeTempDir("zeke-git-log-");
      const log = path.join(folder, "calls.log");
      const logging = path.join(folder, "git");
      writeFileSync(logging, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${gitBinary!}' "$@"\n`);
      chmodSync(logging, 0o755);
      writeFileSync(path.join(repo, "page.ts"), "export {};\n");
      const changes = inspectStudioDiffSummary({
        git: logging,
        folder: repo,
        baseBranch: "main",
        privateCopies: copiesAt([".env"]),
      }).pipe(Effect.map((summary) => summary.files.map((file) => file.path)));
      writeFileSync(path.join(repo, ".env"), "");
      git(repo, "config", "core.excludesFile", path.join(folder, "ignores"));
      writeFileSync(path.join(folder, "ignores"), ".env\n");
      assert.deepStrictEqual(yield* changes, ["page.ts"]);
      assert.notInclude(readFileSync(log, "utf8"), "ls-tree");
      writeFileSync(path.join(folder, "ignores"), "");
      assert.deepStrictEqual(yield* changes, ["page.ts"]);
      assert.include(readFileSync(log, "utf8"), "ls-tree");
    }),
  );

  it.effect("caps the file list and a long diff, and counts an unborn branch", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      for (let index = 0; index < 5; index += 1) {
        writeFileSync(path.join(repo, `file-${index}.txt`), "x\n");
      }
      const capped = yield* inspectStudioDiffSummary({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
        limits: { maxFiles: 2 },
      });
      assert.isTrue(capped.truncated);
      assert.strictEqual(capped.files.length, 2);

      writeFileSync(
        path.join(repo, "README.md"),
        Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join("\n") + "\n",
      );
      const long = yield* readStudioFileDiff({
        git: gitBinary!,
        folder: repo,
        filePath: "README.md",
        limits: { maxDiffBytes: 1_024 },
      });
      assert.isTrue(long.truncated);
      assert.isAtMost(long.patch.length, 1_024);
      assert.strictEqual(long.additions, 2_000);
      assert.isAbove(long.hunks[0]!.lines.length, 0);

      const fresh = makeGitRepo("fresh", false);
      writeFileSync(path.join(fresh, "a.txt"), "1\n2\n");
      git(fresh, "add", "a.txt");
      const unborn = yield* inspectStudioDiffSummary({
        git: gitBinary!,
        folder: fresh,
        baseBranch: "main",
      });
      assert.strictEqual(unborn.files[0]!.status, "added");
      assert.strictEqual(unborn.totalAdditions, 2);
      const unbornDiff = yield* readStudioFileDiff({
        git: gitBinary!,
        folder: fresh,
        filePath: "a.txt",
      });
      assert.strictEqual(unbornDiff.additions, 2);
    }),
  );

  it.effect("refuses paths outside the changed set and never follows a link out", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const outside = path.join(makeTempDir("zeke-diff-outside-"), "secret.txt");
      writeFileSync(outside, "do not read\n");
      symlinkSync(outside, path.join(repo, "link.txt"));
      const args = { git: gitBinary!, folder: repo };

      for (const filePath of ["../secret.txt", outside, "README.md", "missing.txt"]) {
        const exit = yield* runGitEffect(readStudioFileDiff({ ...args, filePath }));
        assert.isTrue(Exit.isFailure(exit), filePath);
      }
      const link = yield* readStudioFileDiff({ ...args, filePath: "link.txt" });
      assert.isTrue(link.binary);
      assert.notInclude(link.patch, "do not read");
      const summary = yield* inspectStudioDiffSummary({ ...args, baseBranch: "main" });
      assert.strictEqual(summary.files.find((file) => file.path === "link.txt")?.additions, 0);
    }),
  );

  it.effect("reads a file whose name looks like a pattern as that file only", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      writeFileSync(path.join(repo, "[id].tsx"), "one\n");
      writeFileSync(path.join(repo, "i.tsx"), "two\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--quiet", "-m", "Pages");
      writeFileSync(path.join(repo, "[id].tsx"), "one changed\n");
      writeFileSync(path.join(repo, "i.tsx"), "two changed\n");
      const diff = yield* readStudioFileDiff({
        git: gitBinary!,
        folder: repo,
        filePath: "[id].tsx",
      });
      assert.notInclude(diff.patch, "i.tsx\n");
      assert.deepStrictEqual(
        diff.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text)),
        ["one", "one changed"],
      );
    }),
  );

  it.effect("reports a clean checkout and refreshes live hasRemote when remotes change", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const summary = yield* inspectStudioDiffSummary({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
      });
      assert.isTrue(summary.clean);
      assert.strictEqual(summary.hasRemote, false);
      assert.deepStrictEqual(summary.files, []);
      assert.strictEqual(summary.totalAdditions, 0);

      git(repo, "remote", "add", "origin", "https://example.com/org/repo.git");
      const withRemote = yield* inspectStudioDiffSummary({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
      });
      assert.strictEqual(withRemote.hasRemote, true);
    }),
  );
});

const writingAdapter = (): HarnessAdapter => {
  const base = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...base,
    startRun: async (input) => {
      writeFileSync(path.join(input.workDir, "agent-output.md"), "# Changes\nDone\n");
      return base.startRun(input);
    },
  };
};

describe.skipIf(gitBinary === null)("Studio service: diff per thread", () => {
  it.effect(
    "shows a worktree thread's own changes, leaves main untouched, and runs no Git for project-only threads",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const harness = makeStudioHarness({
          adapters: () => [writingAdapter()],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;
          const project = yield* studio.createProject({ name: "Payments" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const projectId = project.data.projectId;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: repo,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;

          const plain = yield* studio.createChat({ projectId });
          assert.isTrue(plain.ok);
          if (!plain.ok) return;
          const plainSummary = yield* studio.getChatDiffSummary({ chatId: plain.data.chatId });
          assert.isTrue(plainSummary.ok);
          if (plainSummary.ok) {
            assert.isFalse(plainSummary.data.hasGitRepo);
          }
          const plainPr = yield* studio.getChatPrStatus({ chatId: plain.data.chatId });
          assert.isTrue(plainPr.ok && plainPr.data.unavailableReason === "no_git");

          const chat = yield* studio.createChat({
            projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-1",
            prompt: "Write the notes",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(
            () =>
              studio
                .getChatPage(chatId)
                .pipe(
                  Effect.map(
                    (ans) =>
                      ans.ok &&
                      ans.data.runs.length > 0 &&
                      ans.data.runs.every((r) => r.status === "completed"),
                  ),
                ),
            15_000,
          );

          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.isTrue(summary.ok);
          if (!summary.ok) return;
          const worktree = path.join(
            realpathSync.native(dirs.scopeDir(scopeA)),
            "worktrees",
            chatId,
            attached.data.codebaseId,
          );
          assert.strictEqual(summary.data.workingFolder, worktree);
          assert.strictEqual(summary.data.branch, "feat/write-the-notes");
          assert.deepStrictEqual(
            summary.data.files.map((file) => [file.path, file.status, file.additions]),
            [["agent-output.md", "untracked", 2]],
          );
          assert.strictEqual(git(repo, "status", "--porcelain"), "");

          const fileDiff = yield* studio.getChatFileDiff({ chatId, filePath: "agent-output.md" });
          assert.isTrue(fileDiff.ok && fileDiff.data.additions === 2);
          const escape = yield* studio.getChatFileDiff({ chatId, filePath: "../README.md" });
          assert.isFalse(escape.ok);
        }).pipe(Effect.provide(harness.layer));
      }),
    30_000,
  );
});
