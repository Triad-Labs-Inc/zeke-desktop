import {
  MainToRunnerEnvelope,
  type MainToRunnerMessage,
  RunnerToMainEnvelope,
  type RunTarget,
  type StudioProvider,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import {
  type RunnerProcessFactory,
  type RunnerProcessHandle,
  RunnerSupervisor,
  type RunnerSupervisorOptions,
  type StartRunPayload,
} from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import {
  type HarnessAdapter,
  makeHarnessRegistry,
  makeProviderSessions,
} from "../src/runner/HarnessAdapter.ts";
import { type RunnerPort, startRunnerRuntime } from "../src/runner/RunnerRuntime.ts";

/**
 * Shared test fixtures for `StudioRunnerChaos.test.ts` and
 * `StudioRunnerReliability.test.ts`.
 */

const tempFolders: Array<string> = [];

export const makeTempDir = (prefix = "zeke-studio-test-"): string => {
  const folder = mkdtempSync(path.join(tmpdir(), prefix));
  tempFolders.push(folder);
  return folder;
};

export const cleanupTempDirs = (): void => {
  while (tempFolders.length > 0) {
    const folder = tempFolders.pop();
    if (folder !== undefined) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
};

export const makeReadyClaudeDiscoveryDeps = (modelId = "claude-sonnet-4-6"): CliDiscoveryDeps => ({
  resolvedPath: () => "/Users/test/.local/bin",
  findBinary: () => "/Users/test/.local/bin/claude",
  execProbe: async (_bin, args) =>
    args[0] === "--version"
      ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
      : {
          exitCode: 0,
          stdout: JSON.stringify({ loggedIn: true }),
          stderr: "",
          timedOut: false,
        },
  discoverModels: async () => [
    {
      id: modelId,
      label: modelId === "claude-opus-4-6" ? "Opus 4.6" : "Sonnet 4.6",
      description: "Test model",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    },
  ],
});

export const waitFor = async (
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition.");
};

/** Only these are faked for {@link passTimeOnce}: what it watches goes on by itself. */
export const timersToPass: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout"],
};

/** Lets `millis` pass on faked timers ({@link timersToPass}) once what is tested has come `there`. */
export const passTimeOnce = async (there: () => boolean, millis: number): Promise<void> => {
  // Neither faked: a test may hold `Date` still too.
  const latest = performance.now() + 10_000;
  while (!there()) {
    if (performance.now() > latest) {
      throw new Error("Timed out waiting for condition.");
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  vi.advanceTimersByTime(millis);
};

export const waitForEffect = <E, R>(
  predicate: () => Effect.Effect<boolean, E, R>,
  timeoutMs = 5_000,
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (yield* predicate()) {
        return undefined;
      }
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 15)));
    }
    return yield* Effect.die(new Error("Timed out waiting for condition."));
  });

export const makeBaseTarget = (
  extra?: Record<string, unknown>,
  provider: StudioProvider = "claude-code",
  model = "fake-model-v1",
): RunTarget => ({
  providerInstanceId: `${provider}:fake`,
  provider,
  model,
  options: {
    permissionMode: "supervised",
    reasoningEffort: "medium",
    ...(extra !== undefined ? { extra } : {}),
  },
});

export const makeStartPayload = (
  run: StudioRun,
  prompt: string,
  workDir: string,
): StartRunPayload => ({
  runId: run.runId,
  chatId: run.chatId,
  prompt,
  fallbackPrompt: null,
  workDir,
  protectedRoots: [],
  inputsDir: null,
  attachments: [],
  target: run.target,
  providerSessionId: null,
  nativeSessionRef: null,
  resumeGeneration: 0,
});

const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);
const decodeRunnerEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope);

/**
 * Pairs a `RunnerProcessHandle` (Main side) with a live `RunnerRuntime` running
 * in-process over asynchronous delivery, supporting deterministic abrupt crashes
 * and custom adapter registration.
 */
