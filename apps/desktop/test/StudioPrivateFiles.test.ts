import { assert, describe, it } from "@effect/vitest";
import { StudioActivityItem, type StudioPrivateFilesChoice } from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  copyPrivateFiles,
  describePrivateFilesCopy,
  findPrivateFiles,
} from "../src/main/studio/studioPrivateFiles.ts";
import { privatePathKey } from "../src/main/studio/studioPrivatePaths.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const decodeActivity = Schema.decodeUnknownSync(StudioActivityItem);

const write = (root: string, file: string, content = `${file}\n`): string => {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
};

const defaultIgnores = [".env*", "!.env.example", "node_modules/", "dist/", "certs/"];

/** A committed checkout whose `.gitignore` leaves out env files, packages, builds and `certs/`. */
const makeRepo = (ignores: ReadonlyArray<string> = defaultIgnores): string => {
  const repo = makeGitRepo("shop");
  write(repo, ".gitignore", `${ignores.join("\n")}\n`);
  git(repo, "add", ".gitignore");
  git(repo, "commit", "--quiet", "-m", "Ignore private files");
  return repo;
};

/** A real worktree beside nothing else, as a thread's is. */
const makeWorktree = (repo: string, ref = "main"): string => {
  const container = path.join(realpathSync.native(makeTempDir("zeke-private-files-")), "chat-1");
  mkdirSync(container);
  const worktree = path.join(container, "cb-1");
  git(repo, "worktree", "add", "--quiet", "--detach", worktree, ref);
  return worktree;
};

const choose = (
  files: ReadonlyArray<string>,
  rest: Partial<StudioPrivateFilesChoice> = {},
): StudioPrivateFilesChoice => ({ files, skipped: [], addsNew: false, ...rest });

const find = (root: string) => findPrivateFiles({ git: gitBinary!, root });

const copy = (
  root: string,
  worktreePath: string,
  options: {
    readonly choice?: StudioPrivateFilesChoice | null;
    readonly always?: boolean;
    readonly maxTotalBytes?: number;
    readonly record?: Parameters<typeof copyPrivateFiles>[0]["record"];
  } = {},
) =>
  copyPrivateFiles({
    git: gitBinary!,
    root,
    worktreePath,
    choice: options.choice ?? null,
    always: options.always ?? false,
    record: options.record ?? (() => Effect.succeed(true)),
    ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
  });

describe.skipIf(gitBinary === null)("finding private files", () => {
  it.effect("finds ignored, untracked env files outside packages, builds and other repos", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      for (const file of [
        ".env",
        ".env.local",
        ".env.example",
        "apps/[web]/.env.local",
        "node_modules/pkg/.env",
        "dist/.env",
        "certs/key.pem",
        ".envrc",
      ]) {
        write(repo, file);
      }
      // Tracked even though ignored, so every worktree has it already.
      write(repo, "apps/api/.env");
      git(repo, "add", "--force", "apps/api/.env");
      // Another repository, and a Python environment that happens to be named `.env`.
      const nested = path.join(repo, "tools", "nested");
      mkdirSync(nested, { recursive: true });
      git(nested, "init", "--quiet");
      write(nested, ".env");
      git(repo, "worktree", "add", "--quiet", "--detach", path.join(repo, "worktrees", "one"));
      write(repo, "worktrees/one/.env");
      write(repo, "ml/.env/pyvenv.cfg");
      write(repo, "ml/.env/.env");

      assert.deepStrictEqual(yield* find(repo), {
        source: "env_files",
        files: [".env", ".env.local", "apps/[web]/.env.local"],
        refused: [],
        isComplete: true,
      });
    }),
  );

  it.effect("lets Git read .worktreeinclude, and keeps only what Git also ignores", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(
        repo,
        ".worktreeinclude",
        "# Needed to start the app\n\n.env*\n!.env.test\n/certs/\nREADME.md\nnotes.txt\nmissing.key\n",
      );
      for (const file of [
        ".env",
        ".env.test",
        ".env.example",
        "apps/web/.env",
        "certs/dev/key.pem",
        "notes.txt",
        "node_modules/pkg/.env",
      ]) {
        write(repo, file);
      }
      assert.deepStrictEqual(yield* find(repo), {
        source: "worktreeinclude",
        files: [".env", "apps/web/.env", "certs/dev/key.pem"],
        refused: [],
        isComplete: true,
      });
    }),
  );

  it.effect("refuses links that leave the repo or reach into .git, and other odd files", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const outside = write(realpathSync.native(makeTempDir("zeke-outside-")), "secret");
      write(repo, "certs/shared.env");
      symlinkSync("certs/shared.env", path.join(repo, ".env"));
      symlinkSync(outside, path.join(repo, ".env.outside"));
      symlinkSync(".git/config", path.join(repo, ".env.git"));
      symlinkSync("certs", path.join(repo, ".env.folder"));
      symlinkSync("nowhere", path.join(repo, ".env.dangling"));
      const found = yield* find(repo);
      assert.deepStrictEqual(found.files, [".env"]);
      assert.sameMembers(
        [...found.refused],
        [".env.dangling", ".env.folder", ".env.git", ".env.outside"],
      );
    }),
  );

  it.effect("stops at 200 files, and refuses a .worktreeinclude that is a link", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      for (let index = 0; index < 205; index += 1) {
        write(repo, `certs/${index}.pem`);
      }
      write(repo, ".worktreeinclude", "certs/\n");
      const found = yield* find(repo);
      assert.lengthOf(found.files, 200);
      assert.isFalse(found.isComplete);

      rmSync(path.join(repo, ".worktreeinclude"));
      symlinkSync("README.md", path.join(repo, ".worktreeinclude"));
      const error = yield* find(repo).pipe(Effect.flip);
      assert.include(error.message, ".worktreeinclude");
    }),
  );
});

