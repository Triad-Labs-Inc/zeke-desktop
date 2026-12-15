import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioPermissionMode,
  StudioPlan,
  StudioPlanStep,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "../HarnessAdapter.ts";
import {
  appendActivityDetailSuffix,
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
  maxStudioActivityInlineChars,
  normalizePlanStepStatus,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
  studioClientVersion,
} from "./adapterUtils.ts";
import { type CliDiscoveryDeps, createCapabilityProber } from "./cliDiscovery.ts";
import {
  canonicalizeBinaryPath,
  canonicalizeConfigDir,
  type CredentialLockService,
  makeCredentialLock,
} from "./credentialLock.ts";
import {
  createJsonRpcTransport,
  isJsonRpcTransportFailure,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import { evaluateStudioFileWritePolicy } from "./pathContainment.ts";

/**
 * Codex harness adapter talking to user-installed `codex app-server --stdio`.
 *
 * Architectural invariants:
 * - Shares one persistent `codex app-server --stdio` process per
 *   `(canonicalBinaryPath, canonicalCodexHome)` registered with `sharedDaemon: true`
 *   so single-run cancellation never kills sibling chats while crash/shutdown still
 *   reaps its PGID cleanly.
 * - Correlates notifications arriving BEFORE `turn/start` ack via per-thread
 *   pending-turn tracking, and retires the pooled server only on transport close
 *   or RPC timeout (never on healthy-server application errors).
 * - Maps Zeke's 3 permission tiers fail-closed onto Codex v2 `approvalPolicy`
 *   and `sandboxPolicy`, and validates every file path in approval payloads.
 */

export type CodexApprovalPolicy =
  | "untrusted"
  | "on-request"
  | "never"
  | {
      readonly granular: {
        readonly sandbox_approval: boolean;
        readonly rules: boolean;
        readonly skill_approval: boolean;
        readonly request_permissions: boolean;
        readonly mcp_elicitations: boolean;
      };
    };

export interface CodexAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly rpcTimeoutMillis?: number;
  readonly spawnServer?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly codexHome: string | null;
    readonly processHost: AdapterRunInput["processHost"];
  }) => Promise<SpawnedStdioTransport>;
}

interface ActiveTurnController {
  readonly input: AdapterRunInput;
  readonly threadId: string;
  turnId: string | undefined;
  readonly settle: (result: {
    readonly status: "completed" | "cancelled" | "failed";
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }) => void;
  settled: boolean;
}

interface PooledCodexServer {
  readonly key: string;
  readonly binaryPath: string;
  readonly codexHome: string | null;
  readonly transport: JsonRpcTransport;
  readonly terminate: () => Promise<void>;
  readonly activeTurnsByTurnId: Map<string, ActiveTurnController>;
  readonly pendingTurnByThread: Map<string, ActiveTurnController>;
  readonly retiredTurnIds: Set<string>;
  poolPromise: Promise<PooledCodexServer> | undefined;
  retired: boolean;
}

const maxRetiredTurnIds = 500;

const recordRetiredTurnId = (server: PooledCodexServer, turnId: string) => {
  server.retiredTurnIds.add(turnId);
  if (server.retiredTurnIds.size > maxRetiredTurnIds) {
    const oldest = server.retiredTurnIds.values().next().value;
    if (oldest !== undefined) {
      server.retiredTurnIds.delete(oldest);
    }
  }
};

const canonicalWorkDirOf = (workDir: string): string => {
  try {
    return realpathSync.native(workDir);
  } catch {
    return workDir;
  }
};

