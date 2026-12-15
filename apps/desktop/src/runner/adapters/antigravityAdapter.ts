import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioApprovalKind,
  StudioPermissionMode,
  StudioPlan,
  StudioPlanStep,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "../HarnessAdapter.ts";
import {
  clampStudioId,
  clampStudioTitle,
  isRecord,
  normalizePlanStepStatus,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
  studioClientVersion,
} from "./adapterUtils.ts";
import { type CliDiscoveryDeps, createCapabilityProber } from "./cliDiscovery.ts";
import { type CredentialLockService, makeCredentialLock } from "./credentialLock.ts";
import {
  createJsonRpcTransport,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import { classifyAcpConfigOption } from "./modelDiscovery.ts";
import { evaluateStudioFileWritePolicy, validateGoogleAuthUrl } from "./pathContainment.ts";

/**
 * Antigravity harness adapter speaking standard ACP over stdio to the user's
 * unmodified official `agy acp` binary (`>= 1.5.1`).
 *
 * Security & ToS invariants:
 * - Runs unmodified official `agy acp` (zero spoofed User-Agents or custom endpoints).
 * - Enforces minimum CLI version `>= 1.5.1` and applies a 90s cold-start unpack
 *   grace timeout on `initialize`.
 * - Strictly validates any surfaced Google login URL to `https://accounts.google.com`.
 * - Inspects ALL paths in ACP `session/request_permission` (`toolCall.locations`
 *   and `toolCall.rawInput`) with fail-closed `evaluateStudioFileWritePolicy`.
 */

export const antigravityColdStartGraceMillis = 90_000;

export interface AntigravityAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly initTimeoutMillis?: number;
  readonly rpcTimeoutMillis?: number;
  readonly spawnAcp?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly antigravityHome: string | null;
    readonly processHost: AdapterRunInput["processHost"];
  }) => Promise<SpawnedStdioTransport>;
}

const mapAcpModeId = (mode: StudioPermissionMode): string => {
  switch (mode) {
    case "supervised":
      return "default";
    case "allow_edits":
      return "auto_edit";
    case "full_access":
      return "yolo";
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
};

/** Extracts every target path referenced by an ACP tool call so multi-file operations cannot hide an escape. */
const extractAcpTargetPaths = (params: Record<string, unknown>): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  const toolCall = isRecord(params.toolCall) ? params.toolCall : params;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isRecord(loc) && typeof loc.path === "string" && loc.path.trim().length > 0) {
        paths.push(loc.path.trim());
      }
    }
  }
  if (isRecord(toolCall.rawInput)) {
    for (const key of ["path", "file_path", "targetPath", "filename"]) {
      const val = toolCall.rawInput[key];
      if (typeof val === "string" && val.trim().length > 0) {
        paths.push(val.trim());
      }
    }
    if (Array.isArray(toolCall.rawInput.paths)) {
      for (const entry of toolCall.rawInput.paths) {
        if (typeof entry === "string" && entry.trim().length > 0) {
          paths.push(entry.trim());
        }
      }
    }
  }
  return Array.from(new Set(paths));
};

const extractAcpPlan = (update: Record<string, unknown>): StudioPlan | null => {
  const rawEntries = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.steps)
      ? update.steps
      : null;
  if (rawEntries === null) {
    return null;
  }
  const steps: Array<StudioPlanStep> = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry: unknown = rawEntries[i];
    if (!isRecord(entry)) {
      continue;
    }
    const rawLabel =
      typeof entry.content === "string"
        ? entry.content
        : typeof entry.title === "string"
          ? entry.title
          : typeof entry.label === "string"
            ? entry.label
            : "";
    if (rawLabel.trim().length === 0) {
      continue;
    }
    steps.push({
      id: clampStudioId(entry.id, `acp-step-${i + 1}`),
      label: clampStudioTitle(rawLabel, `Step ${i + 1}`),
      status: normalizePlanStepStatus(entry.status),
    });
  }
  return steps.length > 0 ? { updatedAt: new Date().toISOString(), steps } : null;
};

const extractAcpConfigIds = (
  payload: unknown,
): { readonly modelConfigId: string | null; readonly thoughtLevelConfigId: string | null } => {
  if (!isRecord(payload) || !Array.isArray(payload.configOptions)) {
    return { modelConfigId: null, thoughtLevelConfigId: null };
  }
  let modelConfigId: string | null = null;
  let thoughtLevelConfigId: string | null = null;
  for (const opt of payload.configOptions) {
    const classified = classifyAcpConfigOption(opt);
    if (classified === null) {
      continue;
    }
    if (classified.kind === "model" && modelConfigId === null) {
      modelConfigId = classified.id;
    } else if (classified.kind === "thought_level" && thoughtLevelConfigId === null) {
      thoughtLevelConfigId = classified.id;
    }
  }
  return { modelConfigId, thoughtLevelConfigId };
};

