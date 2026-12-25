import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Effect, type Scope } from "effect";
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioStoreService, UnindexedLibraryFileCursor } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { scopeKeyOf } from "./studioProjection.ts";

/**
 * Off-thread bounded text extraction & FTS5 indexing for Studio library files.
 *
 * Security & responsiveness invariants:
 * - Reads only contained regular files inside `library/<fileId>/versions/` or
 *   `library/<fileId>/current/` (`rejectSymlinks: true`, `O_NOFOLLOW`), strictly
 *   bounded in raw size and extracted text (256 KB).
 * - Executes extraction outside Electron's main thread via `utilityProcess.fork`
 *   in Electron or `node:worker_threads` in Node / Vitest, with per-file timeout
 *   and immediate cancellation on scope close, account removal, or shutdown.
 * - Passes `expectedVersionId` on every `indexLibraryFileContent` write so a
 *   slow extraction for an older version never overwrites a newer version.
 * - Automatically drains keyset-paginated unindexed library files on scope open
 *   so existing unindexed files become searchable without blocking the UI.
 */

const defaultBackfillBatchSize = 200;
const maxQueuedIndexJobs = 2_000;
const defaultWorkerExtractTimeoutMs = 15_000;
const workerIdleShutdownMs = 30_000;

export interface ExtractionWorkerHandle {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onExit: (handler: (code: number | null) => void) => () => void;
  readonly terminate: () => void;
}

export type ExtractionWorkerFactory = () => ExtractionWorkerHandle;

type ExtractionResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "timeout" | "worker_failed" | "aborted" };

interface ExtractWorkerResponse {
  readonly id: number;
  readonly text: string;
}

const isExtractWorkerResponse = (value: unknown): value is ExtractWorkerResponse =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "number" &&
  "text" in value &&
  typeof value.text === "string";

const resolveNodeWorkerPath = (): string | null => {
  const builtJs = path.join(import.meta.dirname, "studioIndexWorker.js");
  if (existsSync(builtJs)) {
    return builtJs;
  }
  const sourceTs = path.join(import.meta.dirname, "studioIndexWorker.ts");
  if (existsSync(sourceTs)) {
    return sourceTs;
  }
  return null;
};

/** For tests and plain Node; the app forks a utility process instead. */
export const makeNodeWorkerThreadFactory = (): ExtractionWorkerFactory => () => {
  const workerPath = resolveNodeWorkerPath();
  if (workerPath === null) {
    throw new Error("Studio extraction worker entrypoint not found.");
  }
  const spawned = new Worker(workerPath);
  spawned.unref();
  let exited = false;
  return {
    send: (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node Worker.postMessage has no targetOrigin
      spawned.postMessage(message);
    },
    onMessage: (handler) => {
      spawned.on("message", handler);
      return () => spawned.off("message", handler);
    },
    onExit: (handler) => {
      const notifyOnce = (code: number | null) => {
        if (exited) {
          return;
        }
        exited = true;
        handler(code);
      };
      const onError = () => notifyOnce(1);
      spawned.on("error", onError);
      spawned.on("exit", notifyOnce);
      return () => {
        spawned.off("error", onError);
        spawned.off("exit", notifyOnce);
      };
    },
    terminate: () => {
      spawned.removeAllListeners();
      spawned.on("error", () => undefined);
      void spawned.terminate().catch(() => undefined);
    },
  };
};

interface ExtractionWorkerClient {
  readonly extractEffect: (
    filePath: string,
    containmentRoot: string,
    relativePath: string,
    mimeType: string,
  ) => Effect.Effect<ExtractionResult>;
  readonly abortInFlight: () => void;
  readonly dispose: () => void;
}

