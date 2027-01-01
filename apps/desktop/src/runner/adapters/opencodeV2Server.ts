import type { OpenCodeClient } from "@opencode/client/effect";
import { Effect } from "effect";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sharedAgentServerId } from "../../studio/sharedAgentServers.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { pickProviderEnv } from "../providerEnv.ts";
import { raceWithAbort } from "./adapterUtils.ts";
import { canonicalizeConfigDir } from "./credentialLock.ts";
import { parseLoopbackOpenCodeServerUrl } from "./opencodeProtocol.ts";
import {
  assertLoopbackOpenCode2Url,
  buildOpenCode2Env,
  createOpenCode2Client,
  type OpenCode2Info,
  verifyOpenCode2Info,
} from "./opencodeV2Protocol.ts";

/**
 * Shared OpenCode 2.x server owner & lifecycle pool, modeled after T3 Code's
 * `OpenCodeServerOwner` + `OpenCode2Server` and Zeke's pooled `CodexAdapter`.
 *
 * Security & lifecycle invariants:
 * - One OpenCode 2.x process serves all directories via per-request `location`,
 *   so we key pooled daemons by `(canonicalBinaryPath, canonicalConfigDir, credentialGeneration)`.
 * - Always spawns with `cwd: tmpdir()` and `sharedDaemon: true` so no chat
 *   workspace leaks across sibling runs or blocks deletion, and single-turn
 *   cancellation never kills sibling turns while runner exit / Main reaper
 *   always reaps the detached process group.
 * - Reference-counted borrows keep the daemon alive while turns are active and
 *   tear it down automatically after `idleCloseMillis` (default 30s) with zero
 *   borrowers.
 * - Tracks per-directory active runs and ownership of the run's own MCP servers
 *   (`studio_documents` and the connected apps' gateway): OpenCode 2 scopes
 *   `mcp.add` to `location.directory`, so if another run is already active in the
 *   same `workDir` and either run has such a server, the incoming run uses an
 *   isolated one-shot v2 server so no run sees or overwrites another's.
 */

export const defaultOpenCode2IdleCloseMillis = 30_000;
const serverStartupTimeoutMillis = 20_000;
const maxStartupOutputChars = 64 * 1024;

export interface SpawnedOpenCode2Process {
  readonly baseUrl: string;
  readonly password: string;
  readonly terminate: (graceMillis?: number) => Promise<void>;
  readonly onExit?: (listener: () => void) => () => void;
}

export type OpenCode2ProcessSpawner = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly configDir: string | null;
  readonly password: string;
  readonly configContent: string;
  readonly sharedDaemon: boolean;
  readonly processHost: AdapterRunInput["processHost"];
  readonly signal: AbortSignal;
}) => Promise<SpawnedOpenCode2Process>;

export interface BorrowedOpenCode2Server {
  readonly baseUrl: string;
  readonly password: string;
  readonly client: OpenCodeClient;
  readonly info: OpenCode2Info;
  readonly shared: boolean;
  /**
   * `isClean: false` says that something of the run may still be registered. The server is then
   * lent to nobody again, and ends with its last run.
   */
  readonly release: (options?: { readonly isClean: boolean }) => Promise<void>;
}