describe.skipIf(gitBinary === null)("copying private files into a worktree", () => {
  it.effect("copies the chosen files as files, with their modes, and nothing by default", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const envFile = write(repo, ".env", "TOKEN=1\n");
      chmodSync(envFile, 0o600);
      write(repo, "apps/web/.env.local");
      write(repo, "certs/shared.env", "SHARED=1\n");
      symlinkSync("certs/shared.env", path.join(repo, ".env.link"));
      const worktree = makeWorktree(repo);

      const untouched = yield* copy(repo, worktree);
      assert.deepStrictEqual(untouched.copied, []);
      assert.isNull(describePrivateFilesCopy(untouched));
      assert.isFalse(existsSync(path.join(worktree, ".env")));

      const result = yield* copy(repo, worktree, {
        choice: choose([".env", ".env.link", "gone/.env"], { skipped: ["apps/web/.env.local"] }),
      });
      assert.deepStrictEqual(result.copied, [".env", ".env.link"]);
      assert.deepStrictEqual(describePrivateFilesCopy(result), {
        title: "Copied 2 private files",
        detail: ".env and .env.link",
        status: "completed",
      });
      const copied = lstatSync(path.join(worktree, ".env"));
      assert.isTrue(copied.isFile());
      assert.strictEqual(copied.nlink, 1);
      assert.strictEqual(copied.mode & 0o777, 0o600);
      assert.notStrictEqual(copied.ino, lstatSync(envFile).ino);
      assert.isTrue(lstatSync(path.join(worktree, ".env.link")).isFile());
      assert.strictEqual(readFileSync(path.join(worktree, ".env.link"), "utf8"), "SHARED=1\n");
      assert.isFalse(existsSync(path.join(worktree, "apps")));

      // The two are apart: an edit in the worktree never reaches the main folder.
      writeFileSync(path.join(worktree, ".env"), "TOKEN=2\n");
      assert.strictEqual(readFileSync(envFile, "utf8"), "TOKEN=1\n");
      assert.strictEqual(git(worktree, "status", "--porcelain"), "");
      assert.deepStrictEqual(readdirSync(path.dirname(worktree)), ["cb-1"]);
    }),
  );

  it.effect("puts .worktreeinclude before the choice, the choice before the setting", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      for (const file of [".env", ".env.local", ".env.test", "certs/key.pem"]) {
        write(repo, file);
      }
      const copiedWith = (options: Parameters<typeof copy>[2]) =>
        copy(repo, makeWorktree(repo), options).pipe(Effect.map((result) => result.copied));

      assert.deepStrictEqual(yield* copiedWith({ always: true }), [
        ".env",
        ".env.local",
        ".env.test",
      ]);
      const chosen = choose([".env"], { skipped: [".env.local"] });
      assert.deepStrictEqual(yield* copiedWith({ choice: chosen, always: true }), [".env"]);
      const follows = { ...chosen, addsNew: true };
      assert.deepStrictEqual(yield* copiedWith({ choice: follows, always: true }), [
        ".env",
        ".env.test",
      ]);
      assert.deepStrictEqual(yield* copiedWith({ choice: follows }), [".env"]);
      assert.deepStrictEqual(yield* copiedWith({ choice: choose([]), always: true }), []);

      write(repo, ".worktreeinclude", ".env.local\n");
      assert.deepStrictEqual(
        yield* copiedWith({ choice: choose([".env", ".env.local"]), always: true }),
        [".env.local"],
      );
    }),
  );

  it.effect("holds back what .worktreeinclude adds until the person has seen it", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".env");
      write(repo, "certs/prod.pem");
      write(repo, ".worktreeinclude", ".env\n");
      const allowed = choose([".env"]);
      // A pulled commit widens the list.
      write(repo, ".worktreeinclude", ".env\ncerts/\n");
      const worktree = makeWorktree(repo);
      // An agent's own edit, in its worktree, changes nothing.
      write(worktree, ".worktreeinclude", "*\n");

      const result = yield* copy(repo, worktree, { choice: allowed, always: true });
      assert.deepStrictEqual(result.copied, [".env"]);
      assert.deepStrictEqual(result.needsApproval, ["certs/prod.pem"]);
      const told = describePrivateFilesCopy(result);
      assert.strictEqual(told?.title, "Copied 1 private file, but not all");
      assert.include(told?.detail ?? "", "certs/prod.pem");
      assert.include(told?.detail ?? "", "Settings › Studio");

      // Nor does the setting alone allow anything but env files.
      const unseen = yield* copy(repo, makeWorktree(repo), { always: true });
      assert.deepStrictEqual(unseen.copied, [".env"]);
      assert.deepStrictEqual(unseen.needsApproval, ["certs/prod.pem"]);
      const off = yield* copy(repo, makeWorktree(repo));
      assert.deepStrictEqual(off.copied, []);
      assert.deepStrictEqual(off.needsApproval, [".env", "certs/prod.pem"]);
    }),
  );

  it.effect("never writes over a file, or through a link the branch has in the way", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const elsewhere = realpathSync.native(makeTempDir("zeke-elsewhere-"));
      git(repo, "checkout", "--quiet", "-b", "linked");
      symlinkSync(elsewhere, path.join(repo, "apps"));
      git(repo, "add", "apps");
      git(repo, "commit", "--quiet", "-m", "Link apps");
      git(repo, "checkout", "--quiet", "main");
      write(repo, ".env", "MAIN=1\n");
      write(repo, ".env.local");
      write(repo, "apps/.env");
      const worktree = makeWorktree(repo, "linked");
      write(worktree, ".env", "MINE=1\n");

      const result = yield* copy(repo, worktree, { always: true });
      assert.deepStrictEqual(result.copied, [".env.local"]);
      assert.deepStrictEqual(result.failed, ["apps/.env"]);
      assert.strictEqual(readFileSync(path.join(worktree, ".env"), "utf8"), "MINE=1\n");
      assert.deepStrictEqual(readdirSync(elsewhere), []);
      const told = describePrivateFilesCopy(result);
      assert.strictEqual(told?.status, "failed");
      assert.include(told?.detail ?? "", "Couldn't copy apps/.env.");
    }),
  );

  it.effect("leaves out a file the worktree's own .gitignore doesn't cover", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo("shop");
      git(repo, "branch", "older");
      write(repo, ".gitignore", ".env*\n");
      git(repo, "add", ".gitignore");
      git(repo, "commit", "--quiet", "-m", "Ignore env files");
      write(repo, ".env");
      const worktree = makeWorktree(repo, "older");
      const result = yield* copy(repo, worktree, { always: true });
      assert.deepStrictEqual(result.copied, []);
      assert.deepStrictEqual(result.notIgnored, [".env"]);
      assert.include(describePrivateFilesCopy(result)?.detail ?? "", "could end up in a commit");
      assert.strictEqual(git(worktree, "status", "--porcelain"), "");
    }),
  );

  it.effect("keeps to the size limit, and says what it could not read or check", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".env", "a".repeat(40));
      write(repo, ".env.big", "b".repeat(80));
      write(repo, ".env.small", "c".repeat(40));
      chmodSync(write(repo, ".env.sealed"), 0o000);
      const result = yield* copy(repo, makeWorktree(repo), { always: true, maxTotalBytes: 100 });
      assert.deepStrictEqual(result.copied, [".env", ".env.small"]);
      assert.deepStrictEqual(result.overLimit, [".env.big"]);
      assert.deepStrictEqual(result.failed, [".env.sealed"]);

      const unchecked = yield* copyPrivateFiles({
        git: "/nowhere/git",
        root: repo,
        worktreePath: makeWorktree(repo),
        choice: choose([".env"]),
        always: false,
        record: () => Effect.succeed(true),
      });
      assert.deepStrictEqual(describePrivateFilesCopy(unchecked), {
        title: "Private files weren't copied",
        detail: "Git couldn't say which files it ignores.",
        status: "failed",
      });
    }),
  );
});