/** Fail-closed mapping from Zeke permission tiers to Codex v2 `AskForApproval` + `SandboxPolicy`. */
export const mapCodexPermissionPolicy = (
  mode: StudioPermissionMode,
  workDir: string,
): {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access";
  readonly sandboxPolicy: Record<string, unknown>;
} => {
  const canonicalWork = canonicalWorkDirOf(workDir);
  switch (mode) {
    case "supervised":
      return {
        approvalPolicy: "untrusted",
        sandbox: "read-only",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      };
    case "allow_edits":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [canonicalWork],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case "full_access":
      return {
        approvalPolicy: {
          granular: {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: false,
            mcp_elicitations: true,
          },
        },
        sandbox: "danger-full-access",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
};

const mapCodexPlan = (params: Record<string, unknown>): StudioPlan | null => {
  if (!Array.isArray(params.plan)) {
    return null;
  }
  const steps: Array<StudioPlanStep> = [];
  for (let i = 0; i < params.plan.length; i += 1) {
    const raw: unknown = params.plan[i];
    if (!isRecord(raw) || typeof raw.step !== "string" || raw.step.trim().length === 0) {
      continue;
    }
    steps.push({
      id: `codex-step-${i + 1}`,
      label: clampStudioTitle(raw.step, `Step ${i + 1}`),
      status: normalizePlanStepStatus(raw.status),
    });
  }
  return steps.length > 0 ? { updatedAt: new Date().toISOString(), steps } : null;
};

const readCodexCommandText = (rawCommand: unknown): string => {
  if (typeof rawCommand === "string") {
    return rawCommand.trim();
  }
  if (Array.isArray(rawCommand)) {
    return rawCommand
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ")
      .trim();
  }
  return "";
};

export const mapCodexItemActivity = (
  item: Record<string, unknown>,
  status: "running" | "completed" | "failed",
): StudioActivityItem | null => {
  const itemType = typeof item.type === "string" ? item.type.trim() : "";
  if (itemType === "agentMessage" || itemType === "userMessage" || itemType.length === 0) {
    return null;
  }
  const id = clampStudioId(item.id);
  const kind: StudioActivityItem["kind"] =
    itemType === "commandExecution"
      ? "command"
      : itemType === "fileChange"
        ? "file"
        : itemType === "webSearch"
          ? "web"
          : itemType === "reasoning"
            ? "thinking"
            : "tool";

  let rawTitle = itemType === "reasoning" ? "Thinking" : itemType;
  let detail: string | null = null;
  if (itemType === "commandExecution") {
    const command = readCodexCommandText(item.command);
    if (command.length > 0) {
      rawTitle = firstSingleLine(command);
      if (command.includes("\n") || command.length > maxStudioActivityInlineChars) {
        detail = clampActivityDetail(command);
      }
    } else {
      rawTitle = "Run command";
    }
    if (status === "completed" && typeof item.exitCode === "number" && item.exitCode !== 0) {
      detail = appendActivityDetailSuffix(detail, `Exit code ${item.exitCode}`);
    }
  } else if (itemType === "fileChange") {
    const paths = extractCodexFileChangePaths(item);
    if (paths.length === 1) {
      rawTitle = `Update ${paths[0]}`;
    } else if (paths.length > 1) {
      rawTitle = `Update ${paths.length} files`;
      detail = clampActivityDetail(paths.join(", "));
    } else {
      rawTitle = "Updating files";
    }
  } else if (itemType === "webSearch") {
    const query = typeof item.query === "string" ? item.query.trim() : "";
    rawTitle = query.length > 0 ? `WebSearch · ${firstSingleLine(query)}` : "Searching the web";
  }

  const resolvedStatus: StudioActivityItem["status"] =
    status === "completed" &&
    itemType === "commandExecution" &&
    typeof item.exitCode === "number" &&
    item.exitCode !== 0
      ? "failed"
      : status;
  const now = new Date().toISOString();
  return {
    id,
    kind,
    title: clampStudioTitle(rawTitle, itemType),
    ...(detail !== null ? { detail } : {}),
    status: resolvedStatus,
    startedAt: now,
    ...(resolvedStatus !== "running" ? { finishedAt: now } : {}),
  };
};

const extractCodexFileChangePaths = (params: Record<string, unknown>): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  const pushString = (val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  };
  pushString(params.grantRoot);
  pushString(params.path);
  if (Array.isArray(params.paths)) {
    for (const entry of params.paths) {
      pushString(entry);
    }
  }
  const inspectChangeCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        if (isRecord(item)) {
          pushString(item.path);
          pushString(item.filePath);
          pushString(item.file_path);
        }
      }
    } else if (isRecord(collection)) {
      for (const key of Object.keys(collection)) {
        pushString(key);
      }
    }
  };
  inspectChangeCollection(params.changes);
  inspectChangeCollection(params.fileChanges);
  return paths;
};

const defaultSpawnCodexServer = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly codexHome: string | null;
  readonly processHost: AdapterRunInput["processHost"];
}): Promise<SpawnedStdioTransport> =>
  spawnTrackedStdioChild({
    provider: "codex",
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: ["app-server", "--stdio"],
    cwd: options.cwd,
    configDir: options.codexHome,
    processHost: options.processHost,
    sharedDaemon: true,
    killGraceMillis: 1_000,
  });

const codexServerKeyOf = (binaryPath: string, codexHome: string | null): string =>
  `${canonicalizeBinaryPath(binaryPath)}::${canonicalizeConfigDir(codexHome)}`;

