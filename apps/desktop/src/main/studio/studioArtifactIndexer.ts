import { type StudioArtifact, type StudioArtifactVersion, type StudioScope } from "@zeke/shared";
import { Effect, type Scope } from "effect";
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { UnindexedArtifactCursor } from "./store/studioApprovalsAndArtifacts.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { extractArtifactIndexText, studioMaxIndexChars } from "./studioArtifactExtract.ts";
import { assertContainedPath } from "./studioPathContainment.ts";
import { scopeKeyOf } from "./studioProjection.ts";

export { extractArtifactIndexText, studioMaxIndexChars };

/**
 * Off-thread bounded text extraction & FTS5 indexing for Studio deliverables.
 *
 * Security & responsiveness invariants:
 * - Reads only contained regular snapshot files (`assertContainedPath(..., { rejectSymlinks: true })`
 *   + `O_NOFOLLOW`), strictly bounded in both raw file size and extracted text (`256 KB`).
 * - Executes all XML/ZIP/PDF/text extraction outside Electron's main thread via
 *   `utilityProcess.fork` in Electron (compatible with packaged `app.asar` and
 *   `onlyLoadAppFromAsar: true`) or `node:worker_threads` in plain Node / Vitest,
 *   with a per-file timeout and immediate interruptible abort on shutdown.
 * - Distinguishes worker spawn/crash failures (`worker_failed`, which never write
 *   empty-content rows into `artifact_search_fts`) from per-file timeouts (`timeout`,
 *   which record filename metadata so poison-pill files never stall backfill).
 * - Drains continuous keyset-paginated backfill batches until zero unindexed rows
 *   remain, and emits batched notifications (`onIndexedBatch`) so Private Files
 *   immediately surfaces newly indexed deliverables.
 */

const defaultBackfillBatchSize = 200;
const maxQueuedIndexJobs = 2_000;
const defaultWorkerExtractTimeoutMs = 15_000;
const workerIdleShutdownMs = 30_000;
const notifyBatchThreshold = 25;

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

const makeNodeWorkerThreadFactory = (): ExtractionWorkerFactory => () => {
  const workerPath = resolveNodeWorkerPath();
  if (workerPath === null) {
    throw new Error("Studio extraction worker entrypoint not found.");
  }
  const spawned = new Worker(workerPath);
  spawned.unref();
  let exited = false;
  return {
    send: (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node Worker.postMessage has no targetOrigin parameter.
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
      // Keep a no-op error listener so late errors during async terminate never throw ERR_UNHANDLED_ERROR.
      spawned.on("error", () => undefined);
      void spawned.terminate().catch(() => undefined);
    },
  };
};

interface ExtractionWorkerClient {
  readonly extractEffect: (
    snapshotPath: string,
    relativePath: string,
    mimeType: string,
  ) => Effect.Effect<ExtractionResult>;
  readonly dispose: () => void;
}