describe.skipIf(gitBinary === null)("private files Git or a big repo could hide", () => {
  it.effect("looks at a ticked file by name, whatever else the repo holds", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      // More env files near the root than are ever looked at, before a ticked one deep inside.
      for (let index = 0; index < 205; index += 1) {
        write(repo, `.env.${index}`);
      }
      write(repo, "apps/web/deep/.env.local");
      write(repo, "certs/key.pem");
      const ticked = ["apps/web/deep/.env.local", "certs/key.pem"];
      const only = yield* copy(repo, makeWorktree(repo), { choice: choose(ticked) });
      assert.sameMembers([...only.copied], ticked);
      assert.isTrue(only.isComplete);

      const withNew = yield* copy(repo, makeWorktree(repo), {
        choice: choose(ticked, { addsNew: true }),
        always: true,
      });
      assert.includeMembers([...withNew.copied], ticked);
      assert.isFalse(withNew.isComplete);
      const shown = yield* findPrivateFiles({ git: gitBinary!, root: repo, decided: ticked });
      assert.includeMembers([...shown.files], ticked);
    }),
  );

  it.effect("puts files already allowed before the 200 of a long .worktreeinclude", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".worktreeinclude", "certs/\n");
      for (let index = 0; index < 205; index += 1) {
        write(repo, `certs/${index}.pem`);
      }
      write(repo, "certs/deep/zz.pem");
      const result = yield* copy(repo, makeWorktree(repo), {
        choice: choose(["certs/deep/zz.pem"]),
      });
      assert.deepStrictEqual(result.copied, ["certs/deep/zz.pem"]);
      assert.lengthOf(result.needsApproval, 199);
    }),
  );

  it.effect("notes nothing about content the repo has publicly, or that is empty or tiny", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".env.example", "PORT=3000 HOST=localhost\n");
      git(repo, "add", ".env.example");
      git(repo, "commit", "--quiet", "-m", "Add an example");
      write(repo, ".env", "PORT=3000 HOST=localhost\n");
      write(repo, ".env.empty", "");
      write(repo, ".env.tiny", `{}${" ".repeat(40)}\n`);
      write(repo, ".env.windows", "FIRST=0123456789\r\nB=2\r\n");
      const noted = new Map<string, ReadonlyArray<string>>();
      yield* copy(repo, makeWorktree(repo), {
        always: true,
        record: ({ files }) =>
          Effect.sync(() => {
            for (const file of files) {
              noted.set(
                file.path,
                file.variants.map((variant) => variant.blobId),
              );
            }
            return true;
          }),
      });
      assert.deepStrictEqual(noted.get(".env"), []);
      assert.deepStrictEqual(noted.get(".env.empty"), []);
      assert.deepStrictEqual(noted.get(".env.tiny"), []);
      const raw = git(repo, "hash-object", "--no-filters", ".env.windows");
      const stored = git(repo, "-c", "core.autocrlf=input", "hash-object", ".env.windows");
      assert.notStrictEqual(raw, stored);
      assert.deepStrictEqual(noted.get(".env.windows"), [raw, stored]);
    }),
  );

  it.effect("names a ticked file Git no longer ignores", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, "notes.txt");
      const result = yield* copy(repo, makeWorktree(repo), { choice: choose(["notes.txt"]) });
      assert.deepStrictEqual(result.copied, []);
      assert.deepStrictEqual(result.notIgnored, ["notes.txt"]);
    }),
  );

  it.effect("isn't stopped by an env file in a submodule nobody checked out", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "update-index", "--add", "--cacheinfo", `160000,${head},libs/mod`);
      git(repo, "commit", "--quiet", "-m", "Add a submodule");
      for (const file of [".env", "libs/mod/.env", "zoo/.env", "web/.env"]) {
        write(repo, file);
      }
      assert.deepStrictEqual((yield* find(repo)).files, [".env", "web/.env", "zoo/.env"]);
    }),
  );

  it.effect("leaves out packages before .worktreeinclude's list can overflow", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".worktreeinclude", ".env*\n");
      // Over 1 MB of names, listed before the repo's own file.
      const folder = `a/Node_Modules/${"p".repeat(200)}/${"q".repeat(200)}/${"r".repeat(200)}`;
      mkdirSync(path.join(repo, folder), { recursive: true });
      for (let index = 0; index < 1_800; index += 1) {
        writeFileSync(path.join(repo, folder, `.env.${index}`), "");
      }
      write(repo, "web/.env");
      assert.deepStrictEqual(yield* find(repo), {
        source: "worktreeinclude",
        files: ["web/.env"],
        refused: [],
        isComplete: true,
      });
    }),
  );

  it.effect("notes the files before copying any, and copies none it couldn't note", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".env");
      write(repo, ".env.local");
      const worktree = makeWorktree(repo);
      write(worktree, ".env.local", "from an earlier try\n");
      const noted: Array<ReadonlyArray<string>> = [];
      const refused = yield* copy(repo, worktree, {
        always: true,
        record: () => Effect.succeed(false),
      });
      assert.deepStrictEqual(refused.copied, []);
      assert.include(describePrivateFilesCopy(refused)?.detail ?? "", "couldn't save");
      assert.isFalse(existsSync(path.join(worktree, ".env")));

      yield* copy(repo, worktree, {
        always: true,
        record: ({ files }) =>
          Effect.sync(() => {
            assert.isFalse(existsSync(path.join(worktree, ".env")));
            noted.push([...new Set(files.map((file) => file.path))]);
            return true;
          }),
      });
      assert.deepStrictEqual(noted, [[".env", ".env.local"]]);
      assert.isTrue(existsSync(path.join(worktree, ".env")));
    }),
  );

  it.effect("stays quiet about a .worktreeinclude file the person declined", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      write(repo, ".env");
      write(repo, "certs/key.pem");
      write(repo, ".worktreeinclude", ".env\ncerts/\n");
      const result = yield* copy(repo, makeWorktree(repo), {
        choice: choose([".env"], { skipped: ["certs/key.pem"] }),
      });
      assert.deepStrictEqual(result.copied, [".env"]);
      assert.deepStrictEqual(result.needsApproval, []);
    }),
  );
});

