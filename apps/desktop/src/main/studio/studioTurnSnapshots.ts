import type { StudioScope } from "@zeke/shared";
import { Deferred, Effect } from "effect";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import path from "node:path";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";
import type {
  StudioAnswer,
  StudioTurnSnapshotSummary,
  StudioUndoChatTurnResult,
} from "../../studioIpc.ts";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { isGitTreeOid } from "./store/studioCheckpointOps.ts";
import type { StudioCodingTurnSnapshot, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import type { ChatGitFolder, ChatWorktreeContext } from "./studioChatWorktree.ts";
import { runStudioGitCommand } from "./studioGitCommand.ts";
import {
  forgetIndexPaths,
  listIndexEntries,
  pickLikelyCopies,
  pickPrivateCopies,
  makeSameFileTest,
  privateCopiesAmongFiles,
} from "./studioPrivatePaths.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import { checkoutLeaseKey, type StudioCheckoutLeases } from "./studioWorktrees.ts";

/**
 * Undo for a coding turn, kept apart from the person's repository.
 *
 * Right before a Git-backed turn starts, the checkout's tracked and untracked
 * (not ignored) files are written as a tree into a private bare object store
 * at `<scopeDir>/snapshots/<chatId>/`, with `GIT_DIR`, `GIT_WORK_TREE`, and
 * `GIT_INDEX_FILE` all pointing at Studio's own files, so the person's
 * `.git` (index, HEAD, branches, reflog, `git status`) is never read or
 * written. The same happens when the turn ends. Undoing puts the checkout
 * back to the turn's starting tree with `read-tree --reset -u` from an index
 * of what is there now, so files the turn added go, files it changed or
 * removed come back, and ignored files (`node_modules/`) and `.git` are never
 * touched. The person's global and system Git config is not read, so their
 * filters, hooks, and line-ending settings never touch Studio's copy; only
 * the ignore list it names is, or a file ignored by that alone would get in.
 *
 * Every step is best effort for the turn itself: a snapshot that cannot be
 * taken (no Git, a timeout) never fails or delays a run beyond its timeout.
 */

const captureTimeoutMillis = 60_000;
const restoreTimeoutMillis = 120_000;
/** How long a list waits for a finished turn's closing snapshot. */
const listWaitMillis = 20_000;
const maxSnapshotsListed = 200;

export const snapshotsRootDir = (scopeDir: string): string => path.join(scopeDir, "snapshots");

export const chatSnapshotDir = (scopeDir: string, chatId: string): string | null =>
  isSafeIdSegment(chatId) ? path.join(snapshotsRootDir(scopeDir), chatId) : null;

/** What the window needs to offer Undo turn: whether the turn changed files, and whether it was undone. */
export const summarizeTurnSnapshot = (
  row: StudioCodingTurnSnapshot,
): StudioTurnSnapshotSummary => ({
  runId: row.runId,
  changedFiles: row.postTreeOid !== null && row.postTreeOid !== row.preTreeOid,
  restored: row.restoredAt !== null,
  restoredAt: row.restoredAt,
});

export interface StudioTurnSnapshotsDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly leases: StudioCheckoutLeases;
  readonly readContext: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<ChatWorktreeContext | null>;
  readonly gitFolderOfContext: (ctx: ChatWorktreeContext) => Effect.Effect<ChatGitFolder | null>;
  /** Fires after a closing snapshot commits so slow captures still surface Undo turn live. */
  readonly onTurnSnapshotUpdated?: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
}

interface ShadowPaths {
  readonly gitDir: string;
  readonly persistentIndex: string;
}

type CaptureResult =
  | { readonly ok: true; readonly treeOid: string; readonly indexFile: string }
  | { readonly ok: false; readonly message: string };

const chatKey = (scope: StudioScope, chatId: string) => `${scopeKeyOf(scope)}\0${chatId}`;

