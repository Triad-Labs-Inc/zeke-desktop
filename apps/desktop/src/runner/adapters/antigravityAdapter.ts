import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioApprovalKind,
  StudioPlan,
  StudioPlanStep,
  StudioReasoningEffort,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "../HarnessAdapter.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  isRecord,
  normalizePlanStepStatus,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
  studioClientVersion,
} from "./adapterUtils.ts";
import { type CliDiscoveryDeps, createCapabilityProber } from "./cliDiscovery.ts";
import { type CredentialLockService, makeCredentialLock } from "./credentialLock.ts";
import {
  createJsonRpcTransport,
  isJsonRpcTransportFailure,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import {
  classifyAcpConfigOption,
  flattenAcpSelectOptions,
  maxEffortWireAliases,
  parseAcpModelDiscovery,
} from "./modelDiscovery.ts";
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

const supervisedAcpModeCandidates: ReadonlyArray<string> = ["default", "ask", "supervised"];

const extractAdvertisedAcpModeIds = (sessionMeta: unknown): ReadonlyArray<string> => {
  if (!isRecord(sessionMeta)) {
    return [];
  }
  const rawModes =
    isRecord(sessionMeta.modes) && Array.isArray(sessionMeta.modes.availableModes)
      ? sessionMeta.modes.availableModes
      : Array.isArray(sessionMeta.availableModes)
        ? sessionMeta.availableModes
        : null;
  if (rawModes === null) {
    return [];
  }
  const ids: Array<string> = [];
  for (const entry of rawModes) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      ids.push(entry.trim());
    } else if (isRecord(entry)) {
      const rawId =
        typeof entry.id === "string"
          ? entry.id
          : typeof entry.modeId === "string"
            ? entry.modeId
            : "";
      if (rawId.trim().length > 0) {
        ids.push(rawId.trim());
      }
    }
  }
  return ids;
};

/**
 * Selects the ACP session's supervised/ask mode (`default` on `agy 1.5.30`)
 * regardless of Zeke's Studio permission tier so `agy` ALWAYS routes file
 * writes and tool executions through `session/request_permission`. Zeke's own
 * `handleAcpPermissionRequest` enforces `supervised` / `allow_edits` /
 * `full_access` and keeps protected folders (`inputs/`, `.zeke-versions/`)
 * locked across all tiers (matching `claudeCodeAdapter.ts`).
 */