const makeExtractionWorkerClient = (
  factory: ExtractionWorkerFactory,
  timeoutMs: number,
): ExtractionWorkerClient => {
  let activeWorker: ExtractionWorkerHandle | null = null;
  let offMessage: (() => void) | null = null;
  let offExit: (() => void) | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 1;
  let disposed = false;

  const pending = new Map<
    number,
    {
      readonly resolve: (result: ExtractionResult) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetWorker = (reason: "worker_failed" | "aborted") => {
    clearIdleTimer();
    const worker = activeWorker;
    activeWorker = null;
    offMessage?.();
    offMessage = null;
    offExit?.();
    offExit = null;
    if (worker !== null) {
      try {
        worker.terminate();
      } catch {
        // Best-effort worker cleanup.
      }
    }
    const inflight = Array.from(pending.values());
    pending.clear();
    for (const entry of inflight) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason });
    }
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    if (disposed || activeWorker === null || pending.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0) {
        resetWorker("aborted");
      }
    }, workerIdleShutdownMs);
    idleTimer.unref?.();
  };

  const ensureWorker = (): ExtractionWorkerHandle | null => {
    if (disposed) {
      return null;
    }
    if (activeWorker !== null) {
      clearIdleTimer();
      return activeWorker;
    }
    try {
      const worker = factory();
      activeWorker = worker;
      offMessage = worker.onMessage((raw) => {
        if (!isExtractWorkerResponse(raw)) {
          return;
        }
        const entry = pending.get(raw.id);
        if (entry === undefined) {
          return;
        }
        pending.delete(raw.id);
        clearTimeout(entry.timer);
        entry.resolve({ ok: true, text: raw.text });
        scheduleIdleShutdown();
      });
      offExit = worker.onExit(() => {
        if (activeWorker === worker) {
          resetWorker("worker_failed");
        }
      });
      return worker;
    } catch {
      return null;
    }
  };

  const extractEffect = (
    filePath: string,
    containmentRoot: string,
    relativePath: string,
    mimeType: string,
  ): Effect.Effect<ExtractionResult> =>
    Effect.callback<ExtractionResult>((resume) => {
      if (disposed) {
        resume(Effect.succeed({ ok: false, reason: "aborted" }));
        return undefined;
      }
      const worker = ensureWorker();
      if (worker === null) {
        resume(Effect.succeed({ ok: false, reason: "worker_failed" }));
        return undefined;
      }
      const id = nextRequestId++;
      const finish = (result: ExtractionResult) => {
        resume(Effect.succeed(result));
      };
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined) {
          return;
        }
        pending.delete(id);
        // Recycle wedged worker so poison-pill inputs never block subsequent files.
        resetWorker("worker_failed");
        finish({ ok: false, reason: "timeout" });
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: finish, timer });
      try {
        worker.send({ id, filePath, containmentRoot, relativePath, mimeType });
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        resetWorker("worker_failed");
        finish({ ok: false, reason: "worker_failed" });
      }
      return Effect.sync(() => {
        const entry = pending.get(id);
        if (entry !== undefined) {
          pending.delete(id);
          clearTimeout(entry.timer);
          scheduleIdleShutdown();
        }
      });
    });

  return {
    extractEffect,
    abortInFlight: () => {
      if (pending.size > 0) {
        resetWorker("aborted");
      }
    },
    dispose: () => {
      disposed = true;
      resetWorker("aborted");
    },
  };
};

interface IndexJob {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
  readonly token: number;
}

export interface StudioLibraryIndexer {
  readonly enqueue: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
  readonly enqueueBackfill: (scope: StudioScope) => Effect.Effect<void>;
  readonly cancelScope: (scopeKey: string) => void;
  readonly cancelScopeAndAwait: (scopeKey: string) => Effect.Effect<void>;
  readonly dispose: () => void;
  readonly whenIdle: () => Promise<void>;
}

const tryContainedIndexPathUnderRoot = (
  directories: StudioDirectoriesService,
  scope: StudioScope,
  rootDir: string,
  requiredPrefix: string,
  relPath: string,
): Effect.Effect<string | null> => {
  if (!relPath.startsWith(requiredPrefix) || relPath.length <= requiredPrefix.length) {
    return Effect.succeed(null);
  }
  return directories.validateAttachmentRelativePath(scope, relPath).pipe(
    Effect.flatMap((containedInStudio) =>
      Effect.try(() => assertContainedPath(rootDir, containedInStudio, { rejectSymlinks: true })),
    ),
    Effect.orElseSucceed(() => null),
  );
};