export const canonicalizeOpenCode2Path = (rawPath: string): string => {
  const resolved = path.resolve(rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};

export const opencode2ServerKeyOf = (
  binaryPath: string,
  configDir: string | null,
  credentialGeneration: number,
): string =>
  `${canonicalizeOpenCode2Path(binaryPath)}\0${canonicalizeConfigDir(configDir)}\0${credentialGeneration}`;

export const defaultSpawnOpenCode2Process: OpenCode2ProcessSpawner = async (options) => {
  const serverEnv = buildOpenCode2Env({
    baseEnv: process.env,
    password: options.password,
    configContent: options.configContent,
    configDirEnvKey: "OPENCODE_CONFIG_DIR",
    configDir: options.configDir,
  });

  let output = "";
  let exited = false;
  let spawnedChild: ChildProcess | undefined;
  const exitListeners = new Set<() => void>();
  let resolveUrl: ((url: string | null) => void) | undefined;
  const urlPromise = new Promise<string | null>((resolve) => {
    resolveUrl = resolve;
  });

  const onStartupChunk = (chunk: Buffer) => {
    if (output.length < maxStartupOutputChars) {
      output += chunk.toString("utf8");
    }
    const found = parseLoopbackOpenCodeServerUrl(output);
    if (found !== null) {
      resolveUrl?.(found);
    }
  };

  const detachStartupListeners = () => {
    output = "";
    spawnedChild?.stdout?.off("data", onStartupChunk);
    spawnedChild?.stderr?.off("data", onStartupChunk);
    // Keep stdio pipes drained for the lifetime of a long-lived shared daemon
    // without retaining startup buffers or re-parsing subsequent log lines.
    spawnedChild?.stdout?.resume();
    spawnedChild?.stderr?.resume();
  };

  const spawned = await Effect.runPromise(
    options.processHost.spawnTracked({
      runId: options.runId,
      command: options.binaryPath,
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      cwd: options.cwd,
      env: { ...pickProviderEnv("opencode"), ...serverEnv },
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.sharedDaemon ? { sharedDaemon: true } : {}),
      onSpawned: (child) => {
        spawnedChild = child;
        child.stdout?.on("error", () => undefined);
        child.stderr?.on("error", () => undefined);
        child.stdout?.on("data", onStartupChunk);
        child.stderr?.on("data", onStartupChunk);
      },
      onExit: () => {
        exited = true;
        detachStartupListeners();
        resolveUrl?.(null);
        for (const listener of exitListeners) {
          listener();
        }
        exitListeners.clear();
      },
    }),
  );

  const terminate = async (graceMillis = 1_500) => {
    if (exited) {
      return;
    }
    await Effect.runPromise(options.processHost.terminateChild(spawned.pgid, graceMillis));
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = await raceWithAbort(
    Promise.race([
      urlPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), serverStartupTimeoutMillis);
        timer.unref();
      }),
    ]),
    options.signal,
  ).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    detachStartupListeners();
  });

  if (raced.aborted || raced.value === null) {
    await terminate(500).catch(() => undefined);
    throw new Error(raced.aborted ? "opencode_aborted" : "opencode_server_startup_failed");
  }

  return {
    baseUrl: raced.value,
    password: options.password,
    terminate,
    onExit: (listener) => {
      if (exited) {
        listener();
        return () => undefined;
      }
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
  };
};

interface PoolSlot {
  readonly key: string;
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  readonly startController: AbortController;
  readonly promise: Promise<PooledOpenCode2Server>;
  pendingBorrowers: number;
}

interface PooledOpenCode2Server {
  readonly key: string;
  readonly slot: PoolSlot;
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  readonly baseUrl: string;
  readonly process: SpawnedOpenCode2Process;
  readonly client: OpenCodeClient;
  readonly info: OpenCode2Info;
  readonly activeRunCountByDir: Map<string, number>;
  readonly mcpOwnersByDir: Map<string, string>;
  borrowers: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  exited: boolean;
  unsubscribeExit: (() => void) | undefined;
  retirePromise: Promise<void> | undefined;
}