export const resolveAcpSupervisedModeId = (sessionMeta: unknown): string => {
  const advertised = extractAdvertisedAcpModeIds(sessionMeta);
  if (advertised.length > 0) {
    const byLower = new Map(advertised.map((id) => [id.toLowerCase(), id] as const));
    for (const candidate of supervisedAcpModeCandidates) {
      const matched = byLower.get(candidate.toLowerCase());
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  return "default";
};

/**
 * Translates Studio's canonical `reasoningEffort` (`low | medium | high | max`)
 * to the exact option value advertised by the ACP `thought_level` config option
 * (mapping `max` -> `xhigh` when `agy` advertises `xhigh`).
 */
export const resolveAcpEffortValue = (
  effort: StudioReasoningEffort,
  advertisedValues: ReadonlyArray<string>,
): string => {
  if (advertisedValues.length === 0) {
    return effort;
  }
  const byLower = new Map(advertisedValues.map((value) => [value.toLowerCase(), value] as const));
  const exact = byLower.get(effort);
  if (exact !== undefined) {
    return exact;
  }
  if (effort === "max") {
    for (const alias of maxEffortWireAliases) {
      const matched = byLower.get(alias);
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  return effort;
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
    for (const key of [
      "path",
      "file_path",
      "filePath",
      "targetPath",
      "filename",
      "source",
      "destination",
      "from",
      "to",
      "old_path",
      "new_path",
      "oldPath",
      "newPath",
    ]) {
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

const extractAcpConfigInfo = (
  payload: unknown,
): {
  readonly modelConfigId: string | null;
  readonly thoughtLevelConfigId: string | null;
  readonly thoughtLevelValues: ReadonlyArray<string>;
} => {
  if (!isRecord(payload) || !Array.isArray(payload.configOptions)) {
    return { modelConfigId: null, thoughtLevelConfigId: null, thoughtLevelValues: [] };
  }
  let modelConfigId: string | null = null;
  let thoughtLevelConfigId: string | null = null;
  let thoughtLevelValues: ReadonlyArray<string> = [];
  for (const opt of payload.configOptions) {
    const classified = classifyAcpConfigOption(opt);
    if (classified === null) {
      continue;
    }
    if (classified.kind === "model" && modelConfigId === null) {
      modelConfigId = classified.id;
    } else if (classified.kind === "thought_level" && thoughtLevelConfigId === null) {
      thoughtLevelConfigId = classified.id;
      if (isRecord(opt)) {
        thoughtLevelValues = flattenAcpSelectOptions(opt.options)
          .map((entry) =>
            typeof entry.value === "string"
              ? entry.value.trim()
              : typeof entry.id === "string"
                ? entry.id.trim()
                : "",
          )
          .filter((value) => value.length > 0);
      }
    }
  }
  return { modelConfigId, thoughtLevelConfigId, thoughtLevelValues };
};

const pickAcpOptionId = (
  options: ReadonlyArray<unknown>,
  decision: "approved" | "denied",
  allowAlways = false,
): string | null => {
  // Always prefer single-use `allow_once` over `allow_always` so Zeke's per-call
  // containment callback continues firing on subsequent file writes.
  const priority =
    decision === "approved"
      ? allowAlways
        ? ["allow_once", "allow", "allow_always"]
        : ["allow_once", "allow"]
      : ["reject_once", "reject", "deny", "reject_always"];
  const byKind = new Map<string, string>();
  for (const opt of options) {
    if (!isRecord(opt)) {
      continue;
    }
    const kind = typeof opt.kind === "string" ? opt.kind.trim().toLowerCase() : "";
    const optionId = typeof opt.optionId === "string" ? opt.optionId : "";
    if (optionId.length > 0 && kind.length > 0 && !byKind.has(kind)) {
      byKind.set(kind, optionId);
    }
  }
  for (const kind of priority) {
    const matched = byKind.get(kind);
    if (matched !== undefined) {
      return matched;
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
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "other";
  const title = clampStudioTitle(toolCall.title, "Approve action");
  const targetPaths = extractAcpTargetPaths(params);
  const primaryPath = targetPaths[0] ?? null;
  const isFileWrite =
    toolKind === "edit" || toolKind === "write" || toolKind === "delete" || toolKind === "move";

  const rejectResult = () => {
    const denyId = pickAcpOptionId(acpOptions, "denied");
    return denyId !== null
      ? { outcome: { outcome: "selected", optionId: denyId } }
      : { outcome: { outcome: "cancelled" } };
  };
  const allowResult = (allowAlwaysFallback = false) => {
    const allowId = pickAcpOptionId(acpOptions, "approved", allowAlwaysFallback);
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

  // In `full_access`, auto-approve non-file-write tools (commands, fetch, etc.)
  // inside Zeke's own callback while keeping file writes without parseable target
  // paths fail-closed so protected folders (`inputs/`, `.zeke-versions/`) stay locked.
  if (mode === "full_access" && !isFileWrite) {
    return allowResult();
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
    return outcome.decision === "approved" ? allowResult(!isFileWrite) : rejectResult();
  } catch {
    input.emitter.emitApprovalSettled(approvalId);
    return { outcome: { outcome: "cancelled" } };
  }
};

const resolveLoadedSessionId = (meta: unknown, fallback: string): string =>
  isRecord(meta) && typeof meta.sessionId === "string" && meta.sessionId.trim().length > 0
    ? meta.sessionId.trim()
    : fallback;

export interface TrackedAcpToolCall {
  readonly kind: StudioActivityItem["kind"];
  readonly title: string;
  readonly detail: string | null;
  readonly startedAt: string;
}

export const handleAcpNotification = (
  input: Pick<AdapterRunInput, "emitter">,
  notification: JsonRpcNotification,
  trackedTools: Map<string, TrackedAcpToolCall>,
) => {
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
    const id = clampStudioId(update.toolCallId);
    const existing = trackedTools.get(id);
    const rawStatus = typeof update.status === "string" ? update.status : "in_progress";
    const status: StudioActivityItem["status"] =
      rawStatus === "completed" ? "completed" : rawStatus === "failed" ? "failed" : "running";
    const explicitKind = typeof update.kind === "string" ? update.kind.trim() : "";
    const hasExplicitKind = explicitKind.length > 0;
    const rawKind = hasExplicitKind ? explicitKind : "tool";
    const kind: StudioActivityItem["kind"] = hasExplicitKind
      ? rawKind === "execute"
        ? "command"
        : rawKind === "read" || rawKind === "edit" || rawKind === "write" || rawKind === "delete"
          ? "file"
          : rawKind === "search"
            ? "search"
            : rawKind === "fetch"
              ? "web"
              : "tool"
      : (existing?.kind ?? "tool");

    let detail: string | null = null;
    if (isRecord(update.rawInput)) {
      for (const key of ["command", "file_path", "path", "query", "url", "pattern"]) {
        const value = update.rawInput[key];
        if (typeof value === "string" && value.trim().length > 0) {
          detail = clampActivityDetail(value);
          break;
        }
      }
    }
    if (detail === null && Array.isArray(update.locations)) {
      const locPaths = update.locations
        .map((loc) => (isRecord(loc) && typeof loc.path === "string" ? loc.path.trim() : ""))
        .filter((p) => p.length > 0);
      if (locPaths.length > 0) {
        detail = clampActivityDetail(locPaths.join(", "));
      }
    }
    const mergedDetail = detail ?? existing?.detail ?? null;
    const hasExplicitTitle = typeof update.title === "string" && update.title.trim().length > 0;
    const title = hasExplicitTitle
      ? clampStudioTitle(update.title, rawKind)
      : (existing?.title ?? clampStudioTitle(undefined, rawKind));
    const now = new Date().toISOString();
    const startedAt = existing?.startedAt ?? now;
    trackedTools.set(id, { kind, title, detail: mergedDetail, startedAt });
    input.emitter.emitActivity({
      id,
      kind,
      title,
      ...(mergedDetail !== null ? { detail: mergedDetail } : {}),
      status,
      startedAt,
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
      const envConfigDir =
        configDir === null
          ? (options.configDir ??
            (options.discoveryDeps?.baseEnv ?? process.env).ANTIGRAVITY_HOME ??
            null)
          : null;
      const targets =
        envConfigDir !== null && envConfigDir !== configDir
          ? [configDir, envConfigDir]
          : [configDir];
      for (const targetConfigDir of targets) {
        await credentialLock.withWriteLock(
          { provider: "antigravity", configDir: targetConfigDir },
          async () => {
            prober.invalidate();
          },
          credentialGeneration,
        );
      }
    },

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const probeEpoch = prober.currentEpoch();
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
        let acceptingTurnUpdates = false;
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
                  readonly fellBackToFreshSession: boolean;
                  readonly resolvedModeId: string;
                  readonly modelConfigId: string | null;
                  readonly thoughtLevelConfigId: string | null;
                  readonly thoughtLevelValues: ReadonlyArray<string>;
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

              const trackedTools = new Map<string, TrackedAcpToolCall>();
              const rpc = createJsonRpcTransport({
                stdin: proc.stdin,
                stdout: proc.stdout,
                onNotification: (notification) => {
                  if (!acceptingTurnUpdates || cancelRequested || input.abortSignal.aborted) {
                    return;
                  }
                  if (
                    acpSessionId !== undefined &&
                    isRecord(notification.params) &&
                    typeof notification.params.sessionId === "string" &&
                    notification.params.sessionId !== acpSessionId
                  ) {
                    return;
                  }
                  handleAcpNotification(input, notification, trackedTools);
                },
                onServerRequest: (request) => {
                  if (!acceptingTurnUpdates || cancelRequested || input.abortSignal.aborted) {
                    return { outcome: { outcome: "cancelled" } };
                  }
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
              let fellBackToFreshSession = false;
              if (input.nativeSessionRef !== null) {
                // Prefer `session/resume` over `session/load` so `agy` avoids replaying
                // historical turns; fail fast on transport close/timeout/cancellation instead
                // of cascading 30s timeouts while holding the credential read lock.
                for (const method of ["session/resume", "session/load"] as const) {
                  if (cancelRequested || input.abortSignal.aborted) {
                    return { kind: "cancelled" };
                  }
                  try {
                    sessionMeta = await rpc.request(
                      method,
                      { sessionId: input.nativeSessionRef, cwd: input.workDir, mcpServers: [] },
                      rpcTimeoutMillis,
                    );
                    acpSessionId = resolveLoadedSessionId(sessionMeta, input.nativeSessionRef);
                    break;
                  } catch (resumeError) {
                    if (
                      cancelRequested ||
                      input.abortSignal.aborted ||
                      isJsonRpcTransportFailure(rpc, resumeError)
                    ) {
                      throw resumeError;
                    }
                    acpSessionId = undefined;
                  }
                }
                if (acpSessionId === undefined) {
                  fellBackToFreshSession = true;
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

              if (cancelRequested || input.abortSignal.aborted) {
                return { kind: "cancelled" };
              }

              if (acpSessionId === undefined) {
                throw new Error("antigravity_session_id_missing");
              }

              const discoveredFromSession = parseAcpModelDiscovery(initResp, sessionMeta);
              if (discoveredFromSession.length > 0) {
                prober.recordDiscoveredModels(
                  discoveredFromSession,
                  {
                    binaryPath,
                    version: capability.version,
                    configDir: antigravityHome,
                  },
                  probeEpoch,
                );
              }
              const { modelConfigId, thoughtLevelConfigId, thoughtLevelValues } =
                extractAcpConfigInfo(sessionMeta);
              const resolvedModeId = resolveAcpSupervisedModeId(sessionMeta);

              // Mint a fresh `providerSessionId` on `session/new` fallback so a failed/cancelled
              // fallback turn never overwrites the old session row with an empty native session.
              const providerSessionId =
                fellBackToFreshSession || input.providerSessionId === null
                  ? randomUUID()
                  : input.providerSessionId;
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
                fellBackToFreshSession,
                resolvedModeId,
                modelConfigId,
                thoughtLevelConfigId,
                thoughtLevelValues,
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

          // Best-effort ACP mode mapping matched against advertised `modes.availableModes`.
          try {
            await session.transport.request(
              "session/set_mode",
              {
                sessionId: session.sessionId,
                modeId: session.resolvedModeId,
              },
              rpcTimeoutMillis,
            );
          } catch {
            // Some ACP builds ignore set_mode; permission callbacks still enforce containment.
          }

          // Best-effort ACP config option selection when advertised by `session/new` or `session/load`.
          let thoughtLevelConfigId = session.thoughtLevelConfigId;
          let thoughtLevelValues = session.thoughtLevelValues;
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
                const refreshed = extractAcpConfigInfo(updated);
                thoughtLevelConfigId = refreshed.thoughtLevelConfigId;
                thoughtLevelValues = refreshed.thoughtLevelValues;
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
                  value: resolveAcpEffortValue(effort, thoughtLevelValues),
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

          const effectivePrompt = resolveEffectivePrompt(input, session.fellBackToFreshSession);
          // ACP replays prior conversation chunks/tools during `session/load`; only forward
          // `session/update` notifications while `session/prompt` is active for this turn.
          acceptingTurnUpdates = true;
          let promptResp: unknown;
          try {
            promptResp = await session.transport.request(
              "session/prompt",
              {
                sessionId: session.sessionId,
                prompt: [{ type: "text", text: effectivePrompt }],
                ...(input.target.model.length > 0 ? { model: input.target.model } : {}),
              },
              30 * 60 * 1_000,
            );
          } finally {
            acceptingTurnUpdates = false;
          }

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