/** A fake agent that records its folder and changes one file, and the copied one, there. */
const editingAdapter = (runs: Array<AdapterRunInput>): HarnessAdapter => {
  const base = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...base,
    startRun: async (input) => {
      runs.push(input);
      writeFileSync(path.join(input.workDir, "agent-output.md"), "# Changes\n");
      if (existsSync(path.join(input.workDir, ".env"))) {
        writeFileSync(path.join(input.workDir, ".env"), `TOKEN=turn-${runs.length}\n`);
      }
      return base.startRun(input);
    },
  };
};

const attachRepo = (options: {
  readonly repo: string;
  readonly privateFiles?: StudioPrivateFilesChoice;
  readonly setupCommand?: string;
}) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
    const attached = yield* studio.attachProjectCodebase({
      projectId: null,
      rootPath: options.repo,
      trustConfirmed: true,
      ...(options.privateFiles !== undefined ? { privateFiles: options.privateFiles } : {}),
      ...(options.setupCommand !== undefined
        ? { setupCommand: options.setupCommand, setupApproved: true }
        : {}),
    });
    assert.isTrue(attached.ok, attached.ok ? "" : attached.message);
    return attached.ok ? attached.data.codebaseId : "";
  });

const runTurn = (chatId: string, requestId: string, status: "completed" | "failed") =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: requestId,
      prompt: "Fix the cart",
      target: makeBaseTarget({ fakeScenario: "normal" }),
    });
    assert.isTrue(started.ok, started.ok ? "" : started.message);
    const runId = started.ok ? started.data.run.runId : "";
    yield* waitForEffect(
      () =>
        studio
          .getChatPage(chatId)
          .pipe(
            Effect.map(
              (page) =>
                page.ok &&
                page.data.runs.some((run) => run.runId === runId && run.status === status),
            ),
          ),
      15_000,
    );
    return runId;
  });

const activityOf = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const events = yield* store.listRunEvents(scopeA, runId);
    return events
      .filter((event) => event.kind === "activity")
      .map((event) => decodeActivity(event.payload));
  });

const newChat = (codebaseId: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ codebaseId });
    assert.isTrue(chat.ok);
    const chatId = chat.ok ? chat.data.chatId : "";
    const dirs = yield* StudioDirectories;
    return {
      chatId,
      worktree: path.join(dirs.scopeDir(scopeA), "worktrees", chatId, codebaseId),
    };
  });