export interface OpenCode2ServerPool {
  readonly borrow: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
    readonly workDir: string;
    readonly needsOwnMcp: boolean;
    readonly processHost: AdapterRunInput["processHost"];
    readonly signal: AbortSignal;
    readonly requestTimeoutMillis: number;
  }) => Promise<BorrowedOpenCode2Server>;
  /** Returns a live pooled client if one is already warm for this identity (never spawns). */
  readonly peekClient: (options: {
    readonly binaryPath: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => OpenCodeClient | null;
  readonly retireMatching: (options: {
    readonly canonicalConfigDir: string;
    readonly beforeGeneration: number;
    readonly turnsEnded?: Promise<unknown>;
  }) => Promise<void>;
  /**
   * No server starts or is lent from then on. The ones at work end once `turnsEnded` settles, as
   * in `retireMatching`: only OpenCode can end the commands of its turns.
   */
  readonly dispose: (graceMillis?: number, turnsEnded?: Promise<unknown>) => Promise<void>;
}

export const createOpenCode2ServerPool = (
  options: {
    readonly spawnProcess?: OpenCode2ProcessSpawner;
    readonly idleCloseMillis?: number;
  } = {},
): OpenCode2ServerPool => {
  const spawnProcess = options.spawnProcess ?? defaultSpawnOpenCode2Process;
  const idleCloseMillis = options.idleCloseMillis ?? defaultOpenCode2IdleCloseMillis;

  const slots = new Map<string, PoolSlot>();
  const liveServers = new Set<PooledOpenCode2Server>();
  const isolatedTerminators = new Set<(graceMillis?: number) => Promise<void>>();
  const retiredBeforeByConfigDir = new Map<string, number>();
  let disposeEpoch = 0;
  let disposeGraceMillis: number | undefined;

  const isGenerationRetired = (canonicalConfigDir: string, generation: number): boolean =>
    generation < (retiredBeforeByConfigDir.get(canonicalConfigDir) ?? 0);

  const clearIdleTimer = (server: PooledOpenCode2Server) => {
    if (server.idleTimer !== undefined) {
      clearTimeout(server.idleTimer);
      server.idleTimer = undefined;
    }
  };

  const retireServer = async (
    server: PooledOpenCode2Server,
    graceMillis?: number,
  ): Promise<void> => {
    clearIdleTimer(server);
    if (slots.get(server.key) === server.slot) {
      slots.delete(server.key);
    }
    if (server.retirePromise !== undefined) {
      await server.retirePromise;
      return;
    }
    liveServers.delete(server);
    server.unsubscribeExit?.();
    server.unsubscribeExit = undefined;
    server.retirePromise = server.process.terminate(graceMillis).catch(() => undefined);
    await server.retirePromise;
  };

  const scheduleIdleClose = (server: PooledOpenCode2Server) => {
    clearIdleTimer(server);
    if (
      server.borrowers > 0 ||
      server.slot.pendingBorrowers > 0 ||
      server.exited ||
      server.retirePromise !== undefined
    ) {
      return;
    }
    if (idleCloseMillis <= 0) {
      void retireServer(server);
      return;
    }
    server.idleTimer = setTimeout(() => {
      server.idleTimer = undefined;
      if (server.borrowers === 0 && server.slot.pendingBorrowers === 0) {
        void retireServer(server);
      }
    }, idleCloseMillis);
    server.idleTimer.unref();
  };

  const spawnAndVerify = async (opts: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly configDir: string | null;
    readonly sharedDaemon: boolean;
    readonly processHost: AdapterRunInput["processHost"];
    readonly signal: AbortSignal;
    readonly requestTimeoutMillis: number;
  }): Promise<{
    readonly baseUrl: string;
    readonly process: SpawnedOpenCode2Process;
    readonly client: OpenCodeClient;
    readonly info: OpenCode2Info;
  }> => {
    const password = randomBytes(32).toString("hex");
    const proc = await spawnProcess({
      runId: opts.runId,
      binaryPath: opts.binaryPath,
      cwd: opts.cwd,
      configDir: opts.configDir,
      password,
      configContent: "{}",
      sharedDaemon: opts.sharedDaemon,
      processHost: opts.processHost,
      signal: opts.signal,
    });
    try {
      const safeBaseUrl = assertLoopbackOpenCode2Url(proc.baseUrl);
      const client = await createOpenCode2Client({
        baseUrl: safeBaseUrl,
        password: proc.password,
        requestTimeoutMillis: opts.requestTimeoutMillis,
      });
      const info = await verifyOpenCode2Info({
        baseUrl: safeBaseUrl,
        password: proc.password,
        client,
        signal: opts.signal,
        timeoutMillis: opts.requestTimeoutMillis,
      });
      if (info === null) {
        throw new Error("OpenCode 2.x server `/api/info` verification failed.");
      }
      return { baseUrl: safeBaseUrl, process: proc, client, info };
    } catch (error) {
      await proc.terminate(500).catch(() => undefined);
      throw error;
    }
  };

  const getOrCreateSlot = (opts: {
    readonly binaryPath: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
    readonly processHost: AdapterRunInput["processHost"];
    readonly requestTimeoutMillis: number;
  }): PoolSlot => {
    const key = opencode2ServerKeyOf(opts.binaryPath, opts.configDir, opts.credentialGeneration);
    const existing = slots.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const startDisposeEpoch = disposeEpoch;
    const canonicalConfigDir = canonicalizeConfigDir(opts.configDir);
    const startController = new AbortController();
    let slotRef!: PoolSlot;

    const promise = (async (): Promise<PooledOpenCode2Server> => {
      const started = await spawnAndVerify({
        runId: sharedAgentServerId("opencode", randomUUID()),
        binaryPath: opts.binaryPath,
        cwd: tmpdir(),
        configDir: opts.configDir,
        sharedDaemon: true,
        processHost: opts.processHost,
        signal: startController.signal,
        requestTimeoutMillis: opts.requestTimeoutMillis,
      });

      if (
        startDisposeEpoch !== disposeEpoch ||
        startController.signal.aborted ||
        isGenerationRetired(canonicalConfigDir, opts.credentialGeneration)
      ) {
        await started.process.terminate(500).catch(() => undefined);
        throw new Error(
          startDisposeEpoch !== disposeEpoch ? "opencode_adapter_disposed" : "opencode_aborted",
        );
      }

      const server: PooledOpenCode2Server = {
        key,
        slot: slotRef,
        canonicalConfigDir,
        credentialGeneration: opts.credentialGeneration,
        baseUrl: started.baseUrl,
        process: started.process,
        client: started.client,
        info: started.info,
        activeRunCountByDir: new Map(),
        mcpOwnersByDir: new Map(),
        borrowers: 0,
        idleTimer: undefined,
        exited: false,
        unsubscribeExit: undefined,
        retirePromise: undefined,
      };
      server.unsubscribeExit = started.process.onExit?.(() => {
        server.exited = true;
        clearIdleTimer(server);
        if (slots.get(key) === slotRef) {
          slots.delete(key);
        }
        liveServers.delete(server);
      });
      if (!server.exited) {
        liveServers.add(server);
        // If every caller waiting on startup aborted before we finished, arm idle close
        // immediately so the daemon never lingers with `borrowers: 0`.
        if (slotRef.pendingBorrowers === 0) {
          scheduleIdleClose(server);
        }
      }
      return server;
    })();

    const slot: PoolSlot = {
      key,
      canonicalConfigDir,
      credentialGeneration: opts.credentialGeneration,
      startController,
      promise,
      pendingBorrowers: 0,
    };
    slotRef = slot;
    slots.set(key, slot);

    void promise.catch(() => {
      if (slots.get(key) === slot) {
        slots.delete(key);
      }
    });

    return slot;
  };

  const awaitSlotForBorrow = async (
    slot: PoolSlot,
    signal: AbortSignal,
  ): Promise<PooledOpenCode2Server> => {
    slot.pendingBorrowers += 1;
    try {
      const raced = await raceWithAbort(slot.promise, signal);
      if (raced.aborted) {
        throw new Error("opencode_aborted");
      }
      return raced.value;
    } finally {
      slot.pendingBorrowers = Math.max(0, slot.pendingBorrowers - 1);
      if (slot.pendingBorrowers === 0) {
        void slot.promise
          .then((server) => {
            if (server.borrowers === 0) {
              scheduleIdleClose(server);
            }
          })
          .catch(() => undefined);
      }
    }
  };

  return {
    borrow: async (borrowOpts): Promise<BorrowedOpenCode2Server> => {
      const startDisposeEpoch = disposeEpoch;
      const canonicalConfigDir = canonicalizeConfigDir(borrowOpts.configDir);
      const canonicalWorkDir = canonicalizeOpenCode2Path(borrowOpts.workDir);

      const assertBorrowAllowed = () => {
        if (borrowOpts.signal.aborted) {
          throw new Error("opencode_aborted");
        }
        if (startDisposeEpoch !== disposeEpoch) {
          throw new Error("opencode_adapter_disposed");
        }
        if (isGenerationRetired(canonicalConfigDir, borrowOpts.credentialGeneration)) {
          throw new Error("opencode_session_retired");
        }
      };

      assertBorrowAllowed();

      // Acquire or reuse the shared pooled server for this identity (at most 1 retry if dead).
      let slot = getOrCreateSlot({
        binaryPath: borrowOpts.binaryPath,
        configDir: borrowOpts.configDir,
        credentialGeneration: borrowOpts.credentialGeneration,
        processHost: borrowOpts.processHost,
        requestTimeoutMillis: borrowOpts.requestTimeoutMillis,
      });
      let server = await awaitSlotForBorrow(slot, borrowOpts.signal);
      assertBorrowAllowed();

      // No longer lent: it ended, or a run left something in it, maybe while this one waited.
      if (slots.get(slot.key) !== slot) {
        slot = getOrCreateSlot({
          binaryPath: borrowOpts.binaryPath,
          configDir: borrowOpts.configDir,
          credentialGeneration: borrowOpts.credentialGeneration,
          processHost: borrowOpts.processHost,
          requestTimeoutMillis: borrowOpts.requestTimeoutMillis,
        });
        server = await awaitSlotForBorrow(slot, borrowOpts.signal);
        assertBorrowAllowed();
        if (slots.get(slot.key) !== slot) {
          throw new Error("opencode_server_startup_failed");
        }
      }

      // OpenCode 2 scopes `mcp.add` to `location.directory` (all sessions in that workDir).
      // Isolate onto a dedicated one-shot server whenever another run is active in the same
      // `workDir` and either run has MCP servers of its own, so per-run Bearer tokens and
      // bridges are never shared or overwritten across concurrent runs.
      const dirHasActiveRuns = (server.activeRunCountByDir.get(canonicalWorkDir) ?? 0) > 0;
      const dirHasMcpOwner = server.mcpOwnersByDir.has(canonicalWorkDir);
      if ((borrowOpts.needsOwnMcp && dirHasActiveRuns) || dirHasMcpOwner) {
        const isolated = await spawnAndVerify({
          runId: borrowOpts.runId,
          binaryPath: borrowOpts.binaryPath,
          cwd: borrowOpts.workDir,
          configDir: borrowOpts.configDir,
          sharedDaemon: false,
          processHost: borrowOpts.processHost,
          signal: borrowOpts.signal,
          requestTimeoutMillis: borrowOpts.requestTimeoutMillis,
        });
        if (
          borrowOpts.signal.aborted ||
          startDisposeEpoch !== disposeEpoch ||
          isGenerationRetired(canonicalConfigDir, borrowOpts.credentialGeneration)
        ) {
          await isolated.process.terminate(500).catch(() => undefined);
          assertBorrowAllowed();
        }
        isolatedTerminators.add(isolated.process.terminate);
        let released = false;
        return {
          baseUrl: isolated.baseUrl,
          password: isolated.process.password,
          client: isolated.client,
          info: isolated.info,
          shared: false,
          release: async () => {
            if (released) return;
            released = true;
            isolatedTerminators.delete(isolated.process.terminate);
            await isolated.process.terminate().catch(() => undefined);
          },
        };
      }

      clearIdleTimer(server);
      server.borrowers += 1;
      server.activeRunCountByDir.set(
        canonicalWorkDir,
        (server.activeRunCountByDir.get(canonicalWorkDir) ?? 0) + 1,
      );
      if (borrowOpts.needsOwnMcp) {
        server.mcpOwnersByDir.set(canonicalWorkDir, borrowOpts.runId);
      }

      let released = false;
      return {
        baseUrl: server.baseUrl,
        password: server.process.password,
        client: server.client,
        info: server.info,
        shared: true,
        release: async ({ isClean } = { isClean: true }) => {
          if (released) return;
          released = true;
          if (!isClean && slots.get(server.key) === server.slot) slots.delete(server.key);
          const nextDirCount = Math.max(
            0,
            (server.activeRunCountByDir.get(canonicalWorkDir) ?? 0) - 1,
          );
          if (nextDirCount === 0) {
            server.activeRunCountByDir.delete(canonicalWorkDir);
          } else {
            server.activeRunCountByDir.set(canonicalWorkDir, nextDirCount);
          }
          if (
            borrowOpts.needsOwnMcp &&
            server.mcpOwnersByDir.get(canonicalWorkDir) === borrowOpts.runId
          ) {
            server.mcpOwnersByDir.delete(canonicalWorkDir);
          }
          server.borrowers = Math.max(0, server.borrowers - 1);
          if (server.borrowers === 0) {
            if (
              slots.get(server.key) !== server.slot ||
              disposeEpoch !== startDisposeEpoch ||
              isGenerationRetired(canonicalConfigDir, borrowOpts.credentialGeneration)
            ) {
              await retireServer(
                server,
                disposeEpoch === startDisposeEpoch ? undefined : disposeGraceMillis,
              );
            } else {
              scheduleIdleClose(server);
            }
          }
        },
      };
    },

    peekClient: ({ binaryPath, configDir, credentialGeneration }) => {
      const canonicalConfigDir = canonicalizeConfigDir(configDir);
      if (isGenerationRetired(canonicalConfigDir, credentialGeneration)) {
        return null;
      }
      const key = opencode2ServerKeyOf(binaryPath, configDir, credentialGeneration);
      for (const server of liveServers) {
        if (server.key === key && !server.exited && server.retirePromise === undefined) {
          return server.client;
        }
      }
      return null;
    },

    retireMatching: async ({ canonicalConfigDir, beforeGeneration, turnsEnded }) => {
      const prevFloor = retiredBeforeByConfigDir.get(canonicalConfigDir) ?? 0;
      if (beforeGeneration > prevFloor) {
        retiredBeforeByConfigDir.set(canonicalConfigDir, beforeGeneration);
      }
      const matchingSlots = Array.from(slots.values()).filter(
        (slot) =>
          slot.canonicalConfigDir === canonicalConfigDir &&
          slot.credentialGeneration < beforeGeneration,
      );
      for (const slot of matchingSlots) {
        if (slots.get(slot.key) === slot) {
          slots.delete(slot.key);
        }
        if (!slot.startController.signal.aborted) {
          slot.startController.abort("sessions_retired");
        }
      }
      const matchingServers = Array.from(liveServers).filter(
        (server) =>
          server.canonicalConfigDir === canonicalConfigDir &&
          server.credentialGeneration < beforeGeneration,
      );
      await turnsEnded;
      await Promise.all([
        ...matchingServers.map((server) => retireServer(server)),
        ...matchingSlots.map((slot) =>
          slot.promise.then((server) => retireServer(server)).catch(() => undefined),
        ),
      ]);
    },

    dispose: async (graceMillis, turnsEnded) => {
      disposeEpoch += 1;
      disposeGraceMillis = graceMillis;
      const allSlots = Array.from(slots.values());
      slots.clear();
      for (const slot of allSlots) {
        if (!slot.startController.signal.aborted) {
          slot.startController.abort("adapter_disposed");
        }
      }
      const allServers = Array.from(liveServers);
      liveServers.clear();
      const allIsolated = Array.from(isolatedTerminators);
      isolatedTerminators.clear();

      await turnsEnded;
      await Promise.all([
        ...allServers.map((server) => retireServer(server, graceMillis)),
        ...allSlots.map((slot) =>
          slot.promise.then((server) => retireServer(server, graceMillis)).catch(() => undefined),
        ),
        ...allIsolated.map((terminate) => terminate(graceMillis).catch(() => undefined)),
      ]);
    },
  };
};