const pickAcpOptionId = (
  options: ReadonlyArray<unknown>,
  decision: "approved" | "denied",
): string | null => {
  const allowKinds = new Set(["allow_once", "allow_always", "allow"]);
  const denyKinds = new Set(["reject_once", "reject_always", "reject", "deny"]);
  const targets = decision === "approved" ? allowKinds : denyKinds;
  for (const opt of options) {
    if (!isRecord(opt)) {
      continue;
    }
    const kind = typeof opt.kind === "string" ? opt.kind : "";
    const optionId = typeof opt.optionId === "string" ? opt.optionId : "";
    if (optionId.length > 0 && targets.has(kind)) {
      return optionId;
    }
  }
  return null;
};

const defaultSpawnAcp = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly antigravityHome: string | null;
  readonly processHost: AdapterRunInput["processHost"];
}): Promise<SpawnedStdioTransport> =>
  spawnTrackedStdioChild({
    provider: "antigravity",
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: ["acp"],
    cwd: options.cwd,
    configDir: options.antigravityHome,
    processHost: options.processHost,
    killGraceMillis: 1_500,
  });

const handleAcpPermissionRequest = async (
  input: AdapterRunInput,
  request: JsonRpcServerRequest,
): Promise<unknown> => {
  const params = isRecord(request.params) ? request.params : {};
  const acpOptions = Array.isArray(params.options) ? params.options : [];
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const title = clampStudioTitle(toolCall.title, "Approve action");
  const targetPaths = extractAcpTargetPaths(params);
  const primaryPath = targetPaths[0] ?? null;
  const isFileWrite = toolKind === "edit" || toolKind === "write" || toolKind === "delete";

  const rejectResult = () => {
    const denyId = pickAcpOptionId(acpOptions, "denied");
    return denyId !== null
      ? { outcome: { outcome: "selected", optionId: denyId } }
      : { outcome: { outcome: "cancelled" } };
  };
  const allowResult = () => {
    const allowId = pickAcpOptionId(acpOptions, "approved");
    return allowId !== null
      ? { outcome: { outcome: "selected", optionId: allowId } }
      : { outcome: { outcome: "cancelled" } };
  };

  if (input.abortSignal.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  const mode = input.target.options.permissionMode;
  if (isFileWrite && targetPaths.length > 0) {
    let allAllowed = true;
    for (const candidate of targetPaths) {
      const policy = evaluateStudioFileWritePolicy({
        workDir: input.workDir,
        inputsDir: input.inputsDir,
        targetPath: candidate,
        mode,
        allowCreateInSupervised: toolKind === "write",
      });
      if (policy.decision === "deny") {
        return rejectResult();
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
      }
    }
    if (allAllowed) {
      return allowResult();
    }
  }

  const approvalKind: StudioApprovalKind =
    toolKind === "execute"
      ? "command"
      : isFileWrite
        ? "file_write"
        : toolKind === "fetch"
          ? "network"
          : "other";

  const approvalId = randomUUID();
  try {
    const outcome = await input.emitter.requestApproval({
      approvalId,
      kind: approvalKind,
      title,
      plainSummary:
        primaryPath !== null
          ? `Antigravity wants permission to ${title.toLowerCase()} (${primaryPath}).`
          : `Antigravity wants permission: ${title}.`,
      technicalDetails: params,
      targetPath: primaryPath,
    });
    input.emitter.emitApprovalSettled(approvalId);
    return outcome.decision === "approved" ? allowResult() : rejectResult();
  } catch {
    input.emitter.emitApprovalSettled(approvalId);
    return { outcome: { outcome: "cancelled" } };
  }
};

const handleAcpNotification = (input: AdapterRunInput, notification: JsonRpcNotification) => {
  if (notification.method !== "session/update" || !isRecord(notification.params)) {
    return;
  }
  const update = isRecord(notification.params.update)
    ? notification.params.update
    : notification.params;
  const sessionUpdate = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

  if (sessionUpdate === "agent_message_chunk") {
    const content = isRecord(update.content) ? update.content : {};
    if (content.type === "text" && typeof content.text === "string" && content.text.length > 0) {
      input.emitter.emitTextDelta(content.text);
    }
    return;
  }

  if (sessionUpdate === "plan" || sessionUpdate === "plan_update") {
    const plan = extractAcpPlan(update);
    if (plan !== null) {
      input.emitter.emitPlan(plan);
    }
    return;
  }

  if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
    const rawStatus = typeof update.status === "string" ? update.status : "in_progress";
    const status: StudioActivityItem["status"] =
      rawStatus === "completed" ? "completed" : rawStatus === "failed" ? "failed" : "running";
    const rawKind =
      typeof update.kind === "string" && update.kind.trim().length > 0
        ? update.kind.trim()
        : "tool";
    const kind: StudioActivityItem["kind"] =
      rawKind === "execute"
        ? "command"
        : rawKind === "read" || rawKind === "edit" || rawKind === "write" || rawKind === "delete"
          ? "file"
          : rawKind === "search"
            ? "search"
            : rawKind === "fetch"
              ? "web"
              : "tool";
    const now = new Date().toISOString();
    input.emitter.emitActivity({
      id: clampStudioId(update.toolCallId),
      kind,
      title: clampStudioTitle(update.title, rawKind),
      status,
      startedAt: now,
      ...(status !== "running" ? { finishedAt: now } : {}),
    });
  }
};