/** A thread in a repo with a remote, whose agent does `edit` in its worktree each turn. */
const threadWith = (edit: (workDir: string, turn: number) => void) =>
  Effect.sync(() => {
    const repo = makeRepo();
    git(repo, "config", "user.name", "Zeke Test");
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "commit.gpgsign", "false");
    // Files are stored byte for byte, whatever this machine's own Git does to line endings.
    git(repo, "config", "core.autocrlf", "false");
    const bare = path.join(path.dirname(repo), "origin.git");
    git(path.dirname(repo), "init", "--quiet", "--bare", "--initial-branch=main", bare);
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "--quiet", "origin", "main");
    write(repo, ".env", "TOKEN=main-0123456789\n");
    write(repo, "apps/web/.env", "TOKEN=web-0123456789\n");
    let turn = 0;
    const base = makeFakeAdapter({ provider: "claude-code" });
    const harness = makeStudioHarness({
      adapters: () => [
        {
          ...base,
          startRun: async (input) => {
            turn += 1;
            edit(input.workDir, turn);
            return base.startRun(input);
          },
        },
      ],
      pickFolder: () => Effect.succeed(repo),
    });
    return { repo, bare, harness };
  });

const copied = [".env", "apps/web/.env"];

const closedSnapshot = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const read = store.getTurnSnapshot(scopeA, runId);
    yield* waitForEffect(
      () => read.pipe(Effect.map((row) => typeof row?.postTreeOid === "string")),
      15_000,
    );
    const row = yield* read;
    return { pre: row!.preTreeOid, post: row!.postTreeOid! };
  });

