import type { StudioScope } from "@zeke/shared";
import { Effect, type Scope } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";
import {
  snapshotChatWorkArtifacts,
  type SnapshotScanSummary,
  studioMaxScanFiles,
} from "./StudioArtifacts.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";

const maxTrackedDrainChats = 256;
// Match `studioMaxScanFiles` (500): each pass that progresses scans >= 1 new file
// into `scannedInSweep`, so bounding passes by `studioMaxScanFiles` guarantees
// termination while ensuring larger output sets never stop short of saving all files.
const maxDeferredDrainPasses = studioMaxScanFiles;

export interface DeferredSnapshotDrainerDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly serviceScope: Scope.Scope;
  readonly runFork: (effect: Effect.Effect<void>) => void;
  readonly withChatFileLock: <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly hasActiveRunForChat: (scopeKey: string, chatId: string) => boolean;
  readonly emitVisibleOrBackground: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  readonly onCreatedVersions?: (
    scope: StudioScope,
    createdVersions: SnapshotScanSummary["createdVersions"],
  ) => void;
  readonly maxVersions?: number;
  readonly maxScanTotalBytes?: number;
  readonly yieldDelayMs?: number;
  readonly onDrainComplete?: () => Effect.Effect<void>;
}

export interface DeferredSnapshotDrainer {
  readonly schedule: (
    scope: StudioScope,
    scopeKey: string,
    chatId: string,
    runId: string | null,
    summary: SnapshotScanSummary | null,
  ) => void;
  readonly cancel: (scopeKey: string, chatId: string) => void;
  readonly cancelScope: (scopeKey: string) => void;
}

/**
 * Instance-owned deferred snapshot drainer with unique per-drain `Symbol()` tokens
 * (zero ABA reuse on cancel/reschedule). Automatically completes files deferred
 * by the 512 MB per-scan budget across yielded continuation passes while skipping
 * files already scanned in the same sweep so multi-file sets never oscillate.
 */
export const makeDeferredSnapshotDrainer = (
  deps: DeferredSnapshotDrainerDeps,
): DeferredSnapshotDrainer => {
  const activeTokens = new Map<string, symbol>();

  const setActiveToken = (key: string, token: symbol) => {
    activeTokens.delete(key);
    if (activeTokens.size >= maxTrackedDrainChats) {
      const oldest = activeTokens.keys().next().value;
      if (oldest !== undefined) {
        activeTokens.delete(oldest);
      }
    }
    activeTokens.set(key, token);
  };

  const cancel = (scopeKey: string, chatId: string): void => {
    activeTokens.delete(`${scopeKey}:${chatId}`);
  };

  const cancelScope = (scopeKey: string): void => {
    const prefix = `${scopeKey}:`;
    for (const key of Array.from(activeTokens.keys())) {
      if (key.startsWith(prefix)) {
        activeTokens.delete(key);
      }
    }
  };

  const schedule: DeferredSnapshotDrainer["schedule"] = (
    scope,
    scopeKey,
    chatId,
    runId,
    summary,
  ) => {
    if (
      summary === null ||
      !summary.hasDeferredFiles ||
      !deps.isScopeOpen(scopeKey) ||
      deps.hasActiveRunForChat(scopeKey, chatId)
    ) {
      return;
    }
    const key = `${scopeKey}:${chatId}`;
    const token = Symbol("studio-deferred-drain");
    setActiveToken(key, token);

    const isCurrent = () =>
      activeTokens.get(key) === token &&
      deps.isScopeOpen(scopeKey) &&
      !deps.hasActiveRunForChat(scopeKey, chatId);

    deps.runFork(
      Effect.asVoid(
        Effect.forkIn(
          Effect.gen(function* () {
            const scannedInSweep = new Set(summary.scannedRelativePaths);
            for (let pass = 0; pass < maxDeferredDrainPasses; pass += 1) {
              yield* Effect.sleep(`${deps.yieldDelayMs ?? 25} millis`);
              if (!isCurrent()) {
                return;
              }
              const nextSummary = yield* deps.withChatFileLock(
                scope,
                chatId,
                Effect.gen(function* () {
                  if (!isCurrent()) {
                    return null;
                  }
                  return yield* snapshotChatWorkArtifacts(
                    deps.store,
                    deps.directories,
                    scope,
                    chatId,
                    runId,
                    {
                      ...(deps.maxVersions !== undefined ? { maxVersions: deps.maxVersions } : {}),
                      ...(deps.maxScanTotalBytes !== undefined
                        ? { maxScanTotalBytes: deps.maxScanTotalBytes }
                        : {}),
                      shouldContinue: isCurrent,
                      excludeRelativePaths: scannedInSweep,
                    },
                  ).pipe(Effect.orElseSucceed(() => null));
                }),
              );
              if (nextSummary === null) {
                return;
              }
              for (const rel of nextSummary.scannedRelativePaths) {
                scannedInSweep.add(rel);
              }
              if (nextSummary.createdVersions.length > 0 && isCurrent()) {
                deps.onCreatedVersions?.(scope, nextSummary.createdVersions);
                yield* deps.emitVisibleOrBackground(scope, chatId);
              }
              if (!nextSummary.hasDeferredFiles || nextSummary.scannedCount === 0) {
                return;
              }
            }
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                if (activeTokens.get(key) === token) {
                  activeTokens.delete(key);
                }
                if (deps.onDrainComplete !== undefined) {
                  yield* deps.onDrainComplete();
                }
              }),
            ),
          ),
          deps.serviceScope,
        ),
      ),
    );
  };

  return { schedule, cancel, cancelScope };
};