const resolveContainedIndexSourcePath = (
  directories: StudioDirectoriesService,
  scope: StudioScope,
  file: StudioLibraryFile,
  version: StudioLibraryFileVersion,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const libPaths = yield* Effect.try({
      try: () => directories.libraryFilePaths(scope, file.fileId),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => null));
    if (libPaths === null) {
      return null;
    }

    const fromVersion = yield* tryContainedIndexPathUnderRoot(
      directories,
      scope,
      libPaths.versionsDir,
      `library/${file.fileId}/versions/`,
      version.snapshotPath,
    );
    if (fromVersion !== null) {
      return fromVersion;
    }
    return yield* tryContainedIndexPathUnderRoot(
      directories,
      scope,
      libPaths.currentDir,
      `library/${file.fileId}/current/`,
      file.storagePath,
    );
  });

const jobKeyOf = (scopeKey: string, fileId: string): string => `${scopeKey}:${fileId}`;

export const makeStudioLibraryIndexer = (deps: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly serviceScope: Scope.Scope;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runFork: (effect: Effect.Effect<void>) => void;
  readonly workerFactory?: ExtractionWorkerFactory;
  readonly workerTimeoutMs?: number;
  readonly backfillBatchSize?: number;
}): StudioLibraryIndexer => {
  const { store, directories, serviceScope, isScopeOpen, runFork } = deps;
  const backfillBatchSize = Math.max(1, deps.backfillBatchSize ?? defaultBackfillBatchSize);
  const workerClient = makeExtractionWorkerClient(
    deps.workerFactory ?? makeNodeWorkerThreadFactory(),
    deps.workerTimeoutMs ?? defaultWorkerExtractTimeoutMs,
  );

  const queue = new Map<string, IndexJob>();
  const activeTokens = new Map<string, number>();
  const latestVersionByKey = new Map<string, number>();
  const backfillScopes = new Map<string, StudioScope>();
  const backfillCursors = new Map<string, UnindexedLibraryFileCursor>();
  const attemptedBackfillByScope = new Map<string, Set<string>>();
  const idleWaiters: Array<() => void> = [];
  const scopeWaiters = new Map<string, Array<() => void>>();

  let nextToken = 1;
  let running = false;
  let disposed = false;
  let inFlightJob: { readonly key: string; readonly scopeKey: string } | null = null;

  const notifyScopeIdleIfDone = (scopeKey: string) => {
    if (
      inFlightJob?.scopeKey === scopeKey ||
      backfillScopes.has(scopeKey) ||
      Array.from(queue.values()).some((job) => job.scopeKey === scopeKey)
    ) {
      return;
    }
    const waiters = scopeWaiters.get(scopeKey);
    if (waiters !== undefined) {
      scopeWaiters.delete(scopeKey);
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const notifyIdleIfDone = () => {
    if (running || queue.size > 0 || backfillScopes.size > 0) {
      return;
    }
    for (const resolve of idleWaiters.splice(0)) {
      resolve();
    }
    for (const [scopeKey, waiters] of Array.from(scopeWaiters.entries())) {
      scopeWaiters.delete(scopeKey);
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const enqueueInternal = (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
    options: { readonly triggerPump: boolean; readonly clearAttempted: boolean },
  ) => {
    if (
      disposed ||
      file.deletedAt !== null ||
      (file.latestVersionId !== null && version.versionId !== file.latestVersionId)
    ) {
      return;
    }
    const sKey = scopeKeyOf(scope);
    if (!isScopeOpen(sKey)) {
      return;
    }
    const key = jobKeyOf(sKey, file.fileId);
    // Never let an older delayed capture batch cancel or supersede a newer version's index job.
    const existingVersion = latestVersionByKey.get(key);
    if (existingVersion !== undefined && version.versionNumber < existingVersion) {
      return;
    }
    if (options.clearAttempted) {
      attemptedBackfillByScope.get(sKey)?.delete(file.fileId);
    }
    if (!queue.has(key) && queue.size >= maxQueuedIndexJobs) {
      return;
    }
    const token = nextToken++;
    activeTokens.set(key, token);
    latestVersionByKey.delete(key);
    latestVersionByKey.set(key, version.versionNumber);
    if (latestVersionByKey.size > maxQueuedIndexJobs * 2) {
      const oldestKey = latestVersionByKey.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== key) {
        latestVersionByKey.delete(oldestKey);
      }
    }
    queue.set(key, { scope, scopeKey: sKey, file, version, token });
    if (options.triggerPump) {
      pump();
    }
  };

  const queueNextBackfillBatch = (scope: StudioScope): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      if (disposed || !isScopeOpen(sKey)) {
        backfillScopes.delete(sKey);
        backfillCursors.delete(sKey);
        attemptedBackfillByScope.delete(sKey);
        return false;
      }
      const cursor = backfillCursors.get(sKey);
      const batch = yield* store
        .listUnindexedLibraryFiles(scope, {
          limit: backfillBatchSize,
          ...(cursor !== undefined ? { after: cursor } : {}),
        })
        .pipe(Effect.orElseSucceed(() => []));

      if (batch.length === 0) {
        backfillScopes.delete(sKey);
        backfillCursors.delete(sKey);
        attemptedBackfillByScope.delete(sKey);
        return false;
      }

      let attempted = attemptedBackfillByScope.get(sKey);
      if (attempted === undefined) {
        attempted = new Set<string>();
        attemptedBackfillByScope.set(sKey, attempted);
      }

      let added = 0;
      for (const entry of batch) {
        if (attempted.has(entry.file.fileId)) {
          continue;
        }
        attempted.add(entry.file.fileId);
        enqueueInternal(scope, entry.file, entry.version, {
          triggerPump: false,
          clearAttempted: false,
        });
        added += 1;
      }

      const last = batch.at(-1);
      if (batch.length < backfillBatchSize || last === undefined) {
        backfillScopes.delete(sKey);
        backfillCursors.delete(sKey);
        attemptedBackfillByScope.delete(sKey);
      } else {
        backfillCursors.set(sKey, {
          updatedAt: last.file.updatedAt,
          fileId: last.file.fileId,
        });
      }
      return added > 0;
    });

  const processOne = (job: IndexJob): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = jobKeyOf(job.scopeKey, job.file.fileId);
      if (disposed || !isScopeOpen(job.scopeKey) || activeTokens.get(key) !== job.token) {
        return;
      }
      const sourcePath = yield* resolveContainedIndexSourcePath(
        directories,
        job.scope,
        job.file,
        job.version,
      );
      if (disposed || !isScopeOpen(job.scopeKey) || activeTokens.get(key) !== job.token) {
        return;
      }
      let content = "";
      if (sourcePath !== null) {
        const extracted = yield* workerClient.extractEffect(
          sourcePath,
          directories.studioRoot,
          job.file.relativePath,
          job.file.mimeType,
        );
        if (!extracted.ok) {
          if (extracted.reason === "aborted" || extracted.reason === "worker_failed") {
            return;
          }
          // Timeout: fall through with empty content so filename/path metadata is still indexed.
          content = "";
        } else {
          content = extracted.text;
        }
      }
      if (disposed || !isScopeOpen(job.scopeKey) || activeTokens.get(key) !== job.token) {
        return;
      }
      yield* store
        .indexLibraryFileContent(job.scope, {
          fileId: job.file.fileId,
          displayName: job.file.displayName,
          relativePath: job.file.relativePath,
          content,
          expectedVersionId: job.version.versionId,
        })
        .pipe(Effect.ignore);
    });

  const drainQueue: Effect.Effect<void> = Effect.gen(function* () {
    for (;;) {
      if (disposed) {
        break;
      }
      if (queue.size === 0) {
        let refilled = false;
        for (const scope of Array.from(backfillScopes.values())) {
          if (disposed) {
            break;
          }
          const addedAny = yield* queueNextBackfillBatch(scope);
          if (addedAny) {
            refilled = true;
            break;
          }
        }
        if (!refilled) {
          break;
        }
      }
      const nextEntry = queue.entries().next().value;
      if (nextEntry === undefined) {
        break;
      }
      const [key, job] = nextEntry;
      queue.delete(key);
      inFlightJob = { key, scopeKey: job.scopeKey };
      yield* processOne(job).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightJob = null;
            if (activeTokens.get(key) === job.token) {
              activeTokens.delete(key);
            }
            notifyScopeIdleIfDone(job.scopeKey);
          }),
        ),
      );
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        running = false;
        inFlightJob = null;
        if (!disposed && (queue.size > 0 || backfillScopes.size > 0)) {
          pump();
        } else {
          notifyIdleIfDone();
        }
      }),
    ),
  );

  const pump = () => {
    if (running || disposed || (queue.size === 0 && backfillScopes.size === 0)) {
      notifyIdleIfDone();
      return;
    }
    running = true;
    runFork(Effect.forkIn(drainQueue, serviceScope).pipe(Effect.asVoid));
  };

  const cancelScope = (scopeKey: string) => {
    backfillScopes.delete(scopeKey);
    backfillCursors.delete(scopeKey);
    attemptedBackfillByScope.delete(scopeKey);
    for (const [key, job] of Array.from(queue.entries())) {
      if (job.scopeKey === scopeKey) {
        queue.delete(key);
        activeTokens.delete(key);
      }
    }
    for (const key of Array.from(activeTokens.keys())) {
      if (key.startsWith(`${scopeKey}:`)) {
        activeTokens.delete(key);
      }
    }
    for (const key of Array.from(latestVersionByKey.keys())) {
      if (key.startsWith(`${scopeKey}:`)) {
        latestVersionByKey.delete(key);
      }
    }
    if (inFlightJob?.scopeKey === scopeKey) {
      workerClient.abortInFlight();
    }
    notifyScopeIdleIfDone(scopeKey);
  };

  const cancelScopeAndAwait = (scopeKey: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      cancelScope(scopeKey);
      if (inFlightJob?.scopeKey !== scopeKey) {
        return Effect.void;
      }
      return Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (inFlightJob?.scopeKey !== scopeKey) {
              resolve();
              return;
            }
            const existing = scopeWaiters.get(scopeKey);
            if (existing !== undefined) {
              existing.push(resolve);
            } else {
              scopeWaiters.set(scopeKey, [resolve]);
            }
          }),
      );
    });

  return {
    enqueue: (scope, file, version) => {
      enqueueInternal(scope, file, version, { triggerPump: true, clearAttempted: true });
    },
    enqueueBackfill: (scope) =>
      Effect.gen(function* () {
        if (disposed) {
          return;
        }
        const sKey = scopeKeyOf(scope);
        if (!isScopeOpen(sKey)) {
          return;
        }
        backfillScopes.set(sKey, scope);
        backfillCursors.delete(sKey);
        attemptedBackfillByScope.delete(sKey);
        const addedAny = yield* queueNextBackfillBatch(scope);
        if (addedAny) {
          pump();
        } else {
          notifyIdleIfDone();
        }
      }),
    cancelScope,
    cancelScopeAndAwait,
    dispose: () => {
      disposed = true;
      queue.clear();
      activeTokens.clear();
      latestVersionByKey.clear();
      backfillScopes.clear();
      backfillCursors.clear();
      attemptedBackfillByScope.clear();
      workerClient.dispose();
      notifyIdleIfDone();
    },
    whenIdle: () => {
      if (!running && queue.size === 0 && backfillScopes.size === 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
};