const isolatedEnv = (
  paths: ShadowPaths,
  workDir: string,
  indexFile: string,
): Readonly<Record<string, string>> => ({
  GIT_DIR: paths.gitDir,
  GIT_WORK_TREE: workDir,
  GIT_INDEX_FILE: indexFile,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
});

const removeQuietly = (filePath: string): Effect.Effect<void> =>
  Effect.promise(() => rm(filePath, { force: true }).catch(() => undefined));

/** Keeps a just-used index as the store's own, for the next snapshot's speed. */
const keepIndex = (paths: ShadowPaths, indexFile: string): Effect.Effect<void> =>
  Effect.tryPromise(() => rename(indexFile, paths.persistentIndex)).pipe(
    Effect.catch(() => removeQuietly(indexFile)),
  );

/** The person's own ignore list (`core.excludesFile`), wherever Git reads it for `folder`. */
const readPersonalExcludes = (git: string, folder: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const configured = yield* runStudioGitCommand(
      git,
      ["config", "--type=path", "--get", "core.excludesFile"],
      { cwd: folder, maxStdoutBytes: 8 * 1024, readOnly: true, env: {} },
    );
    const configHome = process.env.XDG_CONFIG_HOME;
    const excludesFile = configured.ok
      ? configured.stdout.replace(/\n$/u, "")
      : path.join(
          configHome !== undefined && configHome !== ""
            ? configHome
            : path.join(homedir(), ".config"),
          "git",
          "ignore",
        );
    return excludesFile === ""
      ? ""
      : yield* Effect.tryPromise(() => readFile(path.resolve(folder, excludesFile), "utf8")).pipe(
          Effect.orElseSucceed(() => ""),
        );
  });