export const makePairedRunnerFactory = (hooks?: {
  readonly adapters?: (controls: {
    readonly crashCurrent: () => void;
  }) => ReadonlyArray<HarnessAdapter>;
  readonly onSpawnedPgid?: (pgid: number) => void;
  readonly coalesceMillis?: number;
  readonly coalesceMaxBytes?: number;
  readonly cancelSettleTimeoutMillis?: number;
  readonly maxQueuedBytesPerRun?: number;
  readonly maxQueuedBytesGlobal?: number;
  readonly onRunnerFrame?: (frame: RunnerToMainEnvelope) => void;
}) => {
  let spawnCount = 0;
  let crashCurrent: (() => void) | undefined;

  const factory: RunnerProcessFactory = (): RunnerProcessHandle => {
    spawnCount += 1;
    let exited = false;
    const mainListeners = new Set<(message: unknown) => void>();
    const runnerListeners = new Set<(message: unknown) => void>();
    const runnerCloseListeners = new Set<() => void>();
    const exitListeners = new Set<(code: number | null) => void>();

    const runnerPort: RunnerPort = {
      send: (message) => {
        if (exited) {
          return;
        }
        hooks?.onRunnerFrame?.(decodeRunnerEnvelope(message));
        queueMicrotask(() => {
          if (exited) {
            return;
          }
          for (const listener of mainListeners) {
            listener(message);
          }
        });
      },
      onMessage: (handler) => {
        runnerListeners.add(handler);
        return () => runnerListeners.delete(handler);
      },
      onClose: (handler) => {
        runnerCloseListeners.add(handler);
        return () => runnerCloseListeners.delete(handler);
      },
    };

    const simulateAbruptCrash = () => {
      if (exited) {
        return;
      }
      exited = true;
      // Intentionally skip runnerCloseListeners so Main's PGID reaper is proven directly.
      queueMicrotask(() => {
        for (const listener of exitListeners) {
          listener(137);
        }
      });
    };
    crashCurrent = simulateAbruptCrash;

    const adapters =
      hooks?.adapters !== undefined
        ? hooks.adapters({ crashCurrent: simulateAbruptCrash })
        : [
            makeFakeAdapter({
              provider: "claude-code",
              onChildSpawned: ({ pgid }) => hooks?.onSpawnedPgid?.(pgid),
              onSimulateCrash: () => simulateAbruptCrash(),
            }),
          ];

    const runtime = startRunnerRuntime({
      port: runnerPort,
      registry: makeHarnessRegistry(adapters),
      sessions: makeProviderSessions(),
      coalesceMillis: hooks?.coalesceMillis ?? 5,
      ...(hooks?.coalesceMaxBytes !== undefined
        ? { coalesceMaxBytes: hooks.coalesceMaxBytes }
        : {}),
      ...(hooks?.cancelSettleTimeoutMillis !== undefined
        ? { cancelSettleTimeoutMillis: hooks.cancelSettleTimeoutMillis }
        : {}),
      ...(hooks?.maxQueuedBytesPerRun !== undefined
        ? { maxQueuedBytesPerRun: hooks.maxQueuedBytesPerRun }
        : {}),
      ...(hooks?.maxQueuedBytesGlobal !== undefined
        ? { maxQueuedBytesGlobal: hooks.maxQueuedBytesGlobal }
        : {}),
    });

    return {
      send: (message) => {
        if (exited) {
          return;
        }
        queueMicrotask(() => {
          if (exited) {
            return;
          }
          for (const listener of runnerListeners) {
            listener(message);
          }
        });
      },
      onMessage: (handler) => {
        mainListeners.add(handler);
        return () => mainListeners.delete(handler);
      },
      onExit: (handler) => {
        exitListeners.add(handler);
        return () => exitListeners.delete(handler);
      },
      kill: () => {
        if (exited) {
          return;
        }
        exited = true;
        void runtime.stop();
        for (const listener of runnerCloseListeners) {
          listener();
        }
        for (const listener of exitListeners) {
          listener(0);
        }
      },
    };
  };

  return {
    factory,
    getSpawnCount: () => spawnCount,
    crashCurrent: () => crashCurrent?.(),
  };
};

/**
 * Direct scripted runner handle giving tests deterministic control over exact
 * wire `epoch` and `seq` values and full visibility into Main -> Runner messages.
 */