const makeExtractionWorkerClient = (
  spawnWorker: ExtractionWorkerFactory,
  extractTimeoutMs: number,
): ExtractionWorkerClient => {
  let activeHandle: ExtractionWorkerHandle | null = null;
  let unsubscribeAll: (() => void) | null = null;
  let nextReqId = 0;
  let disposed = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: {
    readonly id: number;
    readonly resolve: (result: ExtractionResult) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const terminateWorker = () => {
    clearIdleTimer();
    const unsub = unsubscribeAll;
    unsubscribeAll = null;
    unsub?.();
    const current = activeHandle;
    activeHandle = null;
    if (current !== null) {
      try {
        current.terminate();
      } catch {
        // Ignore teardown errors.
      }
    }
  };

  const settleInFlight = (result: ExtractionResult) => {
    const current = inFlight;
    if (current === null) {
      return;
    }
    inFlight = null;
    clearTimeout(current.timer);
    current.resolve(result);
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    if (disposed || activeHandle === null) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === null) {
        terminateWorker();
      }
    }, workerIdleShutdownMs);
    idleTimer.unref();
  };

  const ensureWorker = (): ExtractionWorkerHandle | null => {
    if (disposed) {
      return null;
    }
    if (activeHandle !== null) {
      return activeHandle;
    }
    let handle: ExtractionWorkerHandle;
    try {
      handle = spawnWorker();
    } catch {
      return null;
    }
    const offMessage = handle.onMessage((raw: unknown) => {
      if (activeHandle !== handle || !isExtractWorkerResponse(raw)) {
        return;
      }
      if (inFlight !== null && inFlight.id === raw.id) {
        settleInFlight({ ok: true, text: raw.text });
        scheduleIdleShutdown();
      }
    });
    const offExit = handle.onExit(() => {
      if (activeHandle !== handle) {
        return;
      }
      terminateWorker();
      settleInFlight({ ok: false, reason: "worker_failed" });
    });
    activeHandle = handle;
    unsubscribeAll = () => {
      offMessage();
      offExit();
    };
    return handle;
  };

  const extractEffect = (
    snapshotPath: string,
    relativePath: string,
    mimeType: string,
  ): Effect.Effect<ExtractionResult> =>
    Effect.callback<ExtractionResult>((resume) => {
      if (disposed) {
        resume(Effect.succeed({ ok: false, reason: "aborted" }));
        return Effect.void;
      }
      clearIdleTimer();
      const handle = ensureWorker();
      if (handle === null) {
        resume(Effect.succeed({ ok: false, reason: "worker_failed" }));
        return Effect.void;
      }
      nextReqId += 1;
      const id = nextReqId;
      const timer = setTimeout(() => {
        if (inFlight !== null && inFlight.id === id) {
          terminateWorker();
          settleInFlight({ ok: false, reason: "timeout" });
        }
      }, extractTimeoutMs);
      timer.unref();
      inFlight = {
        id,
        resolve: (result) => resume(Effect.succeed(result)),
        timer,
      };
      try {
        handle.send({ id, snapshotPath, relativePath, mimeType });
      } catch {
        terminateWorker();
        settleInFlight({ ok: false, reason: "worker_failed" });
      }

      // Immediately abort and tear down the worker on fiber interruption (e.g. app shutdown).
      return Effect.sync(() => {
        if (inFlight !== null && inFlight.id === id) {
          terminateWorker();
          clearTimeout(inFlight.timer);
          inFlight = null;
        }
      });
    });

  const dispose = () => {
    disposed = true;
    settleInFlight({ ok: false, reason: "aborted" });
    terminateWorker();
  };

  return { extractEffect, dispose };
};

interface QueuedIndexJob {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly artifact: StudioArtifact;
  readonly version: StudioArtifactVersion;
  readonly token: symbol;
}

export interface StudioArtifactIndexer {
  readonly enqueue: (
    scope: StudioScope,
    artifact: StudioArtifact,
    version: StudioArtifactVersion,
  ) => void;
  readonly enqueueVersions: (
    scope: StudioScope,
    entries: ReadonlyArray<{
      readonly artifact: StudioArtifact;
      readonly version: StudioArtifactVersion;
    }>,
  ) => void;
  readonly enqueueBackfill: (scope: StudioScope) => Effect.Effect<void>;
  readonly cancelChat: (scopeKey: string, chatId: string) => void;
  readonly cancelScope: (scopeKey: string) => void;
  readonly dispose: () => void;
  readonly whenIdle: () => Promise<void>;
}

const jobKey = (scopeKey: string, artifactId: string) => `${scopeKey}:${artifactId}`;

