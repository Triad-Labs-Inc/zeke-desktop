import type { StudioChat, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin, type StudioPermissionMode } from "@zeke/shared/studioState";
import { resolveStudioSettings, type ResolvedStudioSettingsValue } from "@zeke/shared/studioTitles";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { readdirSync, realpathSync, rmdirSync } from "node:fs";
import { cp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { lstatIfExists } from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  isWithinDirectoryCaseInsensitive,
} from "../../studio/pathContainment.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { canonicalizeCodebaseFolder, discoverGitInfo } from "./studioCodebases.ts";
import { makeKeyedEffectLock } from "./studioLibraryPromotion.ts";
import {
  type DetectedProjectKind,
  hasActiveGitLock,
  scanDirectChildProjects,
  scanWorkDirProjects,
} from "./studioProjectDetect.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Auto-management of repositories cloned and multi-file code projects
 * scaffolded inside general Studio threads (Paper boards 01, 02, R2, R3):
 *
 * - Before a general thread starts a run, resolves the configured managed
 *   Codebases root (`<scopeDir>/codebases` or custom folder), snapshots its
 *   existing child names when direct writes are permitted (`full_access` + custom
 *   folder), and builds upfront guidance + Turn-2 continuity notes for any
 *   managed codebases this thread already created in the same project.
 * - When a run finishes, registers a synchronous per-chat promotion barrier
 *   BEFORE the scheduler slot frees so queued or rapid follow-up turns, post-run
 *   Library capture, and chat deletion all await promotion cleanly.
 */

const maxPendingRunSnapshots = 256;
const maxMovedNotesPerChat = 16;
const maxUniqueFolderAttempts = 100;

interface ResolvedManagedRoot {
  readonly rootDir: string;
  readonly isCustom: boolean;
  readonly settings: ResolvedStudioSettingsValue;
}

interface PendingRunSnapshot {
  readonly scopeKey: string;
  readonly chatId: string;
  readonly rootDir: string;
  readonly beforeEntries: ReadonlySet<string>;
}

interface PromotedMoveNote {
  readonly codebaseId: string;
  readonly name: string;
  readonly fromRel: string;
  readonly toPath: string;
}

export interface AutoCodebasesRunPrep {
  /** Thread-owned managed codebases (same project, unarchived) writable on follow-up turns. */
  readonly threadCodebases: ReadonlyArray<StudioProjectCodebase>;
  /** Extra context blocks (`<studio_codebase_storage>`, `<thread_managed_codebases>`). */
  readonly contextNotes: ReadonlyArray<string>;
}

export interface StudioAutoCodebasesDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly withChatFileLock?: <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly isScopeOpen?: (scopeKey: string) => boolean;
  readonly isChatDeleting?: (scopeKey: string, chatId: string) => boolean;
  readonly gitBinary?: string | null;
}