export const makeScriptedRunnerFactory = (options?: {
  readonly onMainEnvelope?: (
    envelope: MainToRunnerEnvelope,
    helpers: {
      readonly emit: (
        seq: number,
        payload: RunnerToMainEnvelope["payload"],
        epoch?: number,
      ) => void;
      readonly allocSeq: () => number;
      readonly getEpoch: () => number;
    },
  ) => void;
}) => {
  const ackedSeqs: Array<number> = [];
  const mainListeners = new Set<(raw: unknown) => void>();
  const exitListeners = new Set<(code: number | null) => void>();
  let currentEpoch = 0;
  let nextSeq = 0;

  const allocSeq = () => {
    nextSeq += 1;
    return nextSeq;
  };

  const emit = (seq: number, payload: RunnerToMainEnvelope["payload"], epoch = currentEpoch) => {
    const msg: RunnerToMainEnvelope = { protocolVersion: 1, epoch, seq, payload };
    for (const listener of mainListeners) {
      listener(msg);
    }
  };

  const factory: RunnerProcessFactory = (): RunnerProcessHandle => {
    nextSeq = 0;
    queueMicrotask(() => {
      emit(0, { _tag: "Hello", runnerPid: process.pid }, 0);
    });
    return {
      send: (raw) => {
        const env = decodeMainEnvelope(raw);
        if (env.payload["_tag"] === "Initialize") {
          currentEpoch = env.epoch;
          emit(allocSeq(), { _tag: "Ready" }, currentEpoch);
        } else if (env.payload["_tag"] === "Ack") {
          ackedSeqs.push(env.payload.ackedSeq);
        }
        options?.onMainEnvelope?.(env, { emit, allocSeq, getEpoch: () => currentEpoch });
      },
      onMessage: (handler) => {
        mainListeners.add(handler);
        return () => mainListeners.delete(handler);
      },
      onExit: (handler) => {
        exitListeners.add(handler);
        return () => exitListeners.delete(handler);
      },
      kill: () => {},
    };
  };

  return {
    factory,
    ackedSeqs,
    allocSeq,
    emit,
    getEpoch: () => currentEpoch,
    triggerExit: (code = 137) => {
      for (const listener of Array.from(exitListeners)) {
        listener(code);
      }
    },
  };
};

export const makeSupervisorLayer = (
  storageRoot: string,
  options: RunnerSupervisorOptions,
  storeLayer?: Layer.Layer<StudioStore>,
) =>
  RunnerSupervisor.layer(options).pipe(
    Layer.provideMerge(storeLayer ?? StudioStore.layer({ storageRoot })),
  );

export const makeFaultStoreLayer = (
  storageRoot: string,
  override: (real: StudioStoreService) => Partial<StudioStoreService>,
) =>
  Layer.effect(
    StudioStore,
    Effect.gen(function* () {
      const real = yield* StudioStore;
      return { ...real, ...override(real) };
    }),
  ).pipe(Layer.provide(StudioStore.layer({ storageRoot })));

export const makeApprovalRequestedPayload = (
  runId: string,
  approvalId: string,
  requestedAt: string,
): Extract<RunnerToMainEnvelope["payload"], { readonly _tag: "ApprovalRequested" }> => ({
  _tag: "ApprovalRequested",
  runId,
  approvalId,
  kind: "command",
  title: "Run check",
  plainSummary: "Check status",
  technicalDetails: null,
  targetPath: null,
  requestedAt,
});

export const makeTextDeltaPayload = (
  runId: string,
  delta: string,
  createdAt: string,
): Extract<RunnerToMainEnvelope["payload"], { readonly _tag: "TextDelta" }> => ({
  _tag: "TextDelta",
  runId,
  delta,
  createdAt,
});

export const makeApprovalSettledPayload = (
  runId: string,
  approvalId: string,
  settledAt: string,
): Extract<RunnerToMainEnvelope["payload"], { readonly _tag: "ApprovalSettled" }> => ({
  _tag: "ApprovalSettled",
  runId,
  approvalId,
  settledAt,
});

export const makeStallingAdapter = (onStart?: () => void): HarnessAdapter => ({
  ...makeFakeAdapter({ provider: "claude-code" }),
  startRun: async (input) => {
    onStart?.();
    input.emitter.emitStarted();
    return { cancel: async () => {}, done: new Promise<void>(() => {}) };
  },
});

export const makeStartRunCommand = (
  runId: string,
  chatId: string,
  workDir: string,
): Extract<MainToRunnerMessage, { readonly _tag: "StartRun" }> => ({
  _tag: "StartRun",
  runId,
  chatId,
  prompt: runId,
  fallbackPrompt: null,
  workDir,
  protectedRoots: [],
  inputsDir: null,
  attachments: [],
  target: makeBaseTarget(),
  providerSessionId: null,
  nativeSessionRef: null,
  resumeGeneration: 0,
});