export const makeCodexAdapter = (options: CodexAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  const spawnServer = options.spawnServer ?? defaultSpawnCodexServer;
  const pool = new Map<string, Promise<PooledCodexServer>>();
  const prober = createCapabilityProber({
    provider: "codex",
    configDir: options.configDir ?? null,
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  const resolveTurn = (
    server: PooledCodexServer,
    params: Record<string, unknown>,
  ): ActiveTurnController | undefined => {
    const incomingTurnId =
      typeof params.turnId === "string"
        ? params.turnId
        : isRecord(params.turn) && typeof params.turn.id === "string"
          ? params.turn.id
          : undefined;
    if (incomingTurnId !== undefined) {
      if (server.retiredTurnIds.has(incomingTurnId)) {
        return undefined;
      }
      const direct = server.activeTurnsByTurnId.get(incomingTurnId);
      if (direct !== undefined) {
        return direct;
      }
    }
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (threadId !== undefined) {
      // Thread-only matching is strictly limited to the `turn/start` handshake before `turn/start` resolves.
      const pending = server.pendingTurnByThread.get(threadId);
      if (pending !== undefined) {
        if (incomingTurnId !== undefined) {
          if (pending.turnId !== undefined && pending.turnId !== incomingTurnId) {
            return undefined;
          }
          if (pending.turnId === undefined) {
            pending.turnId = incomingTurnId;
            server.activeTurnsByTurnId.set(incomingTurnId, pending);
          }
        }
        return pending;
      }
    }
    return undefined;
  };

  const retireServer = async (
    key: string,
    server?: PooledCodexServer,
    reason = "server_retired",
  ) => {
    // Only evict the pool entry if it still points to this exact server instance.
    if (server === undefined || pool.get(key) === server.poolPromise) {
      pool.delete(key);
    }
    if (server === undefined || server.retired) {
      return;
    }
    server.retired = true;
    server.transport.close(reason);
    const allTurns = new Set<ActiveTurnController>([
      ...server.activeTurnsByTurnId.values(),
      ...server.pendingTurnByThread.values(),
    ]);
    server.activeTurnsByTurnId.clear();
    server.pendingTurnByThread.clear();
    for (const turn of allTurns) {
      if (!turn.settled) {
        turn.settle(
          turn.input.abortSignal.aborted
            ? { status: "cancelled" }
            : {
                status: "failed",
                errorCode: "codex_server_exited",
                errorMessage: "Codex app-server stopped unexpectedly.",
              },
        );
      }
    }
    await server.terminate().catch(() => undefined);
  };

  const handleServerRequest = async (
    server: PooledCodexServer,
    request: JsonRpcServerRequest,
  ): Promise<unknown> => {
    const params = isRecord(request.params) ? request.params : {};
    const turn = resolveTurn(server, params);

    if (
      request.method === "item/commandExecution/requestApproval" ||
      request.method === "execCommandApproval"
    ) {
      if (turn === undefined || turn.input.abortSignal.aborted) {
        return { decision: "decline" };
      }
      const command = typeof params.command === "string" ? params.command : "";
      const reason = typeof params.reason === "string" ? params.reason : null;
      const approvalId = randomUUID();
      try {
        const outcome = await turn.input.emitter.requestApproval({
          approvalId,
          kind: "command",
          title: "Run terminal command",
          plainSummary:
            reason ??
            (command.length > 0
              ? `Codex wants to run: ${command.slice(0, 140)}`
              : "Codex wants to run a terminal command."),
          technicalDetails: params,
          targetPath: typeof params.cwd === "string" ? params.cwd : null,
        });
        turn.input.emitter.emitApprovalSettled(approvalId);
        return { decision: outcome.decision === "approved" ? "accept" : "decline" };
      } catch {
        turn.input.emitter.emitApprovalSettled(approvalId);
        return { decision: "cancel" };
      }
    }

    if (
      request.method === "item/fileChange/requestApproval" ||
      request.method === "applyPatchApproval"
    ) {
      if (turn === undefined || turn.input.abortSignal.aborted) {
        return { decision: "decline" };
      }
      const candidatePaths = extractCodexFileChangePaths(params);
      for (const candidate of candidatePaths) {
        const policy = evaluateStudioFileWritePolicy({
          workDir: turn.input.workDir,
          inputsDir: turn.input.inputsDir,
          targetPath: candidate,
          mode: turn.input.target.options.permissionMode,
          allowCreateInSupervised: false,
        });
        if (policy.decision === "deny") {
          return { decision: "decline" };
        }
      }
      const primaryPath = candidatePaths[0] ?? null;
      const approvalId = randomUUID();
      try {
        const outcome = await turn.input.emitter.requestApproval({
          approvalId,
          kind: "file_write",
          title: clampStudioTitle(
            primaryPath !== null ? `Edit files in ${primaryPath}` : "",
            "Modify files",
          ),
          plainSummary:
            typeof params.reason === "string"
              ? params.reason
              : "Codex wants permission to modify files.",
          technicalDetails: params,
          targetPath: primaryPath,
        });
        turn.input.emitter.emitApprovalSettled(approvalId);
        return { decision: outcome.decision === "approved" ? "accept" : "decline" };
      } catch {
        turn.input.emitter.emitApprovalSettled(approvalId);
        return { decision: "cancel" };
      }
    }

    return { decision: "decline" };
  };

  const handleNotification = (server: PooledCodexServer, notification: JsonRpcNotification) => {
    const params = isRecord(notification.params) ? notification.params : {};
    const turn = resolveTurn(server, params);
    if (turn === undefined || turn.settled) {
      return;
    }

    if (
      notification.method === "item/agentMessage/delta" &&
      typeof params.delta === "string" &&
      params.delta.length > 0
    ) {
      turn.input.emitter.emitTextDelta(params.delta);
      return;
    }

    if (notification.method === "turn/plan/updated") {
      const plan = mapCodexPlan(params);
      if (plan !== null) {
        turn.input.emitter.emitPlan(plan);
      }
      return;
    }

    if (
      (notification.method === "item/started" || notification.method === "item/completed") &&
      isRecord(params.item)
    ) {
      const activity = mapCodexItemActivity(
        params.item,
        notification.method === "item/started" ? "running" : "completed",
      );
      if (activity !== null) {
        turn.input.emitter.emitActivity(activity);
      }
      return;
    }

    if (notification.method === "turn/completed") {
      const turnObj = isRecord(params.turn) ? params.turn : {};
      const status = typeof turnObj.status === "string" ? turnObj.status : "completed";
      if (status === "interrupted" || status === "cancelled") {
        turn.settle({ status: "cancelled" });
      } else if (status === "failed") {
        const errMsg =
          isRecord(turnObj.error) && typeof turnObj.error.message === "string"
            ? turnObj.error.message
            : "Codex turn failed.";
        turn.settle({ status: "failed", errorCode: "codex_turn_failed", errorMessage: errMsg });
      } else {
        turn.settle({ status: "completed" });
      }
    }
  };

  const getOrCreateServer = (
    input: AdapterRunInput,
    binaryPath: string,
    codexHome: string | null,
  ): Promise<PooledCodexServer> => {
    const key = codexServerKeyOf(binaryPath, codexHome);
    const existing = pool.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const createdRef: { promise: Promise<PooledCodexServer> | undefined } = { promise: undefined };
    const created: Promise<PooledCodexServer> = (async (): Promise<PooledCodexServer> => {
      const proc = await spawnServer({
        runId: `codex-server-${randomUUID()}`,
        binaryPath,
        cwd: input.workDir,
        codexHome,
        processHost: input.processHost,
      });

      const serverRef: { current: PooledCodexServer | undefined } = { current: undefined };
      const transport = createJsonRpcTransport({
        stdin: proc.stdin,
        stdout: proc.stdout,
        onNotification: (notification) => {
          if (serverRef.current !== undefined) {
            handleNotification(serverRef.current, notification);
          }
        },
        onServerRequest: (request) => {
          if (serverRef.current === undefined) {
            return { decision: "decline" };
          }
          return handleServerRequest(serverRef.current, request);
        },
        onClose: (reason) => {
          void retireServer(key, serverRef.current, reason);
        },
      });

      const server: PooledCodexServer = {
        key,
        binaryPath,
        codexHome,
        transport,
        terminate: proc.terminate,
        activeTurnsByTurnId: new Map(),
        pendingTurnByThread: new Map(),
        retiredTurnIds: new Set(),
        poolPromise: createdRef.promise,
        retired: false,
      };
      serverRef.current = server;

      try {
        await transport.request(
          "initialize",
          {
            clientInfo: { name: "zeke-desktop", version: studioClientVersion },
            capabilities: null,
          },
          rpcTimeoutMillis,
        );
        transport.notify("initialized", {});
      } catch (error) {
        await retireServer(key, server, "initialize_failed");
        throw error;
      }

      return server;
    })();

    createdRef.promise = created;
    pool.set(key, created);
    void created.catch(() => {
      if (pool.get(key) === created) {
        pool.delete(key);
      }
    });
    return created;
  };

  return {
    kind: "local_cli",
    provider: "codex",

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "codex", configDir },
        async () => {
          prober.invalidate();
          const targetCanonical = canonicalizeConfigDir(configDir);
          const entries = Array.from(pool.entries());
          await Promise.all(
            entries.map(async ([key, promise]) => {
              const server = await promise.catch(() => undefined);
              if (server === undefined) {
                if (pool.get(key) === promise) {
                  pool.delete(key);
                }
                return;
              }
              if (canonicalizeConfigDir(server.codexHome) === targetCanonical) {
                await retireServer(key, server, "sessions_retired");
              }
            }),
          );
        },
        credentialGeneration,
      );
    },

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const capability = await prober.probeForRun();
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      if (capability.status !== "ready" || capability.binaryPath === null) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage: capability.detail ?? "Codex CLI is not ready.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const codexHome = capability.configDir;
      let activeServer: PooledCodexServer | undefined;
      let activeController: ActiveTurnController | undefined;
      let cancelRequested = false;

      const cancel = async () => {
        cancelRequested = true;
        if (
          activeServer !== undefined &&
          activeController !== undefined &&
          activeController.turnId !== undefined &&
          !activeServer.transport.isClosed()
        ) {
          try {
            await activeServer.transport.request(
              "turn/interrupt",
              { threadId: activeController.threadId, turnId: activeController.turnId },
              3_000,
            );
          } catch {
            // Best-effort interrupt before settling locally.
          }
        }
        activeController?.settle({ status: "cancelled" });
      };

      const onOuterAbort = () => {
        void cancel();
      };
      if (input.abortSignal.aborted) {
        onOuterAbort();
      } else {
        input.abortSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const done = (async () => {
        try {
          const policy = mapCodexPermissionPolicy(
            input.target.options.permissionMode,
            input.workDir,
          );

          // Hold credential read lock only during server startup & thread binding, never across
          // multi-minute turn execution or approval waits.
          const prepared = await credentialLock.withReadLock(
            { provider: "codex", configDir: codexHome },
            async (gen) => {
              if (cancelRequested || input.abortSignal.aborted) {
                return null;
              }
              input.emitter.emitStarted();
              const server = await getOrCreateServer(input, binaryPath, codexHome);
              activeServer = server;

              if (cancelRequested || input.abortSignal.aborted) {
                return null;
              }

              let threadId: string | undefined;
              let fellBackToFreshSession = false;
              if (input.nativeSessionRef !== null) {
                try {
                  const resumed = await server.transport.request(
                    "thread/resume",
                    {
                      threadId: input.nativeSessionRef,
                      model: input.target.model,
                      cwd: input.workDir,
                      approvalPolicy: policy.approvalPolicy,
                      sandbox: policy.sandbox,
                    },
                    rpcTimeoutMillis,
                  );
                  if (
                    isRecord(resumed) &&
                    isRecord(resumed.thread) &&
                    typeof resumed.thread.id === "string"
                  ) {
                    threadId = resumed.thread.id;
                  } else if (isRecord(resumed) && typeof resumed.threadId === "string") {
                    threadId = resumed.threadId;
                  } else {
                    threadId = input.nativeSessionRef;
                  }
                } catch (resumeError) {
                  if (isJsonRpcTransportFailure(server.transport, resumeError)) {
                    throw resumeError;
                  }
                  threadId = undefined;
                  fellBackToFreshSession = true;
                }
              }

              if (cancelRequested || input.abortSignal.aborted) {
                return null;
              }

              if (threadId === undefined) {
                const started = await server.transport.request(
                  "thread/start",
                  {
                    model: input.target.model,
                    cwd: input.workDir,
                    approvalPolicy: policy.approvalPolicy,
                    sandbox: policy.sandbox,
                  },
                  rpcTimeoutMillis,
                );
                if (
                  isRecord(started) &&
                  isRecord(started.thread) &&
                  typeof started.thread.id === "string"
                ) {
                  threadId = started.thread.id;
                } else if (isRecord(started) && typeof started.threadId === "string") {
                  threadId = started.threadId;
                }
              }

              if (threadId === undefined) {
                throw new Error("codex_thread_id_missing");
              }

              // Mint a fresh `providerSessionId` when falling back to a brand-new native thread
              // so a failed/cancelled fallback turn never overwrites the old session row and
              // fools future turns into assuming the empty thread already has Turn 1's context.
              const providerSessionId =
                fellBackToFreshSession || input.providerSessionId === null
                  ? randomUUID()
                  : input.providerSessionId;
              input.emitter.emitProviderSessionBound({
                providerSessionId,
                nativeSessionRef: threadId,
                configDir: codexHome,
                credentialGeneration: gen,
              });

              return { server, threadId, fellBackToFreshSession };
            },
          );

          if (prepared === null || cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }

          const { server, threadId, fellBackToFreshSession } = prepared;
          const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
          const turnFinished = new Promise<{
            readonly status: "completed" | "cancelled" | "failed";
            readonly errorCode?: string;
            readonly errorMessage?: string;
          }>((resolve) => {
            const controller: ActiveTurnController = {
              input,
              threadId,
              turnId: undefined,
              settled: false,
              settle: (result) => {
                if (controller.settled) {
                  return;
                }
                controller.settled = true;
                if (server.pendingTurnByThread.get(threadId) === controller) {
                  server.pendingTurnByThread.delete(threadId);
                }
                if (controller.turnId !== undefined) {
                  server.activeTurnsByTurnId.delete(controller.turnId);
                  recordRetiredTurnId(server, controller.turnId);
                }
                resolve(result);
              },
            };
            activeController = controller;
            // Register BEFORE `turn/start` RPC so early notifications correlate cleanly.
            server.pendingTurnByThread.set(threadId, controller);
          });

          try {
            const rawEffort = input.target.options.reasoningEffort;
            // Codex app-server advertises `xhigh` (not `max`) for maximum reasoning effort.
            const effort = rawEffort === "max" ? "xhigh" : rawEffort;
            const startResp = await server.transport.request(
              "turn/start",
              {
                threadId,
                input: [{ type: "text", text: effectivePrompt, text_elements: [] }],
                cwd: input.workDir,
                model: input.target.model,
                approvalPolicy: policy.approvalPolicy,
                sandboxPolicy: policy.sandboxPolicy,
                ...(effort !== undefined ? { effort } : {}),
              },
              rpcTimeoutMillis,
            );
            const turnId =
              isRecord(startResp) &&
              isRecord(startResp.turn) &&
              typeof startResp.turn.id === "string"
                ? startResp.turn.id
                : isRecord(startResp) && typeof startResp.turnId === "string"
                  ? startResp.turnId
                  : undefined;

            if (cancelRequested || input.abortSignal.aborted) {
              // Run cancelled while `turn/start` was in flight: record retired turnId,
              // interrupt server turn, and do NOT insert the settled controller into `activeTurnsByTurnId`.
              if (turnId !== undefined) {
                recordRetiredTurnId(server, turnId);
                if (!server.transport.isClosed()) {
                  void server.transport
                    .request("turn/interrupt", { threadId, turnId }, 3_000)
                    .catch(() => undefined);
                }
              }
              activeController?.settle({ status: "cancelled" });
            } else if (activeController !== undefined && turnId !== undefined) {
              if (activeController.settled) {
                recordRetiredTurnId(server, turnId);
              } else {
                // End start-handshake thread-only matching once the authoritative `turnId` is bound.
                if (server.pendingTurnByThread.get(threadId) === activeController) {
                  server.pendingTurnByThread.delete(threadId);
                }
                if (activeController.turnId !== undefined && activeController.turnId !== turnId) {
                  server.activeTurnsByTurnId.delete(activeController.turnId);
                }
                activeController.turnId = turnId;
                server.activeTurnsByTurnId.set(turnId, activeController);
              }
            }
          } catch (error) {
            activeController?.settle({
              status: cancelRequested || input.abortSignal.aborted ? "cancelled" : "failed",
            });
            throw error;
          }

          const finalResult = await turnFinished;
          if (finalResult.status === "failed") {
            prober.invalidate();
          }
          input.emitter.emitTerminal(finalResult);
        } catch (error) {
          if (
            activeServer !== undefined &&
            isJsonRpcTransportFailure(activeServer.transport, error)
          ) {
            await retireServer(activeServer.key, activeServer, "rpc_timeout_or_closed");
          }
          if (cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
          } else {
            prober.invalidate();
            input.emitter.emitTerminal({
              status: "failed",
              errorCode: "codex_adapter_error",
              errorMessage: error instanceof Error ? error.message : "Codex execution failed.",
            });
          }
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
        }
      })();

      return { cancel, done };
    },
  };
};