/** Makes the chat's private bare store once; later calls only refresh its excludes. */
const ensureShadow = (
  git: string,
  paths: ShadowPaths,
  folder: ChatGitFolder,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const root = path.dirname(paths.gitDir);
    yield* Effect.tryPromise(() => mkdir(root, { recursive: true, mode: 0o700 }));
    const head = yield* Effect.tryPromise(() => readFile(path.join(paths.gitDir, "HEAD"))).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!head) {
      const init = yield* runStudioGitCommand(git, ["init", "--bare", "--quiet", paths.gitDir], {
        cwd: root,
        timeoutMillis: captureTimeoutMillis,
        env: { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (!init.ok) {
        return false;
      }
      for (const [key, value] of [
        ["gc.auto", "0"],
        ["core.autocrlf", "false"],
        ["core.fsmonitor", "false"],
        ["core.untrackedCache", "false"],
      ] as const) {
        yield* runStudioGitCommand(git, ["config", key, value], {
          cwd: root,
          timeoutMillis: captureTimeoutMillis,
          env: { GIT_DIR: paths.gitDir, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
        });
      }
    }
    // What the person's Git ignores still applies, from the repository's own excludes and
    // from their personal list, since a private file (`.env`) may be ignored by that alone.
    // `.git` never enters a snapshot.
    const personalExcludes = yield* readPersonalExcludes(git, folder.folder);
    const repoExcludes =
      folder.codebase.gitCommonDir === null
        ? ""
        : yield* Effect.tryPromise(() =>
            readFile(path.join(folder.codebase.gitCommonDir!, "info", "exclude"), "utf8"),
          ).pipe(Effect.orElseSucceed(() => ""));
    yield* Effect.tryPromise(async () => {
      await mkdir(path.join(paths.gitDir, "info"), { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(paths.gitDir, "info", "exclude"),
        `.git\n${personalExcludes.slice(0, 64 * 1024)}\n${repoExcludes.slice(0, 64 * 1024)}`,
        { mode: 0o600 },
      );
    }).pipe(Effect.ignore);
    return true;
  }).pipe(Effect.orElseSucceed(() => false));

const waitForCancel = (isCancelled: () => boolean): Effect.Effect<"cancelled"> =>
  Effect.gen(function* () {
    while (!isCancelled()) {
      yield* Effect.sleep(200);
    }
    return "cancelled" as const;
  });

const removeIndexFiles = (indexFile: string): Effect.Effect<void> =>
  removeQuietly(indexFile).pipe(Effect.andThen(removeQuietly(`${indexFile}.lock`)));

/** Files the store's index doesn't have yet and Git doesn't ignore; `null` when Git can't say. */
const listNewFiles = (
  git: string,
  workDir: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<ReadonlyArray<string> | null> =>
  runStudioGitCommand(git, ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: workDir,
    timeoutMillis: captureTimeoutMillis,
    maxStdoutBytes: 128 * 1024 * 1024,
    readOnly: true,
    env,
  }).pipe(
    Effect.map((result) =>
      result.ok && !result.truncated
        ? result.stdout.split("\0").filter((name) => name !== "" && !name.endsWith("/"))
        : null,
    ),
  );

/**
 * Writes what the folder holds now as a tree in the private store, using a
 * copy of the store's own index (kept for speed: unchanged files are not
 * hashed again) that only replaces it once the tree is written.
 */
const captureTree = (
  folder: Pick<ChatGitFolder, "git" | "folder" | "privateCopies">,
  paths: ShadowPaths,
  tag: string,
): Effect.Effect<CaptureResult> =>
  Effect.gen(function* () {
    const { git, folder: workDir } = folder;
    const indexFile = path.join(paths.gitDir, `index-${tag}`);
    let handedOff = false;
    return yield* Effect.gen(function* () {
      yield* Effect.tryPromise(() => copyFile(paths.persistentIndex, indexFile)).pipe(
        Effect.ignore,
      );
      const env = isolatedEnv(paths, workDir, indexFile);
      // Drop entries that now match `.gitignore` / `info/exclude` so newly ignored
      // files are never retained in the shadow index or reverted by `read-tree --reset -u`.
      const ignored = yield* runStudioGitCommand(
        git,
        ["ls-files", "-i", "-c", "-z", "--exclude-standard"],
        {
          cwd: workDir,
          timeoutMillis: captureTimeoutMillis,
          maxStdoutBytes: 2 * 1024 * 1024,
          readOnly: true,
          env,
        },
      );
      if (!ignored.ok || ignored.truncated) {
        yield* removeIndexFiles(indexFile);
        return {
          ok: false as const,
          message: ignored.stderr || "Could not check ignored files.",
        };
      }
      if (ignored.stdout.length > 0) {
        const dropped = yield* runStudioGitCommand(
          git,
          ["update-index", "--force-remove", "-z", "--stdin"],
          {
            cwd: workDir,
            timeoutMillis: captureTimeoutMillis,
            maxStdoutBytes: 64 * 1024,
            input: ignored.stdout,
            env,
          },
        );
        if (!dropped.ok) {
          yield* removeIndexFiles(indexFile);
          return {
            ok: false as const,
            message: dropped.stderr || "Could not update ignored files.",
          };
        }
      }
      // Found before `git add`, which writes the content of all it adds into the store, for good.
      // `.gitignore` may have stopped covering a copied `.env` during the turn, or it was moved.
      const copies = folder.privateCopies;
      const hidden =
        copies.files.length === 0
          ? new Set<string>()
          : yield* listNewFiles(git, workDir, env).pipe(
              Effect.flatMap((names) =>
                names === null
                  ? Effect.succeed(null)
                  : privateCopiesAmongFiles(git, workDir, copies, names),
              ),
            );
      if (hidden === null) {
        yield* removeIndexFiles(indexFile);
        return { ok: false as const, message: "Could not look for private files." };
      }
      const add = yield* runStudioGitCommand(
        git,
        ["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"],
        {
          cwd: workDir,
          timeoutMillis: captureTimeoutMillis,
          maxStdoutBytes: 64 * 1024,
          input: [".", ...Array.from(hidden, (name) => `:(top,exclude,literal)${name}`)]
            .map((spec) => `${spec}\0`)
            .join(""),
          env: { ...env, GIT_LITERAL_PATHSPECS: "0" },
        },
      );
      if (!add.ok) {
        yield* removeIndexFiles(indexFile);
        return { ok: false as const, message: add.stderr || "Could not read the folder." };
      }
      // Once more by what was added: a file may have been moved or rewritten in the meantime.
      if (copies.files.length > 0) {
        const entries = yield* listIndexEntries(git, workDir, env);
        const names =
          entries === null
            ? null
            : yield* pickPrivateCopies({ git, folder: workDir, copies, entries });
        if (names === null || !(yield* forgetIndexPaths({ git, folder: workDir, names, env }))) {
          yield* removeIndexFiles(indexFile);
          return { ok: false as const, message: "Could not leave out private files." };
        }
      }
      const tree = yield* runStudioGitCommand(git, ["write-tree"], {
        cwd: workDir,
        timeoutMillis: captureTimeoutMillis,
        maxStdoutBytes: 4 * 1024,
        env,
      });
      const treeOid = tree.stdout.trim();
      if (!tree.ok || !isGitTreeOid(treeOid)) {
        yield* removeIndexFiles(indexFile);
        return { ok: false as const, message: tree.stderr || "Could not save the folder." };
      }
      handedOff = true;
      return { ok: true as const, treeOid, indexFile };
    }).pipe(Effect.onInterrupt(() => (handedOff ? Effect.void : removeIndexFiles(indexFile))));
  });

/**
 * Excludes paths that are *currently* ignored in the folder from `preTreeOid`
 * before `read-tree --reset -u`, so a file that existed before the turn and
 * was later added to `.gitignore` and edited is never silently overwritten.
 * Copied private files the branch doesn't track go too, and any other one the
 * tree lacks leaves `currentIndex`, so undo never writes or deletes a copy.
 * Fails closed (`{ ok: false }`) if inspection or filtering fails or truncates,
 * so undo stops safely instead of falling back to an unfiltered tree.
 */
const prepareRestoreTree = (
  folder: Pick<ChatGitFolder, "git" | "folder" | "privateCopies">,
  paths: ShadowPaths,
  preTreeOid: string,
  currentIndex: string,
  tag: string,
): Effect.Effect<{ readonly ok: true; readonly treeOid: string } | { readonly ok: false }> =>
  Effect.gen(function* () {
    const { git, folder: workDir } = folder;
    const tempIndex = path.join(paths.gitDir, `index-${tag}-target`);
    const env = isolatedEnv(paths, workDir, tempIndex);
    return yield* Effect.gen(function* () {
      const read = yield* runStudioGitCommand(git, ["read-tree", preTreeOid], {
        cwd: workDir,
        timeoutMillis: captureTimeoutMillis,
        maxStdoutBytes: 64 * 1024,
        env,
      });
      if (!read.ok) {
        return { ok: false as const };
      }
      const ignored = yield* runStudioGitCommand(
        git,
        ["ls-files", "-i", "-c", "-z", "--exclude-standard"],
        {
          cwd: workDir,
          timeoutMillis: captureTimeoutMillis,
          maxStdoutBytes: 2 * 1024 * 1024,
          readOnly: true,
          env,
        },
      );
      if (!ignored.ok || ignored.truncated) {
        return { ok: false as const };
      }
      const droppedNames = ignored.stdout.split("\0").filter((name) => name !== "");
      const copies = folder.privateCopies;
      if (copies.files.length > 0) {
        const currentEnv = isolatedEnv(paths, workDir, currentIndex);
        const target = yield* listIndexEntries(git, workDir, env);
        const current = yield* listIndexEntries(git, workDir, currentEnv);
        if (target === null || current === null) {
          return { ok: false as const };
        }
        const isInTarget = makeSameFileTest(
          workDir,
          target.map((entry) => entry.name),
        );
        const names = pickLikelyCopies(workDir, copies, current)
          .map((entry) => entry.name)
          .filter((name) => !isInTarget(name));
        if (!(yield* forgetIndexPaths({ git, folder: workDir, names, env: currentEnv }))) {
          return { ok: false as const };
        }
        droppedNames.push(
          ...(yield* pickPrivateCopies({ git, folder: workDir, copies, entries: target })),
        );
      }
      if (droppedNames.length === 0) {
        return { ok: true as const, treeOid: preTreeOid };
      }
      if (!(yield* forgetIndexPaths({ git, folder: workDir, names: droppedNames, env }))) {
        return { ok: false as const };
      }
      const written = yield* runStudioGitCommand(git, ["write-tree"], {
        cwd: workDir,
        timeoutMillis: captureTimeoutMillis,
        maxStdoutBytes: 4 * 1024,
        env,
      });
      const filteredOid = written.stdout.trim();
      return written.ok && isGitTreeOid(filteredOid)
        ? { ok: true as const, treeOid: filteredOid }
        : { ok: false as const };
    }).pipe(Effect.ensuring(removeIndexFiles(tempIndex)));
  });

const invalid = (message: string) => ({
  ok: false as const,
  error: "invalid_state" as const,
  message,
});

const awaitDeferred = (pending: Deferred.Deferred<void> | undefined): Effect.Effect<void> =>
  pending === undefined
    ? Effect.void
    : Deferred.await(pending).pipe(Effect.timeoutOption(listWaitMillis), Effect.asVoid);

export const makeStudioTurnSnapshots = (deps: StudioTurnSnapshotsDeps) => {
  const { store, directories, leases } = deps;
  /** Closing snapshots still being taken, per chat AND per checkout workDir. */
  const closing = new Map<string, Deferred.Deferred<void>>();
  const closingByCheckout = new Map<string, Deferred.Deferred<void>>();
  /** Turns whose starting tree was taken this session, so only they get a closing one. */
  const opened = new Map<
    string,
    { readonly scope: StudioScope; readonly chatId: string; readonly workDir: string }
  >();

  const shadowPathsOf = (scope: StudioScope, chatId: string): ShadowPaths | null => {
    const gitDir = chatSnapshotDir(directories.scopeDir(scope), chatId);
    return gitDir === null ? null : { gitDir, persistentIndex: path.join(gitDir, "index") };
  };

  const awaitClosing = (
    scope: StudioScope,
    chatId: string,
    workDir?: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* awaitDeferred(closing.get(chatKey(scope, chatId)));
      if (workDir !== undefined) {
        yield* awaitDeferred(closingByCheckout.get(workDir));
      }
    });

  /** The chat's verified Git checkout, under no lock. `null` for a thread without one. */
  const gitFolderOf = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<{ readonly ctx: ChatWorktreeContext; readonly folder: ChatGitFolder } | null> =>
    Effect.gen(function* () {
      const ctx = yield* deps.readContext(scope, chatId);
      if (ctx === null || ctx.codebase === undefined || !ctx.codebase.isGitRepo) {
        return null;
      }
      const folder = yield* deps.gitFolderOfContext(ctx);
      return folder === null ? null : { ctx, folder };
    });

  /**
   * Takes the starting tree of a turn about to run in `workDir`, under the
   * repository's checkout lease. A no-op for a thread that is not Git-backed,
   * when `workDir` is not its verified checkout, or when Git is missing.
   */
  const captureTurnStart = (
    scope: StudioScope,
    chatId: string,
    runId: string,
    workDir: string,
    isCancelled?: () => boolean,
  ): Effect.Effect<void> => {
    const work = Effect.gen(function* () {
      yield* awaitClosing(scope, chatId, workDir);
      yield* settleFinishedTurns(scope, chatId);
      const found = yield* gitFolderOf(scope, chatId);
      const paths = shadowPathsOf(scope, chatId);
      if (found === null || paths === null || found.folder.folder !== workDir) {
        return;
      }
      const { folder } = found;
      yield* leases.withCheckoutLease(
        checkoutLeaseKey(folder.codebase),
        Effect.gen(function* () {
          if (isCancelled?.() === true) {
            return;
          }
          if (!(yield* ensureShadow(folder.git, paths, folder))) {
            return;
          }
          const captured = yield* captureTree(folder, paths, runId);
          if (!captured.ok) {
            yield* Effect.logWarning(
              `Studio could not take a turn's starting snapshot: ${captured.message}`,
            );
            return;
          }
          if (isCancelled?.() === true) {
            yield* removeIndexFiles(captured.indexFile);
            return;
          }
          yield* keepIndex(paths, captured.indexFile);
          yield* store.recordTurnSnapshot(scope, {
            runId,
            chatId,
            codebaseId: folder.codebase.codebaseId,
            workDir,
            preTreeOid: captured.treeOid,
          });
          opened.set(runId, { scope, chatId, workDir });
        }),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Studio could not take a turn's starting snapshot: ${String(error)}`),
      ),
    );
    if (isCancelled === undefined) {
      return work;
    }
    return Effect.raceFirst(work, waitForCancel(isCancelled)).pipe(Effect.asVoid);
  };

  /**
   * Starts a finished turn's (completed, failed, or stopped) closing
   * snapshot: registers it at once, so lists and the next turn (on this chat
   * OR on another thread sharing a Main folder) wait for it, and returns the
   * slow work for the caller to run in the background. `null` when the turn's
   * starting snapshot was never taken.
   */
  const beginTurnEnd = (
    scope: StudioScope,
    chatId: string,
    runId: string,
  ): Effect.Effect<Effect.Effect<void> | null> => {
    const openEntry = opened.get(runId);
    if (openEntry === undefined) {
      return Effect.succeed(null);
    }
    opened.delete(runId);
    const key = chatKey(scope, chatId);
    const workDirKey = openEntry.workDir;
    return Effect.map(Deferred.make<void>(), (done) => {
      closing.set(key, done);
      closingByCheckout.set(workDirKey, done);
      let committed = false;
      return Effect.gen(function* () {
        const row = yield* store.getTurnSnapshot(scope, runId);
        const paths = shadowPathsOf(scope, chatId);
        const found = yield* gitFolderOf(scope, chatId);
        if (
          row === undefined ||
          paths === null ||
          found === null ||
          found.folder.folder !== row.workDir
        ) {
          return;
        }
        const { folder } = found;
        yield* leases.withCheckoutLease(
          checkoutLeaseKey(folder.codebase),
          Effect.gen(function* () {
            const captured = yield* captureTree(folder, paths, `${runId}-end`);
            if (!captured.ok) {
              return;
            }
            yield* keepIndex(paths, captured.indexFile);
            yield* store.completeTurnSnapshot(scope, runId, captured.treeOid);
            committed = true;
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Studio could not take a turn's closing snapshot: ${String(error)}`),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            if (closing.get(key) === done) {
              closing.delete(key);
            }
            if (closingByCheckout.get(workDirKey) === done) {
              closingByCheckout.delete(workDirKey);
            }
            yield* Deferred.succeed(done, undefined);
            if (committed && deps.onTurnSnapshotUpdated !== undefined) {
              yield* deps
                .onTurnSnapshotUpdated(scope, chatId)
                .pipe(Effect.orElseSucceed(() => undefined));
            }
          }),
        ),
      );
    });
  };

  /** Removes a never-dispatched/dropped turn so later edits are never attributed to it. */
  const discardOpenTurn = (runId: string): void => {
    opened.delete(runId);
  };

  /** Closes an already-dispatched turn by `runId` (e.g. on `runner_crashed`). */
  const beginTurnEndByRunId = (runId: string): Effect.Effect<Effect.Effect<void> | null> => {
    const entry = opened.get(runId);
    return entry === undefined
      ? Effect.succeed(null)
      : beginTurnEnd(entry.scope, entry.chatId, runId);
  };

  /** Takes a finished turn's closing snapshot and waits for it (tests, recovery). */
  const captureTurnEnd = (scope: StudioScope, chatId: string, runId: string): Effect.Effect<void> =>
    beginTurnEnd(scope, chatId, runId).pipe(
      Effect.flatMap((work) => (work === null ? Effect.void : work)),
    );

  /**
   * Takes, now, the closing snapshot of any of the chat's turns that already
   * finished but whose finish was not handled yet, then waits for any in
   * flight, so a list or an undo never sees a finished turn without one.
   */
  const settleFinishedTurns = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = scopeKeyOf(scope);
      for (const [runId, entry] of Array.from(opened)) {
        if (entry.chatId !== chatId || scopeKeyOf(entry.scope) !== key) {
          continue;
        }
        const run = yield* store.getRun(scope, runId).pipe(Effect.orElseSucceed(() => undefined));
        if (run !== undefined && isTerminalRunStatus(run.status)) {
          const work = yield* beginTurnEnd(scope, chatId, runId);
          if (work !== null) {
            yield* work;
          }
        }
      }
      yield* awaitClosing(scope, chatId);
    });

  /** Whether a closing snapshot is due for `runId` (its turn's starting one was taken). */
  const hasOpenTurn = (runId: string): boolean => opened.has(runId);

  const listForChat = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<ReadonlyArray<StudioTurnSnapshotSummary>, unknown> =>
    Effect.gen(function* () {
      yield* settleFinishedTurns(scope, chatId);
      const active = yield* gitFolderOf(scope, chatId);
      if (active === null) {
        return [];
      }
      const rows = yield* store.listChatTurnSnapshots(scope, chatId, maxSnapshotsListed);
      return rows.filter((row) => row.workDir === active.folder.folder).map(summarizeTurnSnapshot);
    });

  /**
   * Puts the thread's checkout back to how it was before `runId`'s turn.
   * When files changed after the turn ended (a later turn, or the person),
   * answers `needsConfirmation` until called with `confirmed: true`. The
   * caller holds the thread's Git action lock; this takes the repository's
   * checkout lease before checking the folder.
   */
  const undoTurn = (
    ctx: ChatWorktreeContext,
    runId: string,
    confirmed: boolean,
  ): Effect.Effect<StudioAnswer<StudioUndoChatTurnResult>> =>
    Effect.gen(function* () {
      const { scope, chat } = ctx;
      yield* settleFinishedTurns(scope, chat.chatId);
      const row = yield* store
        .getTurnSnapshot(scope, runId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (row === undefined || row.chatId !== chat.chatId) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "This turn can't be undone.",
        };
      }
      if (row.restoredAt !== null) {
        return invalid("This turn was already undone.");
      }
      if (row.postTreeOid === null || row.postTreeOid === row.preTreeOid) {
        return invalid("This turn didn't change any files.");
      }
      if (!isGitTreeOid(row.preTreeOid) || !isGitTreeOid(row.postTreeOid)) {
        return invalid("This turn's snapshot is damaged and can't be undone.");
      }
      yield* awaitClosing(scope, chat.chatId, row.workDir);
      const paths = shadowPathsOf(scope, chat.chatId);
      if (ctx.codebase === undefined || !ctx.codebase.isGitRepo || paths === null) {
        return invalid("This thread doesn't work in a Git checkout.");
      }
      const postTreeOid = row.postTreeOid;
      return yield* leases.withCheckoutLease(
        checkoutLeaseKey(ctx.codebase),
        Effect.gen(function* () {
          const folder = yield* deps.gitFolderOfContext(ctx);
          if (folder === null || folder.folder !== row.workDir) {
            return invalid("This thread's folder changed since that turn, so it can't be undone.");
          }
          const current = yield* captureTree(folder, paths, `${runId}-undo`);
          if (!current.ok) {
            return {
              ok: false as const,
              error: "internal_error" as const,
              message: "Couldn't read this folder to undo the turn.",
            };
          }
          let indexHandedOff = false;
          return yield* Effect.gen(function* () {
            if (current.treeOid !== postTreeOid && !confirmed) {
              const diff = yield* runStudioGitCommand(
                folder.git,
                ["diff-tree", "-r", "-z", "--name-only", postTreeOid, current.treeOid],
                {
                  cwd: row.workDir,
                  timeoutMillis: captureTimeoutMillis,
                  readOnly: true,
                  env: isolatedEnv(paths, row.workDir, current.indexFile),
                },
              );
              yield* removeIndexFiles(current.indexFile);
              indexHandedOff = true;
              const changedFilesCount = diff.stdout
                .split("\0")
                .filter((entry) => entry !== "").length;
              return {
                ok: true as const,
                data: {
                  restored: false,
                  needsConfirmation: true,
                  changedFilesCount: Math.max(1, changedFilesCount),
                },
              };
            }
            // Exclude currently ignored paths from the target tree so edits to files
            // added to `.gitignore` during or after the turn are never silently overwritten.
            const restoreTarget = yield* prepareRestoreTree(
              folder,
              paths,
              row.preTreeOid,
              current.indexFile,
              runId,
            );
            if (!restoreTarget.ok) {
              yield* removeIndexFiles(current.indexFile);
              indexHandedOff = true;
              return {
                ok: false as const,
                error: "internal_error" as const,
                message:
                  "Couldn't verify ignored files before undoing. Your files were left as they are.",
              };
            }
            // The index holds what is there now, so this removes what the turn (and
            // anything after it) added and brings back what it changed or removed.
            const restored = yield* runStudioGitCommand(
              folder.git,
              ["read-tree", "--reset", "-u", restoreTarget.treeOid],
              {
                cwd: row.workDir,
                timeoutMillis: restoreTimeoutMillis,
                env: isolatedEnv(paths, row.workDir, current.indexFile),
              },
            );
            if (!restored.ok) {
              yield* removeIndexFiles(current.indexFile);
              indexHandedOff = true;
              return {
                ok: false as const,
                error: "internal_error" as const,
                message: "Couldn't undo this turn. Your files were left as they are.",
              };
            }
            yield* keepIndex(paths, current.indexFile);
            indexHandedOff = true;
            const restoredAt = new Date().toISOString();
            yield* store
              .markTurnSnapshotRestored(scope, runId, restoredAt)
              .pipe(Effect.orElseSucceed(() => undefined));
            // Later turns' changes in the SAME checkout were undone with it; turns
            // in other attached checkouts remain untouched and undoable.
            const later = yield* store
              .listChatTurnSnapshots(scope, chat.chatId, maxSnapshotsListed)
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioCodingTurnSnapshot>));
            for (const entry of later) {
              if (
                entry.workDir === row.workDir &&
                entry.createdAt > row.createdAt &&
                entry.restoredAt === null
              ) {
                yield* store
                  .markTurnSnapshotRestored(scope, entry.runId, restoredAt)
                  .pipe(Effect.orElseSucceed(() => undefined));
              }
            }
            return {
              ok: true as const,
              data: { restored: true, needsConfirmation: false, changedFilesCount: 0 },
            };
          }).pipe(
            Effect.onInterrupt(() =>
              indexHandedOff ? Effect.void : removeIndexFiles(current.indexFile),
            ),
          );
        }),
      );
    });

  /** Removes a deleted chat's private store after awaiting any in-flight closing snapshot. */
  const removeChatSnapshots = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const [runId, entry] of opened) {
        if (entry.chatId === chatId && scopeKeyOf(entry.scope) === scopeKeyOf(scope)) {
          opened.delete(runId);
        }
      }
      yield* awaitClosing(scope, chatId);
      const paths = shadowPathsOf(scope, chatId);
      if (paths !== null) {
        yield* Effect.promise(() =>
          rm(paths.gitDir, { recursive: true, force: true }).catch(() => undefined),
        );
      }
    });

  return {
    captureTurnStart,
    beginTurnEnd,
    beginTurnEndByRunId,
    discardOpenTurn,
    captureTurnEnd,
    hasOpenTurn,
    listForChat,
    undoTurn,
    removeChatSnapshots,
  };
};

export type StudioTurnSnapshots = ReturnType<typeof makeStudioTurnSnapshots>;