export const makeStudioArtifactIndexer = (deps: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly serviceScope: Scope.Scope;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runFork: (effect: Effect.Effect<void>) => void;
  readonly spawnWorker?: ExtractionWorkerFactory;
  readonly onIndexedBatch?: (scope: StudioScope) => Effect.Effect<void>;
  readonly backfillBatchSize?: number;
  readonly extractTimeoutMs?: number;
}): StudioArtifactIndexer => {
  const { store, directories, serviceScope, isScopeOpen, runFork, onIndexedBatch } = deps;
  const backfillBatchSize = Math.max(1, deps.backfillBatchSize ?? defaultBackfillBatchSize);
  const extractTimeoutMs = Math.max(50, deps.extractTimeoutMs ?? defaultWorkerExtractTimeoutMs);
  const workerClient = makeExtractionWorkerClient(
    deps.spawnWorker ?? makeNodeWorkerThreadFactory(),
    extractTimeoutMs,
  );
  const queue = new Map<string, QueuedIndexJob>();
  const activeTokens = new Map<string, symbol>();
  const backfillScopes = new Map<string, StudioScope>();
  const backfillCursors = new Map<string, UnindexedArtifactCursor>();
  const attemptedBackfillByScope = new Map<string, Set<string>>();
  const idleWaiters: Array<() => void> = [];
  let inFlightJob: {
    readonly key: string;
    readonly scopeKey: string;
    readonly chatId: string;
  } | null = null;
  let running = false;
  let disposed = false;

  const notifyIdleIfDone = () => {
    if (!running && queue.size === 0 && backfillScopes.size === 0) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve();
      }
    }
  };

  const enqueueInternal = (
    scope: StudioScope,
    artifact: StudioArtifact,
    version: StudioArtifactVersion,
    options: { readonly triggerPump: boolean; readonly clearAttempted: boolean },
  ) => {
    if (disposed) {
      return;
    }
    const sKey = scopeKeyOf(scope);
    if (!isScopeOpen(sKey)) {
      return;
    }
    if (options.clearAttempted) {
      // A freshly saved version supersedes any previous backfill attempt for this artifact.
      attemptedBackfillByScope.get(sKey)?.delete(artifact.artifactId);
    }
    const key = jobKey(sKey, artifact.artifactId);
    const token = Symbol("studio-index-job");
    activeTokens.set(key, token);
    queue.delete(key);
    if (queue.size >= maxQueuedIndexJobs) {
      const oldestKey = queue.keys().next().value;
      if (oldestKey !== undefined) {
        queue.delete(oldestKey);
        activeTokens.delete(oldestKey);
      }
    }
    queue.set(key, { scope, scopeKey: sKey, artifact, version, token });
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
      let attempted = attemptedBackfillByScope.get(sKey);
      if (attempted === undefined) {
        attempted = new Set<string>();
        attemptedBackfillByScope.set(sKey, attempted);
      }

      // Advance keyset pagination across batches so unreadable/missing snapshots
      // never stall backfill or cause an infinite loop.
      for (;;) {
        if (disposed || !isScopeOpen(sKey)) {
          backfillScopes.delete(sKey);
          backfillCursors.delete(sKey);
          attemptedBackfillByScope.delete(sKey);
          return false;
        }
        const cursor = backfillCursors.get(sKey);
        const unindexed = yield* store
          .listUnindexedArtifacts(scope, backfillBatchSize, cursor)
          .pipe(Effect.orElseSucceed(() => [] as const));
        if (unindexed.length === 0) {
          backfillScopes.delete(sKey);
          backfillCursors.delete(sKey);
          attemptedBackfillByScope.delete(sKey);
          return false;
        }
        const last = unindexed.at(-1);
        if (last === undefined) {
          return false;
        }
        backfillCursors.set(sKey, {
          updatedAt: last.artifact.updatedAt,
          artifactId: last.artifact.artifactId,
        });

        let added = 0;
        for (const item of unindexed) {
          if (attempted.has(item.artifact.artifactId)) {
            continue;
          }
          attempted.add(item.artifact.artifactId);
          enqueueInternal(scope, item.artifact, item.latestVersion, {
            triggerPump: false,
            clearAttempted: false,
          });
          added += 1;
        }

        if (unindexed.length < backfillBatchSize) {
          // Final page reached: once queued items finish draining, backfill is complete.
          backfillScopes.delete(sKey);
          backfillCursors.delete(sKey);
          attemptedBackfillByScope.delete(sKey);
        }
        if (added > 0) {
          return true;
        }
        if (unindexed.length < backfillBatchSize) {
          return false;
        }
      }
    });

  const processOne = (job: QueuedIndexJob): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const key = jobKey(job.scopeKey, job.artifact.artifactId);
      if (disposed || activeTokens.get(key) !== job.token || !isScopeOpen(job.scopeKey)) {
        return false;
      }

      let verifiedPath: string;
      try {
        const chatPaths = directories.chatPaths(job.scope, job.artifact.chatId);
        verifiedPath = assertContainedPath(chatPaths.versionsDir, job.version.snapshotPath, {
          rejectSymlinks: true,
        });
      } catch {
        return false;
      }

      const extraction = yield* workerClient.extractEffect(
        verifiedPath,
        job.artifact.relativePath,
        job.artifact.mimeType,
      );

      // Re-verify scope & cancellation synchronously immediately before writing to SQLite
      // so a closed scope is never re-opened on disk after sign-out or workspace switch.
      if (disposed || activeTokens.get(key) !== job.token || !isScopeOpen(job.scopeKey)) {
        return false;
      }

      if (!extraction.ok) {
        if (extraction.reason === "worker_failed") {
          yield* Effect.logWarning(
            `Studio extraction worker failed while indexing ${job.artifact.relativePath}; skipping FTS write so healthy files are not poisoned.`,
          );
          return false;
        }
        if (extraction.reason === "aborted") {
          return false;
        }
        // Per-file timeout on a slow/pathological file: record filename/path metadata
        // with empty body so backfill moves forward without re-hanging on the same file.
      }

      const content = extraction.ok ? extraction.text : "";
      const wrote = yield* store
        .indexArtifactSearch(job.scope, {
          artifactId: job.artifact.artifactId,
          chatId: job.artifact.chatId,
          displayName: job.artifact.displayName,
          relativePath: job.artifact.relativePath,
          content,
          expectedVersionId: job.version.versionId,
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      return wrote;
    });

  const drainQueue: Effect.Effect<void> = Effect.gen(function* () {
    const dirtyScopes = new Map<string, StudioScope>();
    let indexedSinceNotify = 0;

    const flushNotifications = Effect.gen(function* () {
      if (onIndexedBatch === undefined || dirtyScopes.size === 0) {
        dirtyScopes.clear();
        indexedSinceNotify = 0;
        return;
      }
      const scopes = Array.from(dirtyScopes.entries());
      dirtyScopes.clear();
      indexedSinceNotify = 0;
      for (const [sKey, scope] of scopes) {
        if (!disposed && isScopeOpen(sKey)) {
          yield* onIndexedBatch(scope).pipe(Effect.ignore);
        }
      }
    });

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
        if (dirtyScopes.size > 0) {
          yield* flushNotifications;
        }
      }

      const nextEntry = queue.entries().next().value;
      if (nextEntry === undefined) {
        break;
      }
      const [key, job] = nextEntry;
      queue.delete(key);
      inFlightJob = { key, scopeKey: job.scopeKey, chatId: job.artifact.chatId };
      const wrote = yield* processOne(job).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightJob = null;
            if (activeTokens.get(key) === job.token) {
              activeTokens.delete(key);
            }
          }),
        ),
      );
      if (wrote) {
        dirtyScopes.set(job.scopeKey, job.scope);
        indexedSinceNotify += 1;
        if (indexedSinceNotify >= notifyBatchThreshold) {
          yield* flushNotifications;
        }
      }
    }

    yield* flushNotifications;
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

  const enqueue = (
    scope: StudioScope,
    artifact: StudioArtifact,
    version: StudioArtifactVersion,
  ) => {
    enqueueInternal(scope, artifact, version, { triggerPump: true, clearAttempted: true });
  };

  const enqueueVersions = (
    scope: StudioScope,
    entries: ReadonlyArray<{
      readonly artifact: StudioArtifact;
      readonly version: StudioArtifactVersion;
    }>,
  ) => {
    for (const entry of entries) {
      enqueueInternal(scope, entry.artifact, entry.version, {
        triggerPump: false,
        clearAttempted: true,
      });
    }
    if (entries.length > 0) {
      pump();
    }
  };

  const enqueueBackfill = (scope: StudioScope): Effect.Effect<void> =>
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
    });

  const cancelChat = (scopeKey: string, chatId: string) => {
    for (const [key, job] of Array.from(queue.entries())) {
      if (job.scopeKey === scopeKey && job.artifact.chatId === chatId) {
        queue.delete(key);
        activeTokens.delete(key);
      }
    }
    if (
      inFlightJob !== null &&
      inFlightJob.scopeKey === scopeKey &&
      inFlightJob.chatId === chatId
    ) {
      activeTokens.delete(inFlightJob.key);
    }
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
  };

  const dispose = () => {
    disposed = true;
    queue.clear();
    activeTokens.clear();
    backfillScopes.clear();
    backfillCursors.clear();
    attemptedBackfillByScope.clear();
    workerClient.dispose();
    notifyIdleIfDone();
  };

  const whenIdle = (): Promise<void> => {
    if (!running && queue.size === 0 && backfillScopes.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  return {
    enqueue,
    enqueueVersions,
    enqueueBackfill,
    cancelChat,
    cancelScope,
    dispose,
    whenIdle,
  };
};