const sanitizeNoteText = (raw: string): string =>
  raw
    .replace(/[\p{Cc}\u2028\u2029<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const sanitizeFolderBaseName = (raw: string): string => {
  const cleaned = raw
    .trim()
    .replaceAll(/[\\/:\0]/gu, "-")
    .replace(/^\.+/u, "")
    .replace(/\s+/gu, "-")
    .slice(0, 80);
  return cleaned.length === 0 || cleaned === "." || cleaned === ".." ? "project" : cleaned;
};

const safeReaddirSet = (dir: string): ReadonlySet<string> => {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
};

const pathsOverlap = (a: string, b: string): boolean =>
  isWithinDirectoryCaseInsensitive(a, b) || isWithinDirectoryCaseInsensitive(b, a);

const overlapsAnyCodebase = (
  candidate: string,
  codebases: ReadonlyArray<StudioProjectCodebase>,
): boolean => codebases.some((cb) => pathsOverlap(candidate, cb.rootPath));

const pickUniqueDestinationPath = (
  managedRoot: string,
  rawName: string,
  existingCodebases: ReadonlyArray<StudioProjectCodebase>,
): string | null => {
  const base = sanitizeFolderBaseName(rawName);
  for (let suffix = 1; suffix <= maxUniqueFolderAttempts; suffix += 1) {
    const name = suffix === 1 ? base : `${base}-${suffix}`;
    const candidate = path.join(managedRoot, name);
    if (
      lstatIfExists(candidate) === undefined &&
      !overlapsAnyCodebase(candidate, existingCodebases)
    ) {
      return candidate;
    }
  }
  return null;
};

const isExdevError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EXDEV";

/**
 * Moves a verified directory `src` into `dest` (which must not exist yet)
 * asynchronously so cross-volume copies never block Electron's Main event loop.
 * Once `dest` is atomically published, cleanup of `src` is best-effort so a
 * cleanup error never leaves an unregistered orphan at `dest`.
 */
const moveDirectorySafelyAsync = async (src: string, dest: string): Promise<void> => {
  try {
    await rename(src, dest);
    return;
  } catch (error) {
    if (!isExdevError(error)) {
      throw error;
    }
  }
  const staging = path.join(path.dirname(dest), `.stage-move-${randomUUID().slice(0, 8)}`);
  try {
    await cp(src, staging, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
    });
    await rename(staging, dest);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  await rm(src, { recursive: true, force: true }).catch(() => undefined);
};

const buildStorageGuidanceNote = (
  managed: ResolvedManagedRoot,
  allowDirectPlacement: boolean,
): string => {
  const managedKinds =
    managed.settings.autoManageClonedRepos && managed.settings.autoManageCreatedProjects
      ? "repositories you clone and new multi-file code projects you scaffold"
      : managed.settings.autoManageClonedRepos
        ? "repositories you clone"
        : "new multi-file code projects you scaffold";
  const safeRoot = sanitizeNoteText(managed.rootDir);
  // Only invite direct writes when the agent can write outside `work/` into a
  // custom storage folder AND no other run currently owns direct placement there.
  if (allowDirectPlacement) {
    return [
      "<studio_codebase_storage>",
      `Studio manages ${managedKinds} in: ${safeRoot}`,
      `Place ${managedKinds} in their own subfolder directly inside ${safeRoot}/<name>/ so they register in Studio Codebases instead of the file Library.`,
      "Keep documents, reports, and single throwaway helper scripts in your current working folder.",
      "</studio_codebase_storage>",
    ].join("\n");
  }
  return [
    "<studio_codebase_storage>",
    `Place ${managedKinds} in their own dedicated subfolder in your working folder (for example ./<name>/).`,
    `After your turn finishes, Studio automatically moves them to ${safeRoot} and registers them in Codebases so the file Library stays focused on deliverables.`,
    "Keep documents, reports, and single throwaway helper scripts in your working folder.",
    "</studio_codebase_storage>",
  ].join("\n");
};

const buildThreadManagedCodebasesNote = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
  moveNotes: ReadonlyArray<PromotedMoveNote>,
): string | null => {
  if (codebases.length === 0) {
    return null;
  }
  const moveById = new Map(moveNotes.map((note) => [note.codebaseId, note]));
  const lines = codebases.slice(0, 12).map((cb) => {
    const moved = moveById.get(cb.codebaseId);
    const suffix = moved !== undefined ? ` (moved from ./${sanitizeNoteText(moved.fromRel)})` : "";
    return `- ${sanitizeNoteText(cb.name)}: ${sanitizeNoteText(cb.rootPath)}${suffix}`;
  });
  return [
    "<thread_managed_codebases>",
    "Codebases created or cloned in this thread (registered in Studio Codebases; continue working in these paths):",
    ...lines,
    "</thread_managed_codebases>",
  ].join("\n");
};

const chatKey = (scope: StudioScope, chatId: string): string => `${scopeKeyOf(scope)}:${chatId}`;

export const makeStudioAutoCodebases = (deps: StudioAutoCodebasesDeps) => {
  const { store, directories, projection } = deps;
  const gitOptions = deps.gitBinary !== undefined ? { gitBinary: deps.gitBinary } : undefined;
  const pendingRuns = new Map<string, PendingRunSnapshot>();
  /** At most one active `full_access` run may claim direct placement in a shared custom root at a time. */
  const directOwnerByRoot = new Map<string, string>();
  const movedNotesByChat = new Map<string, Array<PromotedMoveNote>>();
  const pendingPromotionsByChat = new Map<string, Set<Promise<void>>>();
  const managedRootLock = makeKeyedEffectLock();

  const releasePendingRun = (runId: string): PendingRunSnapshot | undefined => {
    const snap = pendingRuns.get(runId);
    if (snap !== undefined) {
      pendingRuns.delete(runId);
      if (directOwnerByRoot.get(snap.rootDir) === runId) {
        directOwnerByRoot.delete(snap.rootDir);
      }
    }
    return snap;
  };

  const recordMovedNote = (scope: StudioScope, chatId: string, note: PromotedMoveNote): void => {
    const key = chatKey(scope, chatId);
    const list = movedNotesByChat.get(key) ?? [];
    const filtered = list.filter((item) => item.codebaseId !== note.codebaseId);
    filtered.push(note);
    if (filtered.length > maxMovedNotesPerChat) {
      filtered.splice(0, filtered.length - maxMovedNotesPerChat);
    }
    movedNotesByChat.set(key, filtered);
  };

  const resolveManagedRoot = (scope: StudioScope): Effect.Effect<ResolvedManagedRoot | null> =>
    Effect.gen(function* () {
      const rawSettings = yield* store
        .getSettings(scope)
        .pipe(Effect.orElseSucceed(() => undefined));
      const settings = resolveStudioSettings(rawSettings);
      if (!settings.autoManageClonedRepos && !settings.autoManageCreatedProjects) {
        return null;
      }
      if (settings.codebaseStorage.kind === "custom") {
        const customPath = settings.codebaseStorage.rootPath;
        const customRoot = yield* Effect.try(() =>
          canonicalizeCodebaseFolder(customPath, directories),
        ).pipe(Effect.orElseSucceed(() => null));
        if (customRoot !== null) {
          return { rootDir: customRoot, isCustom: true, settings };
        }
      }
      const defaultRoot = yield* directories
        .ensureCodebasesDir(scope)
        .pipe(Effect.orElseSucceed(() => null));
      if (defaultRoot === null) {
        return null;
      }
      const canonicalDefault = yield* Effect.try(() => realpathSync.native(defaultRoot)).pipe(
        Effect.orElseSucceed(() => defaultRoot),
      );
      return { rootDir: canonicalDefault, isCustom: false, settings };
    });

  /**
   * Managed codebases created/cloned by `chat` that still belong to `chat`'s
   * active (unarchived) project (or Personal when `chat.projectId === null`).
   * Moving a codebase to another project, moving the chat, or archiving its
   * project immediately revokes follow-up write access.
   */
  const listVerifiedThreadManagedCodebases = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<ReadonlyArray<StudioProjectCodebase>> =>
    Effect.gen(function* () {
      if (chat.projectId !== null) {
        const project = yield* store
          .getProject(scope, chat.projectId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (project === undefined || project.archivedAt !== null) {
          return [];
        }
      }
      const sameProjectCodebases = yield* store
        .listCodebases(scope, { projectId: chat.projectId })
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioProjectCodebase>));
      const verified: Array<StudioProjectCodebase> = [];
      for (const cb of sameProjectCodebases) {
        if (
          cb.sourceChatId !== chat.chatId ||
          cb.projectId !== chat.projectId ||
          !isManagedStudioCodebaseOrigin(cb.origin)
        ) {
          continue;
        }
        const canonical = yield* Effect.try(() =>
          canonicalizeCodebaseFolder(cb.rootPath, directories, { allowManagedScope: scope }),
        ).pipe(Effect.orElseSucceed(() => null));
        if (canonical === cb.rootPath) {
          verified.push(cb);
        }
      }
      return verified;
    });

  /**
   * Prepares upfront guidance and Turn-2 continuity for a general thread
   * (`chat.codebaseId === null`). Snapshots `managed.rootDir` ONLY when direct
   * writes there are permitted (`full_access` + custom folder) so sandboxed
   * concurrent threads can never hijack another run's direct clone.
   */
  const prepareBeforeRun = (
    scope: StudioScope,
    chat: StudioChat,
    runId: string,
    permissionMode: StudioPermissionMode,
  ): Effect.Effect<AutoCodebasesRunPrep> =>
    Effect.gen(function* () {
      if (chat.codebaseId !== null) {
        return { threadCodebases: [], contextNotes: [] };
      }
      const managed = yield* resolveManagedRoot(scope);
      const contextNotes: Array<string> = [];
      if (managed !== null) {
        const allowDirectPlacement =
          permissionMode === "full_access" &&
          managed.isCustom &&
          !directOwnerByRoot.has(managed.rootDir);
        if (allowDirectPlacement) {
          if (pendingRuns.size >= maxPendingRunSnapshots) {
            const oldest = pendingRuns.keys().next().value;
            if (oldest !== undefined) {
              releasePendingRun(oldest);
            }
          }
          directOwnerByRoot.set(managed.rootDir, runId);
          pendingRuns.set(runId, {
            scopeKey: scopeKeyOf(scope),
            chatId: chat.chatId,
            rootDir: managed.rootDir,
            beforeEntries: safeReaddirSet(managed.rootDir),
          });
        }
        contextNotes.push(buildStorageGuidanceNote(managed, allowDirectPlacement));
      }
      const threadCodebases = yield* listVerifiedThreadManagedCodebases(scope, chat);
      const threadNote = buildThreadManagedCodebasesNote(
        threadCodebases,
        movedNotesByChat.get(chatKey(scope, chat.chatId)) ?? [],
      );
      if (threadNote !== null) {
        contextNotes.push(threadNote);
      }
      return { threadCodebases, contextNotes };
    });

  const discardRunSnapshot = (runId: string): void => {
    releasePendingRun(runId);
  };

  const clearChatNotes = (scope: StudioScope, chatId: string): void => {
    const sKey = scopeKeyOf(scope);
    movedNotesByChat.delete(chatKey(scope, chatId));
    for (const [runId, snap] of Array.from(pendingRuns.entries())) {
      if (snap.scopeKey === sKey && snap.chatId === chatId) {
        releasePendingRun(runId);
      }
    }
  };

  const clearScopeNotes = (scopeKey: string): void => {
    const prefix = `${scopeKey}:`;
    for (const key of Array.from(movedNotesByChat.keys())) {
      if (key.startsWith(prefix)) {
        movedNotesByChat.delete(key);
      }
    }
    for (const [runId, snap] of Array.from(pendingRuns.entries())) {
      if (snap.scopeKey === scopeKey) {
        releasePendingRun(runId);
      }
    }
  };

  /**
   * Registers newly cloned/scaffolded folders created in the configured managed
   * storage root and safely promotes any cloned/scaffolded folders left in
   * `chats/<chatId>/work/` into the configured managed storage root.
   *
   * Serialized per `(scope, chatId)` (via `withChatFileLock`) AND per
   * `managed.rootDir` (via `managedRootLock`) so concurrent chats never race on
   * destination names or collide with Library capture.
   */
  const processFinishedRun = (
    scope: StudioScope,
    chatId: string,
    runId: string | null,
  ): Effect.Effect<ReadonlyArray<StudioProjectCodebase>> =>
    Effect.gen(function* () {
      const snapshot = runId !== null ? releasePendingRun(runId) : undefined;
      const chat = yield* store.getChat(scope, chatId).pipe(Effect.orElseSucceed(() => undefined));
      if (chat === undefined || chat.deletedAt !== null || chat.codebaseId !== null) {
        return [];
      }
      const managed = yield* resolveManagedRoot(scope);
      if (managed === null) {
        return [];
      }
      let targetProjectId: string | null = null;
      if (chat.projectId !== null) {
        const project = yield* store
          .getProject(scope, chat.projectId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (project !== undefined && project.archivedAt === null) {
          targetProjectId = project.projectId;
        }
      }

      return yield* managedRootLock(
        managed.rootDir,
        Effect.gen(function* () {
          const existing = [
            ...(yield* store
              .listCodebases(scope, { includeArchived: true })
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioProjectCodebase>))),
          ];
          const registered: Array<StudioProjectCodebase> = [];

          const registerAtPath = (
            folderPath: string,
            kind: DetectedProjectKind,
          ): Effect.Effect<StudioProjectCodebase | null> =>
            Effect.gen(function* () {
              const stat = lstatIfExists(folderPath);
              if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
                return null;
              }
              const canonical = yield* Effect.try(() =>
                canonicalizeCodebaseFolder(
                  folderPath,
                  directories,
                  managed.isCustom ? undefined : { allowManagedScope: scope },
                ),
              ).pipe(Effect.orElseSucceed(() => null));
              if (
                canonical === null ||
                canonical !== folderPath ||
                path.dirname(canonical) !== managed.rootDir ||
                overlapsAnyCodebase(canonical, existing)
              ) {
                return null;
              }
              const info = yield* discoverGitInfo(canonical, gitOptions).pipe(
                Effect.orElseSucceed(() => ({
                  name: path.basename(canonical),
                  rootPath: canonical,
                  isGitRepo: false,
                  hasRemote: false,
                  defaultBranch: null,
                  gitCommonDir: null,
                })),
              );
              const created = yield* store
                .attachCodebase(scope, {
                  projectId: targetProjectId,
                  name: info.name,
                  rootPath: canonical,
                  origin: kind,
                  isGitRepo: info.isGitRepo,
                  hasRemote: info.hasRemote ?? false,
                  defaultBranch: info.defaultBranch,
                  gitCommonDir: info.gitCommonDir,
                  defaultMode: info.isGitRepo ? "worktree" : "folder",
                  sourceChatId: chatId,
                  sourceRunId: runId,
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (created === null) {
                return null;
              }
              existing.push(created);
              registered.push(created);
              yield* projection.emitScopePatches(scope, [
                { kind: "project_codebase_upserted", codebase: created },
              ]);
              return created;
            });

          const scanOpts = {
            includeCloned: managed.settings.autoManageClonedRepos,
            includeCreated: managed.settings.autoManageCreatedProjects,
          };

          // Pass A: Direct-to-Codebases detection for `full_access` custom-folder runs.
          if (snapshot !== undefined && snapshot.rootDir === managed.rootDir) {
            const directProjects = scanDirectChildProjects(managed.rootDir, {
              ...scanOpts,
              ignoreNames: snapshot.beforeEntries,
            });
            for (const folder of directProjects) {
              if (folder.hasGitFile || hasActiveGitLock(folder.absolutePath)) {
                continue;
              }
              yield* registerAtPath(folder.absolutePath, folder.kind);
            }
          }

          // Pass B: Safe fallback promotion for cloned repos / scaffolded projects left in `work/`.
          const chatPaths = directories.chatPaths(scope, chatId);
          const workStat = lstatIfExists(chatPaths.workDir);
          if (workStat !== undefined && !workStat.isSymbolicLink() && workStat.isDirectory()) {
            const workReal = yield* Effect.try(() => {
              assertContainedPath(directories.studioRoot, chatPaths.workDir, {
                rejectSymlinks: true,
              });
              return realpathSync.native(chatPaths.workDir);
            }).pipe(Effect.orElseSucceed(() => null));
            if (workReal !== null) {
              const workProjects = scanWorkDirProjects(workReal, scanOpts);
              for (const folder of workProjects) {
                if (folder.hasGitFile || hasActiveGitLock(folder.absolutePath)) {
                  continue;
                }
                const verifiedSrc = yield* Effect.try(() => {
                  const insideWork = assertContainedPath(workReal, folder.absolutePath, {
                    rejectSymlinks: true,
                  });
                  assertContainedPath(directories.studioRoot, insideWork, { rejectSymlinks: true });
                  return insideWork;
                }).pipe(Effect.orElseSucceed(() => null));
                if (verifiedSrc === null || verifiedSrc === workReal) {
                  continue;
                }
                const relFromWork = path.relative(workReal, verifiedSrc).split(path.sep).join("/");
                const destPath = pickUniqueDestinationPath(managed.rootDir, folder.name, existing);
                if (destPath === null) {
                  continue;
                }
                const moved = yield* Effect.tryPromise(() =>
                  moveDirectorySafelyAsync(verifiedSrc, destPath),
                ).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
                if (!moved) {
                  continue;
                }
                const created = yield* registerAtPath(destPath, folder.kind);
                if (created === null) {
                  // Roll back the move if registration failed so work is never orphaned.
                  yield* Effect.tryPromise(() =>
                    moveDirectorySafelyAsync(destPath, verifiedSrc),
                  ).pipe(Effect.orElseSucceed(() => undefined));
                  continue;
                }
                recordMovedNote(scope, chatId, {
                  codebaseId: created.codebaseId,
                  name: created.name,
                  fromRel: relFromWork,
                  toPath: created.rootPath,
                });
                const parentDir = path.dirname(verifiedSrc);
                if (
                  parentDir !== workReal &&
                  isWithinDirectoryCaseInsensitive(workReal, parentDir)
                ) {
                  try {
                    if (readdirSync(parentDir).length === 0) {
                      rmdirSync(parentDir);
                    }
                  } catch {
                    // Best-effort cleanup of empty intermediate directory.
                  }
                }
              }
            }
          }

          return registered;
        }),
      );
    });

  /**
   * Synchronously registers a per-chat promotion barrier BEFORE the scheduler
   * releases the finished run's slot, returning the background Effect to fork.
   * Follow-up turns, Library capture, and chat deletion all await this barrier.
   */
  const beginRunEnd = (
    scope: StudioScope,
    chatId: string,
    runId: string | null,
  ): Effect.Effect<void> | null => {
    const sKey = scopeKeyOf(scope);
    if (
      (deps.isScopeOpen !== undefined && !deps.isScopeOpen(sKey)) ||
      (deps.isChatDeleting !== undefined && deps.isChatDeleting(sKey, chatId))
    ) {
      if (runId !== null) {
        releasePendingRun(runId);
      }
      return null;
    }
    const key = chatKey(scope, chatId);
    let resolveBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    let set = pendingPromotionsByChat.get(key);
    if (set === undefined) {
      set = new Set();
      pendingPromotionsByChat.set(key, set);
    }
    set.add(barrier);

    const runWork = Effect.gen(function* () {
      if (
        (deps.isScopeOpen !== undefined && !deps.isScopeOpen(sKey)) ||
        (deps.isChatDeleting !== undefined && deps.isChatDeleting(sKey, chatId))
      ) {
        if (runId !== null) {
          releasePendingRun(runId);
        }
        return;
      }
      const exec = processFinishedRun(scope, chatId, runId).pipe(Effect.asVoid);
      yield* deps.withChatFileLock !== undefined
        ? deps.withChatFileLock(scope, chatId, exec)
        : exec;
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.ensuring(
        Effect.sync(() => {
          resolveBarrier();
          const current = pendingPromotionsByChat.get(key);
          if (current !== undefined) {
            current.delete(barrier);
            if (current.size === 0) {
              pendingPromotionsByChat.delete(key);
            }
          }
        }),
      ),
    );

    return runWork;
  };

  const awaitPendingPromotion = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = chatKey(scope, chatId);
      while (true) {
        const set = pendingPromotionsByChat.get(key);
        if (set === undefined || set.size === 0) {
          return;
        }
        yield* Effect.promise(() => Promise.all(Array.from(set)));
      }
    });

  return {
    resolveManagedRoot,
    prepareBeforeRun,
    processFinishedRun,
    beginRunEnd,
    awaitPendingPromotion,
    discardRunSnapshot,
    clearChatNotes,
    clearScopeNotes,
  };
};

export type StudioAutoCodebases = ReturnType<typeof makeStudioAutoCodebases>;