describe.skipIf(gitBinary === null)("Studio service: private files", () => {
  it.effect(
    "has the files ready for setup, and keeps them out of status, diffs, commits, undo and the library",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeRepo(["dist/"]);
        // Ignored by the person's own list alone, which Studio's snapshot store has to know about.
        const personal = path.join(path.dirname(repo), "personal-ignores");
        writeFileSync(personal, ".env\n");
        git(repo, "config", "core.excludesFile", personal);
        git(repo, "config", "user.name", "Zeke Test");
        git(repo, "config", "user.email", "test@example.invalid");
        git(repo, "config", "commit.gpgsign", "false");
        write(repo, ".env", "TOKEN=main-0123456789\n");
        const harness = makeStudioHarness({
          adapters: () => [editingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const codebaseId = yield* attachRepo({
            repo,
            privateFiles: choose([".env"]),
            setupCommand: "mkdir dist && cp .env dist/seen",
          });
          const { chatId, worktree } = yield* newChat(codebaseId);
          const runId = yield* runTurn(chatId, "req-1", "completed");
          assert.strictEqual(
            readFileSync(path.join(worktree, "dist", "seen"), "utf8"),
            "TOKEN=main-0123456789\n",
          );
          const titles = (yield* activityOf(runId)).map((item) => item.title);
          const copiedAt = titles.indexOf("Copied 1 private file");
          assert.isAbove(
            copiedAt,
            titles.findIndex((title) => title.startsWith("Created")),
          );
          assert.isBelow(
            copiedAt,
            titles.findIndex((title) => title.startsWith("Ran setup")),
          );

          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.isTrue(summary.ok);
          if (summary.ok) {
            assert.deepStrictEqual(
              summary.data.files.map((file) => file.path),
              ["agent-output.md"],
            );
          }
          const snapshots = path.join(
            (yield* StudioDirectories).scopeDir(scopeA),
            "snapshots",
            chatId,
          );
          yield* waitForEffect(
            () =>
              store
                .getTurnSnapshot(scopeA, runId)
                .pipe(Effect.map((row) => typeof row?.postTreeOid === "string")),
            15_000,
          );
          const row = yield* store.getTurnSnapshot(scopeA, runId);
          for (const tree of [row!.preTreeOid, row!.postTreeOid!]) {
            const names = git(snapshots, "ls-tree", "-r", "--name-only", tree).split("\n");
            assert.include(names, "README.md");
            assert.notInclude(names, ".env");
          }
          const undone = yield* studio.undoChatTurn({ chatId, runId, confirmed: true });
          assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
          assert.isFalse(existsSync(path.join(worktree, "agent-output.md")));
          assert.strictEqual(readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=turn-1\n");

          yield* runTurn(chatId, "req-2", "completed");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Tidy" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.strictEqual(
            git(worktree, "show", "--name-only", "--format=", "HEAD"),
            "agent-output.md",
          );
          const files = yield* store.listLibraryFiles(scopeA);
          assert.isFalse(files.some((file) => file.displayName.startsWith(".env")));
          assert.strictEqual(
            readFileSync(path.join(repo, ".env"), "utf8"),
            "TOKEN=main-0123456789\n",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "gives an adopted worktree what it lacks after a failed setup, and never stops the thread",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeRepo();
        write(repo, ".env", "TOKEN=main-0123456789\n");
        chmodSync(write(repo, ".env.sealed"), 0o000);
        const harness = makeStudioHarness({
          adapters: () => [editingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({
            repo,
            privateFiles: choose([".env", ".env.sealed"]),
            setupCommand: "echo SETUP=1 > .env; exit 3",
          });
          const { chatId, worktree } = yield* newChat(codebaseId);
          yield* runTurn(chatId, "req-1", "failed");
          assert.strictEqual(readFileSync(path.join(worktree, ".env"), "utf8"), "SETUP=1\n");

          write(repo, ".env.local");
          const updated = yield* studio.updateProjectCodebase({
            codebaseId,
            setupCommand: null,
            privateFiles: choose([".env", ".env.local", ".env.sealed"]),
          });
          assert.isTrue(updated.ok);
          const runId = yield* runTurn(chatId, "req-2", "completed");
          // What the first try copied is still noted beside what this one added, and `.env` both
          // as copied and as the setup left it.
          const noted = yield* (yield* StudioStore).listChatPrivateFiles(scopeA, chatId);
          assert.deepStrictEqual(
            [...new Set(noted.map((file) => file.path))],
            [".env", ".env.local", ".env.sealed"],
          );
          assert.lengthOf(
            noted.filter((file) => file.path === ".env" && file.blobId === ""),
            1,
          );
          assert.strictEqual(runs[0]!.workDir, realpathSync.native(worktree));
          assert.isTrue(existsSync(path.join(worktree, ".env.local")));
          const told = (yield* activityOf(runId)).find((item) =>
            item.id.endsWith(":private-files"),
          );
          assert.deepInclude(told ?? {}, {
            title: "Copied 1 private file, but not all",
            status: "failed",
            detail: ".env.local\nCouldn't copy .env.sealed.",
          });
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "looks only where the person picked or attached, and copies nothing without a choice",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeRepo();
        write(repo, ".env");
        const harness = makeStudioHarness({
          adapters: () => [editingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          assert.isFalse((yield* studio.findPrivateFiles({ rootPath: repo })).ok);
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const beforeAttach = yield* studio.findPrivateFiles({ rootPath: repo });
          assert.deepStrictEqual(beforeAttach.ok && beforeAttach.data.files, [".env"]);

          const codebaseId = yield* attachRepo({ repo });
          const attached = yield* studio.findPrivateFiles({ codebaseId });
          assert.deepStrictEqual(attached.ok && attached.data.files, [".env"]);
          assert.isFalse((yield* studio.findPrivateFiles({ codebaseId: "cb-unknown" })).ok);

          const first = yield* newChat(codebaseId);
          const quiet = yield* runTurn(first.chatId, "req-1", "completed");
          assert.isFalse(existsSync(path.join(first.worktree, ".env")));
          assert.isFalse(
            (yield* activityOf(quiet)).some((item) => item.id.endsWith(":private-files")),
          );

          const on = yield* studio.updateSettings({ copyPrivateFiles: true });
          assert.isTrue(on.ok && on.data.copyPrivateFiles);
          const second = yield* newChat(codebaseId);
          yield* runTurn(second.chatId, "req-2", "completed");
          assert.isTrue(existsSync(path.join(second.worktree, ".env")));
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "keeps copies out of Changes, undo, commits and pushes after the agent stops ignoring them",
    () =>
      Effect.gen(function* () {
        const { repo, bare, harness } = yield* threadWith((workDir, turn) => {
          writeFileSync(path.join(workDir, ".gitignore"), "dist/\n");
          write(workDir, "apps/web/page.ts", `export const turn = ${turn};\n`);
          // On a Mac the file is the same under another case.
          const name = readdirSync(workDir).find((entry) => entry.toLowerCase() === ".env")!;
          renameSync(path.join(workDir, name), path.join(workDir, "moving"));
          renameSync(path.join(workDir, "moving"), path.join(workDir, ".ENV"));
          git(workDir, "add", "--all");
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const codebaseId = yield* attachRepo({
            repo,
            privateFiles: choose(copied),
          });
          const { chatId, worktree } = yield* newChat(codebaseId);
          const runId = yield* runTurn(chatId, "req-1", "completed");
          const noted = yield* store.listChatPrivateFiles(scopeA, chatId);
          assert.deepStrictEqual([...new Set(noted.map((file) => file.path))], copied);
          assert.include(
            noted.map((file) => file.blobId),
            git(repo, "hash-object", ".env"),
          );
          assert.strictEqual(noted[0]!.startCommit, git(repo, "rev-parse", "main"));

          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.deepStrictEqual(summary.ok && summary.data.files.map((file) => file.path), [
            ".gitignore",
            "apps/web/page.ts",
          ]);
          const hidden = yield* studio.getChatFileDiff({ chatId, filePath: "apps/web/.env" });
          assert.isFalse(hidden.ok);
          const info = yield* studio.inspectChatWorktree({ chatId });
          assert.strictEqual(info.ok && info.data.modifiedCount, 2);

          const snapshots = path.join(
            (yield* StudioDirectories).scopeDir(scopeA),
            "snapshots",
            chatId,
          );
          const { pre, post } = yield* closedSnapshot(runId);
          for (const tree of [pre, post]) {
            const names = git(snapshots, "ls-tree", "-r", "--name-only", tree).toLowerCase();
            assert.notInclude(names, ".env");
          }
          const undone = yield* studio.undoChatTurn({ chatId, runId, confirmed: true });
          assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
          assert.isFalse(existsSync(path.join(worktree, "apps/web/page.ts")));
          assert.strictEqual(
            readFileSync(path.join(worktree, "apps/web/.env"), "utf8"),
            "TOKEN=web-0123456789\n",
          );
          assert.include(
            readdirSync(worktree).map((name) => name.toLowerCase()),
            ".env",
          );

          yield* runTurn(chatId, "req-2", "completed");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Add the page" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.sameMembers(
            committed.ok ? committed.data.leftOut.map((name) => name.toLowerCase()) : [],
            copied,
          );
          assert.deepStrictEqual(
            git(worktree, "show", "--name-only", "--format=", "HEAD").split("\n"),
            [".gitignore", "apps/web/page.ts"],
          );
          const again = yield* studio.commitChatChanges({ chatId, message: "Again" });
          assert.isFalse(again.ok);
          assert.include(again.ok ? "" : again.message, "Zeke left out");
          const status = yield* studio.getChatPrStatus({ chatId });
          assert.isFalse(status.ok && status.data.hasUncommittedChanges);

          const pushed = yield* studio.pushChatBranch({ chatId });
          assert.isTrue(pushed.ok, pushed.ok ? "" : pushed.message);
          const branch = pushed.ok ? pushed.data.branch : "";
          assert.notInclude(
            git(bare, "ls-tree", "-r", "--name-only", branch).toLowerCase(),
            ".env\n",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "refuses to push or open a PR for a commit the agent made of a copy, also after a delete",
    () =>
      Effect.gen(function* () {
        const { repo, bare, harness } = yield* threadWith((workDir, turn) => {
          if (turn === 1) {
            git(workDir, "add", "--force", ".env");
            git(workDir, "commit", "--quiet", "-m", "Oops");
          } else if (turn === 2) {
            git(workDir, "rm", "--quiet", "--cached", ".env");
            git(workDir, "commit", "--quiet", "-m", "Take it out");
          } else {
            git(workDir, "reset", "--quiet", "--soft", "origin/main");
            write(workDir, "page.ts");
            git(workDir, "add", "page.ts");
            git(workDir, "commit", "--quiet", "-m", "Only the page");
          }
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({ repo, privateFiles: choose([".env"]) });
          const { chatId } = yield* newChat(codebaseId);
          for (const request of ["req-1", "req-2"]) {
            yield* runTurn(chatId, request, "completed");
            const refused = yield* studio.pushChatBranch({ chatId });
            assert.isFalse(refused.ok);
            assert.include(refused.ok ? "" : refused.message, "hold .env, a private file");
          }
          assert.strictEqual(git(bare, "branch", "--list"), "* main");
          yield* runTurn(chatId, "req-3", "completed");
          const pushed = yield* studio.pushChatBranch({ chatId });
          assert.isTrue(pushed.ok, pushed.ok ? "" : pushed.message);
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "treats a copy the repo starts tracking as the repo's file, and undo never deletes it",
    () =>
      Effect.gen(function* () {
        const { repo, bare, harness } = yield* threadWith((workDir, turn) => {
          if (turn === 1) {
            // A teammate's commit now ships `.env`; the agent brings it in.
            rmSync(path.join(workDir, ".env"));
            git(workDir, "fetch", "--quiet", "origin");
            git(workDir, "merge", "--quiet", "origin/main");
            write(workDir, "page.ts");
          } else if (turn === 2) {
            // The undo took the merge's files back; its commit is still there.
            git(workDir, "checkout", "--quiet", "HEAD", "--", ".");
          } else {
            write(workDir, ".env", `TOKEN=edited-${turn}\n`);
          }
        });
        const teammate = path.join(path.dirname(repo), "teammate");
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({
            repo,
            privateFiles: choose([".env"]),
            // Runs after the worktree is made, so its base doesn't have the file.
            setupCommand: `git clone --quiet '${bare}' '${teammate}' && cd '${teammate}' && echo TOKEN=public > .env && echo dist/ > .gitignore && git add --all && git -c user.name=T -c user.email=t@example.invalid commit --quiet -m Ship && git push --quiet origin main`,
          });
          const { chatId, worktree } = yield* newChat(codebaseId);
          const merged = yield* runTurn(chatId, "req-1", "completed");
          yield* closedSnapshot(merged);
          const undoneMerge = yield* studio.undoChatTurn({
            chatId,
            runId: merged,
            confirmed: true,
          });
          assert.isTrue(undoneMerge.ok, undoneMerge.ok ? "" : undoneMerge.message);
          assert.strictEqual(readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=public\n");

          yield* runTurn(chatId, "req-2", "completed");
          const edited = yield* runTurn(chatId, "req-3", "completed");
          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.include(summary.ok ? summary.data.files.map((file) => file.path) : [], ".env");
          yield* closedSnapshot(edited);
          const undone = yield* studio.undoChatTurn({ chatId, runId: edited, confirmed: true });
          assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
          assert.strictEqual(readFileSync(path.join(worktree, ".env"), "utf8"), "TOKEN=public\n");

          yield* runTurn(chatId, "req-4", "completed");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Edit it" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.deepStrictEqual(committed.ok && committed.data.leftOut, []);
          assert.include(git(worktree, "show", "--name-only", "--format=", "HEAD"), ".env");
          const pushed = yield* studio.pushChatBranch({ chatId });
          assert.isTrue(pushed.ok, pushed.ok ? "" : pushed.message);
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "follows copies that were moved or renamed: Changes, undo, commit and push leave them alone",
    () =>
      Effect.gen(function* () {
        const { repo, bare, harness } = yield* threadWith((workDir, turn) => {
          if (turn === 1) {
            write(workDir, "apps/web/page.ts");
            git(workDir, "add", "--all");
            git(workDir, "commit", "--quiet", "-m", "Add a page");
          } else if (turn === 2) {
            // Only the old places are ignored, as with anchored patterns.
            writeFileSync(path.join(workDir, ".gitignore"), "/.env\n/apps/web/.env\n");
            git(workDir, "mv", "apps/web", "apps/site");
            renameSync(path.join(workDir, ".env"), path.join(workDir, "settings.bak"));
          } else {
            // Moved AND edited: only the name is left to go by.
            write(workDir, "apps/site/.env", "TOKEN=edited\n");
          }
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({ repo, privateFiles: choose(copied) });
          const { chatId, worktree } = yield* newChat(codebaseId);
          yield* runTurn(chatId, "req-1", "completed");
          const moved = yield* runTurn(chatId, "req-2", "completed");
          const content = (file: string) => readFileSync(path.join(worktree, file), "utf8");
          assert.strictEqual(content("apps/site/.env"), "TOKEN=web-0123456789\n");
          const changed = Effect.gen(function* () {
            const summary = yield* studio.getChatDiffSummary({ chatId });
            return summary.ok ? summary.data.files.map((file) => file.path) : [];
          });
          assert.deepStrictEqual(yield* changed, [".gitignore", "apps/site/page.ts"]);

          const { pre, post } = yield* closedSnapshot(moved);
          const snapshots = path.join(
            (yield* StudioDirectories).scopeDir(scopeA),
            "snapshots",
            chatId,
          );
          for (const tree of [pre, post]) {
            const names = git(snapshots, "ls-tree", "-r", "--name-only", tree);
            assert.notMatch(names, /\.env|settings\.bak/u);
          }
          // Nor does the store hold their content outside a tree, under any name.
          const stored = git(
            snapshots,
            "cat-file",
            "--batch-all-objects",
            "--batch-check=%(objectname)",
          ).split("\n");
          for (const file of copied) {
            assert.notInclude(stored, git(repo, "hash-object", file));
          }
          assert.include(stored, git(worktree, "hash-object", "README.md"));
          const undone = yield* studio.undoChatTurn({ chatId, runId: moved, confirmed: true });
          assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
          assert.isTrue(existsSync(path.join(worktree, "apps/web/page.ts")));
          assert.strictEqual(content("apps/site/.env"), "TOKEN=web-0123456789\n");
          assert.strictEqual(content("settings.bak"), "TOKEN=main-0123456789\n");

          yield* runTurn(chatId, "req-3", "completed");
          assert.notInclude(yield* changed, "apps/site/.env");
          writeFileSync(path.join(worktree, ".gitignore"), "dist/\n");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Move the site" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.sameMembers(committed.ok ? [...committed.data.leftOut] : [], [
            "apps/site/.env",
            "settings.bak",
          ]);
          const pushed = yield* studio.pushChatBranch({ chatId });
          assert.isTrue(pushed.ok, pushed.ok ? "" : pushed.message);
          const branch = pushed.ok ? pushed.data.branch : "";
          assert.notMatch(
            git(bare, "ls-tree", "-r", "--name-only", branch),
            /\.env|settings\.bak/u,
          );

          git(worktree, "add", "settings.bak");
          git(worktree, "commit", "--quiet", "-m", "Oops");
          const refused = yield* studio.pushChatBranch({ chatId });
          assert.isFalse(refused.ok);
          assert.include(refused.ok ? "" : refused.message, "hold settings.bak");
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "knows a moved copy by its content whichever line endings it was rewritten with",
    () =>
      Effect.gen(function* () {
        const windows = "FIRST=0123456789\r\nSECOND=2\r\n";
        const unix = windows.replaceAll("\r\n", "\n");
        const { repo, harness } = yield* threadWith((workDir) => {
          writeFileSync(path.join(workDir, ".gitignore"), "dist/\n");
          for (const [from, to, content] of [
            [".env", "settings.txt", unix],
            ["apps/web/.env", "other.txt", windows],
          ] as const) {
            rmSync(path.join(workDir, from));
            write(workDir, to, content);
          }
        });
        write(repo, ".env", windows);
        write(repo, "apps/web/.env", unix);
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({ repo, privateFiles: choose(copied) });
          const { chatId, worktree } = yield* newChat(codebaseId);
          const runId = yield* runTurn(chatId, "req-1", "completed");
          const moved = ["other.txt", "settings.txt"];

          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.deepStrictEqual(summary.ok && summary.data.files.map((file) => file.path), [
            ".gitignore",
          ]);
          const { post } = yield* closedSnapshot(runId);
          const snapshots = path.join(
            (yield* StudioDirectories).scopeDir(scopeA),
            "snapshots",
            chatId,
          );
          assert.deepStrictEqual(git(snapshots, "ls-tree", "-r", "--name-only", post).split("\n"), [
            ".gitignore",
            "README.md",
          ]);
          const committed = yield* studio.commitChatChanges({ chatId, message: "Ignore less" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.sameMembers(committed.ok ? [...committed.data.leftOut] : [], moved);
          assert.strictEqual(
            git(worktree, "show", "--name-only", "--format=", "HEAD"),
            ".gitignore",
          );
          // Commit and the status that offers it agree that nothing is left.
          const status = yield* studio.getChatPrStatus({ chatId });
          assert.isFalse(status.ok && status.data.hasUncommittedChanges);
          assert.isFalse((yield* studio.commitChatChanges({ chatId, message: "Again" })).ok);
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect(
    "knows a moved copy though the repo has its words with other line endings",
    () =>
      Effect.gen(function* () {
        const unix = "FIRST=0123456789\nSECOND=2\n";
        const { repo, harness } = yield* threadWith((workDir) => {
          rmSync(path.join(workDir, ".env"));
          write(workDir, "settings.txt", unix);
          write(workDir, "a.txt", "a\n");
        });
        write(repo, ".env", unix);
        write(repo, "sample.txt", unix.replaceAll("\n", "\r\n"));
        git(repo, "add", "sample.txt");
        git(repo, "commit", "--quiet", "-m", "Sample");
        git(repo, "push", "--quiet", "origin", "main");
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const codebaseId = yield* attachRepo({ repo, privateFiles: choose([".env"]) });
          const { chatId, worktree } = yield* newChat(codebaseId);
          yield* runTurn(chatId, "req-1", "completed");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Add a" });
          assert.isTrue(committed.ok, committed.ok ? "" : committed.message);
          assert.deepStrictEqual(committed.ok ? committed.data.leftOut : [], ["settings.txt"]);
          assert.strictEqual(git(worktree, "show", "--name-only", "--format=", "HEAD"), "a.txt");
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );
});

describe("private file names", () => {
  it("takes names a Mac takes for one file as one", () => {
    for (const [a, b] of [
      [".env", ".ENV"],
      ["Straße/.env", "STRASSE/.env"],
      ["ſite/.env", "Site/.env"],
      ["caf\u00e9/.env", "cafe\u0301/.env"],
      ["\u212aeys/.env", "keys/.env"],
    ] as const) {
      assert.strictEqual(privatePathKey(a), privatePathKey(b));
    }
    assert.notStrictEqual(privatePathKey(".env"), privatePathKey(".env.local"));
  });
});