export const makeStreamAdapter = (count: number, prefix: string, width: number): HarnessAdapter => {
  const baseAdapter = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...baseAdapter,
    startRun: async (input) => {
      input.emitter.emitStarted();
      for (let i = 0; i < count; i += 1) {
        input.emitter.emitTextDelta(`${prefix}-${i}-${"x".repeat(width)}|`);
      }
      input.emitter.emitTerminal({ status: "completed" });
      return { cancel: async () => {}, done: Promise.resolve() };
    },
  };
};

export const withReadySupervisor = <A, E>(
  root: string,
  options: RunnerSupervisorOptions,
  body: (ctx: {
    readonly store: StudioStoreService;
    readonly supervisor: Effect.Success<typeof RunnerSupervisor>;
  }) => Effect.Effect<A, E, StudioStore | RunnerSupervisor>,
  storeLayer?: Layer.Layer<StudioStore>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const supervisor = yield* RunnerSupervisor;
    yield* supervisor.start;
    const ready = yield* supervisor.waitUntilReady(3_000);
    if (!ready) {
      return yield* Effect.die(new Error("RunnerSupervisor did not become ready."));
    }
    return yield* body({ store, supervisor });
  }).pipe(Effect.provide(makeSupervisorLayer(root, options, storeLayer)));

export const startAndDispatchRun = (args: {
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly workDir: string;
  readonly target?: RunTarget;
  readonly recoveryOfRunId?: string;
}) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const supervisor = yield* RunnerSupervisor;
    const { run } = yield* store.startRun(args.scope, {
      chatId: args.chatId,
      clientRequestId: args.clientRequestId,
      prompt: args.prompt,
      target: args.target ?? makeBaseTarget(),
      ...(args.recoveryOfRunId !== undefined ? { recoveryOfRunId: args.recoveryOfRunId } : {}),
    });
    const dispatched = yield* supervisor.dispatchRun(
      args.scope,
      makeStartPayload(run, args.prompt, args.workDir),
    );
    return { run, dispatched };
  });

export const makeDirectRuntimeHarness = (options: {
  readonly adapters: ReadonlyArray<HarnessAdapter>;
  readonly coalesceMillis?: number;
  readonly coalesceMaxBytes?: number;
  readonly cancelSettleTimeoutMillis?: number;
  readonly mainCallTimeoutMillis?: number;
  readonly maxQueuedBytesPerRun?: number;
  readonly maxQueuedBytesGlobal?: number;
  readonly onOutbound?: (
    envelope: RunnerToMainEnvelope,
    sendMain: (payload: MainToRunnerMessage, seq: number, epoch?: number) => void,
  ) => void;
}) => {
  const outbound: Array<RunnerToMainEnvelope> = [];
  const listeners = new Set<(message: unknown) => void>();
  const sendMain = (payload: MainToRunnerMessage, seq: number, epoch = 1) => {
    const envelope: MainToRunnerEnvelope = { protocolVersion: 1, epoch, seq, payload };
    for (const listener of listeners) {
      listener(envelope);
    }
  };
  const port: RunnerPort = {
    send: (message) => {
      const env = decodeRunnerEnvelope(message);
      outbound.push(env);
      options.onOutbound?.(env, sendMain);
    },
    onMessage: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    onClose: () => () => {},
  };
  const runtime = startRunnerRuntime({
    port,
    registry: makeHarnessRegistry(options.adapters),
    sessions: makeProviderSessions(),
    ...(options.coalesceMillis !== undefined ? { coalesceMillis: options.coalesceMillis } : {}),
    ...(options.coalesceMaxBytes !== undefined
      ? { coalesceMaxBytes: options.coalesceMaxBytes }
      : {}),
    ...(options.cancelSettleTimeoutMillis !== undefined
      ? { cancelSettleTimeoutMillis: options.cancelSettleTimeoutMillis }
      : {}),
    ...(options.mainCallTimeoutMillis !== undefined
      ? { mainCallTimeoutMillis: options.mainCallTimeoutMillis }
      : {}),
    ...(options.maxQueuedBytesPerRun !== undefined
      ? { maxQueuedBytesPerRun: options.maxQueuedBytesPerRun }
      : {}),
    ...(options.maxQueuedBytesGlobal !== undefined
      ? { maxQueuedBytesGlobal: options.maxQueuedBytesGlobal }
      : {}),
  });
  return { outbound, sendMain, runtime };
};