export const makeAntigravityAdapter = (options: AntigravityAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const initTimeoutMillis = options.initTimeoutMillis ?? antigravityColdStartGraceMillis;
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  const spawnAcp = options.spawnAcp ?? defaultSpawnAcp;
  const prober = createCapabilityProber({
    provider: "antigravity",
    configDir: options.configDir ?? null,
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  return {
    kind: "local_cli",
    provider: "antigravity",

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "antigravity", configDir },
        async () => {
          prober.invalidate();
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
          errorMessage: capability.detail ?? "Antigravity CLI is not ready.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const antigravityHome = capability.configDir;
      let transport: JsonRpcTransport | undefined;
      let acpSessionId: string | undefined;
      let terminateProc: (() => Promise<void>) | undefined;
      let cancelRequested = false;

      const cancel = async () => {
        if (cancelRequested) {
          return;
        }
        cancelRequested = true;
        if (transport !== undefined && acpSessionId !== undefined && !transport.isClosed()) {
          transport.notify("session/cancel", { sessionId: acpSessionId });
        }
        await terminateProc?.().catch(() => undefined);
        transport?.close("cancelled");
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
          // Hold credential read lock only during spawn + initialize + session bind, never across
          // multi-minute `session/prompt` streaming or approval waits.
          const session = await credentialLock.withReadLock(
            { provider: "antigravity", configDir: antigravityHome },
            async (
              gen,
            ): Promise<
              | { readonly kind: "cancelled" }
              | { readonly kind: "auth_required"; readonly authUrl: string | null }
              | {
                  readonly kind: "ready";
                  readonly transport: JsonRpcTransport;
                  readonly sessionId: string;
                  readonly modelConfigId: string | null;
                  readonly thoughtLevelConfigId: string | null;
                }
            > => {
              if (cancelRequested || input.abortSignal.aborted) {
                return { kind: "cancelled" };
              }
              input.emitter.emitStarted();
              const proc = await spawnAcp({
                runId: input.runId,
                binaryPath,
                cwd: input.workDir,
                antigravityHome,
                processHost: input.processHost,
              });
              terminateProc = proc.terminate;

              if (cancelRequested || input.abortSignal.aborted) {
                return { kind: "cancelled" };
              }

              const rpc = createJsonRpcTransport({
                stdin: proc.stdin,
                stdout: proc.stdout,
                onNotification: (notification) => handleAcpNotification(input, notification),
                onServerRequest: (request) => {
                  if (request.method === "session/request_permission") {
                    return handleAcpPermissionRequest(input, request);
                  }
                  return { outcome: { outcome: "cancelled" } };
                },
              });
              transport = rpc;

              // 90s cold-start unpack grace for official `agy acp` startup.
              const initResp = await rpc.request(
                "initialize",
                {
                  protocolVersion: 1,
                  clientInfo: { name: "zeke-desktop", version: studioClientVersion },
                  clientCapabilities: {},
                },
                initTimeoutMillis,
              );

              if (cancelRequested || input.abortSignal.aborted) {
                return { kind: "cancelled" };
              }

              if (isRecord(initResp) && initResp.authRequired === true) {
                const rawUrl =
                  typeof initResp.authUrl === "string"
                    ? validateGoogleAuthUrl(initResp.authUrl)
                    : null;
                return { kind: "auth_required", authUrl: rawUrl };
              }

              let sessionMeta: unknown = undefined;
              if (input.nativeSessionRef !== null) {
                try {
                  sessionMeta = await rpc.request(
                    "session/load",
                    { sessionId: input.nativeSessionRef, cwd: input.workDir, mcpServers: [] },
                    rpcTimeoutMillis,
                  );
                  acpSessionId = input.nativeSessionRef;
                } catch {
                  try {
                    sessionMeta = await rpc.request(
                      "session/resume",
                      { sessionId: input.nativeSessionRef, cwd: input.workDir, mcpServers: [] },
                      rpcTimeoutMillis,
                    );
                    acpSessionId = input.nativeSessionRef;
                  } catch {
                    acpSessionId = undefined;
                  }
                }
              }

              if (cancelRequested || input.abortSignal.aborted) {
                return { kind: "cancelled" };
              }

              if (acpSessionId === undefined) {
                const created = await rpc.request(
                  "session/new",
                  { cwd: input.workDir, mcpServers: [] },
                  rpcTimeoutMillis,
                );
                sessionMeta = created;
                if (isRecord(created) && typeof created.sessionId === "string") {
                  acpSessionId = created.sessionId;
                }
              }

              if (acpSessionId === undefined) {
                throw new Error("antigravity_session_id_missing");
              }

              const { modelConfigId, thoughtLevelConfigId } = extractAcpConfigIds(sessionMeta);

              const providerSessionId = input.providerSessionId ?? randomUUID();
              input.emitter.emitProviderSessionBound({
                providerSessionId,
                nativeSessionRef: acpSessionId,
                configDir: antigravityHome,
                credentialGeneration: gen,
              });

              return {
                kind: "ready",
                transport: rpc,
                sessionId: acpSessionId,
                modelConfigId,
                thoughtLevelConfigId,
              };
            },
          );

          if (session.kind === "cancelled" || cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }

          if (session.kind === "auth_required") {
            prober.invalidate();
            input.emitter.emitTerminal({
              status: "failed",
              errorCode: "provider_signed_out",
              errorMessage:
                session.authUrl !== null
                  ? `Sign in to Antigravity (${session.authUrl}) or run \`agy login\`.`
                  : "Sign in to Antigravity with `agy login`.",
            });
            return;
          }

          // Best-effort ACP mode mapping (supervised -> default, allow_edits -> auto_edit, full_access -> yolo).
          try {
            await session.transport.request(
              "session/set_mode",
              {
                sessionId: session.sessionId,
                modeId: mapAcpModeId(input.target.options.permissionMode),
              },
              rpcTimeoutMillis,
            );
          } catch {
            // Some ACP builds ignore set_mode; permission callbacks still enforce containment.
          }

          // Best-effort ACP config option selection when advertised by `session/new` or `session/load`.
          let thoughtLevelConfigId = session.thoughtLevelConfigId;
          if (
            session.modelConfigId !== null &&
            input.target.model.length > 0 &&
            !cancelRequested &&
            !input.abortSignal.aborted
          ) {
            try {
              const updated = await session.transport.request(
                "session/set_config_option",
                {
                  sessionId: session.sessionId,
                  configId: session.modelConfigId,
                  value: input.target.model,
                },
                rpcTimeoutMillis,
              );
              if (isRecord(updated) && Array.isArray(updated.configOptions)) {
                thoughtLevelConfigId = extractAcpConfigIds(updated).thoughtLevelConfigId;
              }
            } catch {
              // Older ACP builds rely on `model` in `session/prompt`.
            }
          }
          const effort = input.target.options.reasoningEffort;
          if (
            thoughtLevelConfigId !== null &&
            effort !== undefined &&
            !cancelRequested &&
            !input.abortSignal.aborted
          ) {
            try {
              await session.transport.request(
                "session/set_config_option",
                {
                  sessionId: session.sessionId,
                  configId: thoughtLevelConfigId,
                  value: effort,
                },
                rpcTimeoutMillis,
              );
            } catch {
              // Orchestrator models or older ACP builds ignore thought_level.
            }
          }

          if (cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }

          const promptResp = await session.transport.request(
            "session/prompt",
            {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: input.prompt }],
              ...(input.target.model.length > 0 ? { model: input.target.model } : {}),
            },
            30 * 60 * 1_000,
          );

          const stopReason =
            isRecord(promptResp) && typeof promptResp.stopReason === "string"
              ? promptResp.stopReason
              : "end_turn";
          if (stopReason === "cancelled" || cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
          } else {
            input.emitter.emitTerminal({ status: "completed" });
          }
        } catch (error) {
          if (cancelRequested || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
          } else {
            prober.invalidate();
            input.emitter.emitTerminal({
              status: "failed",
              errorCode: "antigravity_acp_error",
              errorMessage:
                error instanceof Error ? error.message : "Antigravity execution failed.",
            });
          }
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          transport?.close("run_finished");
          await terminateProc?.().catch(() => undefined);
        }
      })();

      return { cancel, done };
    },
  };
};
