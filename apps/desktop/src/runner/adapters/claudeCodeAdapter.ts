import {
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  query as defaultClaudeQuery,
  type Query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunProviderLimit,
  StudioPlanStep,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  findOptionValueForLegacyEffort,
  isSafeModelOptionToken,
  isStudioReasoningEffort,
  studioProviderPermissionModes,
} from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import semver from "semver";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  AdapterTitleInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { vendorInstallCommands } from "../../studio/providerSetup.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { refuseUnheldRun } from "../readOnlyRun.ts";
import {
  clampStudioId,
  clampStudioTitle,
  isRecord,
  raceWithAbort,
  resolveEffectivePrompt,
} from "./adapterUtils.ts";
import {
  type ClaudeConnectionGateway,
  type ClaudeServerControl,
  makeClaudeConnectionGateway,
  promptOnceReady,
} from "./claudeConnectionGateway.ts";
import { signInToClaude, signOutOfClaude } from "./claudeSignIn.ts";
import {
  hasStudioTools,
  makeStudioDocumentSdkMcpServer,
  studioDocumentMcpServerName,
  studioMcpToolNamesOf,
} from "./documentOpsTools.ts";
import {
  buildClaudeChildEnv,
  claudePermissionModes,
  createTrackedSdkProcessProxy,
  evaluateClaudeToolPermission,
  readOnlyClaudeOptions,
  claudeWorkFolders,
  folderHooks,
  privateFolderDenyRules,
} from "./claudePermissionMediator.ts";
import { makeClaudeLimitReader } from "./agentLimits.ts";
import { createClaudeAttemptStreamTracker, routeClaudeSdkMessage } from "./claudeStreamHelpers.ts";
import {
  type CliDiscoveryDeps,
  createCapabilityProber,
  makeClaudeCliSpec,
} from "./cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import { type ActiveProbeHandle, createProbeTracker } from "./modelDiscovery.ts";
import { installVendorCli, updateVendorCli } from "./vendorCliInstall.ts";

/**
 * Claude Code adapter backed by `@anthropic-ai/claude-agent-sdk`.
 *
 * Security & ToS invariants:
 * - Always passes `pathToClaudeCodeExecutable` pointing at the user's installed
 *   native `claude` binary (never a bundled CLI inside `app.asar`).
 * - Loads the person's and the folder's own Claude settings, hooks, rules and MCP servers,
 *   as `claude` in a terminal does. Runs that may do less than their mode (`readOnly`,
 *   `withoutOwnSetup`) load none (`settingSources: []`, `strictMcpConfig: true`).
 * - Routes spawning through `ProcessHost.spawnTracked` via `spawnClaudeCodeProcess`
 *   with strict env allowlisting (SDK plumbing keys, Claude's own auth variables from
 *   `providerEnv.ts`, and optional `CLAUDE_CONFIG_DIR`),
 *   continuous `stderr` draining, and `EPIPE`-safe pipe handlers.
 * - Keeps the stream open across background tasks (`run_in_background`) until the SDK
 *   reaches idle, and supports clean fresh-session retry using `fallbackPrompt` if a
 *   saved native session is no longer resumable.
 */

export const claudeCodeDescriptor: HarnessAdapterDescriptor = {
  provider: "claude-code",
  driverKind: "claude-code",
  defaultProviderInstanceId: "claude-code:default",
  displayName: "Claude Code",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: vendorInstallCommands["claude-code"],
  authHint: "claude auth login",
  supportedPermissionModes: studioProviderPermissionModes["claude-code"],
};

export type ClaudeQueryRunner = (params: {
  readonly prompt: string | AsyncIterable<SDKUserMessage>;
  readonly options: ClaudeSdkOptions;
}) => AsyncIterable<unknown> &
  ClaudeServerControl & {
    readonly interrupt?: () => Promise<unknown>;
    readonly close?: () => void;
  };

const defaultQueryRunner: ClaudeQueryRunner = ({ prompt, options: sdkOptions }): Query =>
  defaultClaudeQuery({ prompt, options: sdkOptions });

export interface ClaudeCodeAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly queryRunner?: ClaudeQueryRunner;
  readonly configDir?: string | null;
}

const isClaudeSdkEffortLevel = (value: string): value is NonNullable<ClaudeSdkOptions["effort"]> =>
  value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";

const claudeEffortRank = (value: string): number | null => {
  switch (value.trim().toLowerCase()) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    case "xhigh":
    case "extra_high":
    case "extra-high":
      return 4;
    case "max":
      return 5;
    case "ultrathink":
      return 6;
    default:
      return null;
  }
};

const clampClaudeEffortToSupported = (
  requested: string,
  supported: ReadonlyArray<string>,
): string | undefined => {
  const reqRank = claudeEffortRank(requested);
  if (reqRank === null) {
    return undefined;
  }
  let bestLower: { readonly id: string; readonly rank: number } | null = null;
  let lowest: { readonly id: string; readonly rank: number } | null = null;
  for (const candidate of supported) {
    const rank = claudeEffortRank(candidate);
    if (rank === null) {
      continue;
    }
    if (rank <= reqRank && (bestLower === null || rank > bestLower.rank)) {
      bestLower = { id: candidate, rank };
    }
    if (lowest === null || rank < lowest.rank) {
      lowest = { id: candidate, rank };
    }
  }
  return bestLower?.id ?? lowest?.id;
};

export interface ClaudeResolvedTurnOptions {
  readonly effort: ClaudeSdkOptions["effort"] | undefined;
  readonly fastMode: boolean;
  readonly notes: ReadonlyArray<{ readonly title: string; readonly detail: string }>;
}

/**
 * Resolves a Claude Code turn's `effort` and `fastMode` overlay from native
 * `RunTarget.options.extra`, falling back seamlessly to legacy `reasoningEffort`
 * while guarding ineligible fast mode and unsupported effort values.
 */
export const resolveClaudeTurnOptions = (options: {
  readonly modelId: string;
  readonly requestedEffort: StudioReasoningEffort | undefined;
  readonly requestedExtra?: Readonly<Record<string, unknown>> | undefined;
  readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | undefined;
}): ClaudeResolvedTurnOptions => {
  const { modelId, requestedEffort, requestedExtra, modelInfos } = options;
  const modelInfo = modelInfos?.find((entry) => entry.id === modelId);
  const effortOption = modelInfo?.options?.find((opt) => opt.id === "effort");
  const advertisedEfforts =
    effortOption?.values.map((v) => v.id) ??
    (modelInfo?.supportedEfforts !== undefined ? [...modelInfo.supportedEfforts] : undefined);
  const notes: Array<{ readonly title: string; readonly detail: string }> = [];

  let resolvedEffort: string | undefined;
  const rawNativeEffort =
    typeof requestedExtra?.effort === "string"
      ? requestedExtra.effort.trim()
      : typeof requestedExtra?.reasoningEffort === "string"
        ? requestedExtra.reasoningEffort.trim()
        : undefined;

  if (rawNativeEffort !== undefined && rawNativeEffort.length > 0) {
    if (
      modelInfo?.supportsEffort === false &&
      (advertisedEfforts === undefined || advertisedEfforts.length === 0)
    ) {
      notes.push({
        title: "Effort not supported",
        detail: `${modelId} does not support effort levels; using the model default instead of "${rawNativeEffort}".`,
      });
    } else if (advertisedEfforts !== undefined && advertisedEfforts.length > 0) {
      const exact = advertisedEfforts.find(
        (candidate) => candidate.toLowerCase() === rawNativeEffort.toLowerCase(),
      );
      if (exact !== undefined) {
        resolvedEffort = exact;
      } else {
        const lowerNative = rawNativeEffort.toLowerCase();
        const clamped =
          clampClaudeEffortToSupported(rawNativeEffort, advertisedEfforts) ??
          (isStudioReasoningEffort(lowerNative) && effortOption !== undefined
            ? findOptionValueForLegacyEffort(effortOption, lowerNative)
            : undefined);
        if (clamped !== undefined) {
          resolvedEffort = clamped;
          notes.push({
            title: `Effort adjusted to ${clamped}`,
            detail: `${modelId} does not support "${rawNativeEffort}" effort; using "${clamped}" instead.`,
          });
        } else {
          notes.push({
            title: "Effort not supported",
            detail: `${modelId} does not support "${rawNativeEffort}" effort; using the model default.`,
          });
        }
      }
    } else if (
      isSafeModelOptionToken(rawNativeEffort) &&
      isClaudeSdkEffortLevel(rawNativeEffort.toLowerCase())
    ) {
      resolvedEffort = rawNativeEffort.toLowerCase();
    }
  } else if (requestedEffort !== undefined && isStudioReasoningEffort(requestedEffort)) {
    if (
      modelInfo?.supportsEffort === false &&
      (advertisedEfforts === undefined || advertisedEfforts.length === 0)
    ) {
      notes.push({
        title: "Effort not supported",
        detail: `${modelId} does not support effort levels; using the model default instead of "${requestedEffort}".`,
      });
    } else if (advertisedEfforts !== undefined && advertisedEfforts.length > 0) {
      const exact = advertisedEfforts.find(
        (candidate) => candidate.toLowerCase() === requestedEffort,
      );
      if (exact !== undefined) {
        resolvedEffort = exact;
      } else if (effortOption !== undefined) {
        const mapped = findOptionValueForLegacyEffort(effortOption, requestedEffort);
        if (mapped !== undefined) {
          resolvedEffort = mapped;
          if (requestedEffort !== "max" || (mapped !== "xhigh" && mapped !== "max")) {
            notes.push({
              title: `Effort adjusted to ${mapped}`,
              detail: `${modelId} does not support "${requestedEffort}" effort; using "${mapped}" instead.`,
            });
          }
        }
      } else {
        const clamped = clampClaudeEffortToSupported(requestedEffort, advertisedEfforts);
        if (clamped !== undefined) {
          resolvedEffort = clamped;
          notes.push({
            title: `Effort adjusted to ${clamped}`,
            detail: `${modelId} does not support "${requestedEffort}" effort; using "${clamped}" instead.`,
          });
        }
      }
    } else {
      resolvedEffort = requestedEffort;
    }
  }

  let fastMode = false;
  const rawFastMode =
    typeof requestedExtra?.fast_mode === "string"
      ? requestedExtra.fast_mode.trim().toLowerCase()
      : undefined;
  const supportsFastMode =
    modelInfo?.options?.some(
      (opt) => opt.id === "fast_mode" && opt.values.some((v) => v.id === "fast"),
    ) ?? false;
  if (rawFastMode === "fast") {
    if (supportsFastMode) {
      fastMode = true;
    } else {
      notes.push({
        title: "Fast mode not supported",
        detail: `${modelId} does not support fast mode; using standard speed.`,
      });
    }
  }

  let sdkEffort: ClaudeSdkOptions["effort"] | undefined;
  if (resolvedEffort !== undefined) {
    const lowerResolved = resolvedEffort.toLowerCase();
    if (isClaudeSdkEffortLevel(lowerResolved)) {
      sdkEffort = lowerResolved;
    } else if (advertisedEfforts !== undefined) {
      const sdkSupported = advertisedEfforts.filter((level) =>
        isClaudeSdkEffortLevel(level.toLowerCase()),
      );
      const clamped = clampClaudeEffortToSupported(resolvedEffort, sdkSupported);
      const clampedLower = clamped?.toLowerCase();
      if (clampedLower !== undefined && isClaudeSdkEffortLevel(clampedLower)) {
        sdkEffort = clampedLower;
        notes.push({
          title: `Effort adjusted to ${clampedLower}`,
          detail: `${modelId} effort "${resolvedEffort}" is not supported by this SDK version; using "${clampedLower}" instead.`,
        });
      }
    }
  }

  return {
    effort: sdkEffort,
    fastMode,
    notes,
  };
};

const isClaudeResumeSessionMissingError = (message: string): boolean => {
  if (
    /authentication_failed|oauth_org_not_allowed|billing_error|rate_limit|account_on_hold|not logged in|login required|unauthorized/i.test(
      message,
    )
  ) {
    return false;
  }
  return /no conversation found|session(?:\s+id)?\b[^\n]*\bnot found|could not (?:find|resume) (?:conversation|session)|invalid session|unknown session/i.test(
    message,
  );
};

export const makeClaudeCodeAdapter = (options: ClaudeCodeAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const queryRunner = options.queryRunner ?? defaultQueryRunner;
  const configuredDir = options.configDir ?? null;
  const probeTracker = createProbeTracker();
  const accountTracker = makeAccountSessionTracker();
  // Abort handles for in-flight title turns, so `dispose()` stops their `claude` processes.
  const activeTitleAborts = new Set<() => void>();
  const prober = createCapabilityProber({
    spec: makeClaudeCliSpec(probeTracker),
    configDir: configuredDir,
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  return {
    kind: "local_cli",
    provider: "claude-code",
    descriptor: claudeCodeDescriptor,

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    runSetupStep: (step, abortSignal, browser, update) => {
      const deps = {
        configDir: configuredDir,
        probe: (signal: AbortSignal) => prober.probeForRun({ bypassCache: true, signal }),
        tracker: probeTracker,
        ...(options.discoveryDeps !== undefined ? { discoveryDeps: options.discoveryDeps } : {}),
      };
      const cli = {
        ...deps,
        provider: "claude-code" as const,
        cliLabel: "Claude Code",
        installerLabel: "Anthropic's installer",
        configDirEnvKey: "CLAUDE_CONFIG_DIR",
      };
      switch (step) {
        case "install":
          return installVendorCli(cli, abortSignal);
        case "update":
          return updateVendorCli(cli, update, abortSignal);
        case "sign_in":
          return signInToClaude(deps, abortSignal, browser);
        case "sign_out":
          return signOutOfClaude(deps, abortSignal);
      }
      return step satisfies never;
    },

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "claude-code", configDir },
        async (nextGeneration) => {
          prober.invalidate();
          accountTracker.markRetired(canonicalizeConfigDir(configDir), nextGeneration);
        },
        credentialGeneration,
      );
    },

    dispose: () => {
      for (const abortTitle of Array.from(activeTitleAborts)) {
        abortTitle();
      }
      activeTitleAborts.clear();
      probeTracker.terminateAll();
    },

    generateTitle: async ({ model, prompt, abortSignal }: AdapterTitleInput) => {
      if (abortSignal.aborted) {
        return null;
      }
      const sdkAbort = new AbortController();
      let stream: ReturnType<ClaudeQueryRunner> | undefined;
      let streamClosed = false;
      const titleProcesses: Array<ActiveProbeHandle> = [];
      const terminateTitleProcesses = () => {
        for (const handle of titleProcesses) {
          probeTracker.terminateProbeHandle(handle);
        }
      };
      const closeStream = () => {
        if (stream === undefined || streamClosed) {
          return;
        }
        streamClosed = true;
        try {
          stream.close?.();
        } catch {
          // The SDK already tore the process down.
        }
      };
      const onAbort = () => {
        terminateTitleProcesses();
        sdkAbort.abort("title_aborted");
        closeStream();
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      activeTitleAborts.add(onAbort);
      try {
        const capability = await prober.probeForRun({ signal: sdkAbort.signal });
        if (sdkAbort.signal.aborted || capability.status !== "ready") {
          return null;
        }
        const binaryPath = capability.binaryPath;
        if (binaryPath === null) {
          return null;
        }
        const configDir = capability.configDir;
        // No tools, no MCP servers, no settings files, one turn, nothing saved: the
        // title turn can read nothing but its prompt and leaves no session behind.
        stream = await credentialLock.withReadLock(
          { provider: "claude-code", configDir },
          async () =>
            queryRunner({
              prompt,
              options: {
                abortController: sdkAbort,
                cwd: tmpdir(),
                env: buildClaudeChildEnv(configDir),
                model,
                pathToClaudeCodeExecutable: binaryPath,
                permissionMode: "default",
                settingSources: [],
                strictMcpConfig: true,
                mcpServers: {},
                tools: [],
                maxTurns: 1,
                persistSession: false,
                systemPrompt:
                  "You write short titles for conversations. Reply with the title only.",
                canUseTool: async () => ({
                  behavior: "deny",
                  message: "Titles are written without tools.",
                }),
                spawnClaudeCodeProcess: ({ command, args, env }) => {
                  const handle = probeTracker.spawnTrackedProbeChild(command, args, env);
                  if (handle === null) {
                    throw new Error("claude_title_spawn_failed");
                  }
                  titleProcesses.push(handle);
                  return handle.child;
                },
              },
            }),
        );
        if (sdkAbort.signal.aborted) {
          return null;
        }
        let text = "";
        for await (const raw of stream) {
          if (sdkAbort.signal.aborted) {
            return null;
          }
          if (!isRecord(raw)) {
            continue;
          }
          if (raw.type === "result") {
            if (
              raw.subtype === "success" &&
              raw.is_error !== true &&
              typeof raw.result === "string"
            ) {
              return raw.result;
            }
            return text.length > 0 ? text : null;
          }
          if (
            raw.type === "assistant" &&
            isRecord(raw.message) &&
            Array.isArray(raw.message.content)
          ) {
            for (const block of raw.message.content) {
              if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
                text += block.text;
              }
            }
          }
        }
        return text.length > 0 ? text : null;
      } catch {
        return null;
      } finally {
        abortSignal.removeEventListener("abort", onAbort);
        activeTitleAborts.delete(onAbort);
        terminateTitleProcesses();
        closeStream();
      }
    },

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const baseEnv = options.discoveryDeps?.baseEnv ?? process.env;
      const initialConfigDir = resolveConfigDir(configuredDir, baseEnv.CLAUDE_CONFIG_DIR);
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "claude-code",
        configDir: initialConfigDir,
      });

      let capability = await prober.probeForRun({
        bypassCache: true,
        signal: input.abortSignal,
      });
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      // If a cold runner has not discovered models yet and this turn carries native
      // option overrides (`effort`, `fast_mode`), refresh models once so effort support
      // and fast-mode eligibility resolve against the live catalog.
      const extra = input.target.options.extra;
      const rawFastMode =
        typeof extra?.fast_mode === "string" ? extra.fast_mode.trim().toLowerCase() : undefined;
      const hasNativeEffort =
        (typeof extra?.effort === "string" && extra.effort.trim().length > 0) ||
        (typeof extra?.reasoningEffort === "string" && extra.reasoningEffort.trim().length > 0);
      if (
        capability.status === "ready" &&
        capability.modelInfos === undefined &&
        (hasNativeEffort || rawFastMode === "fast")
      ) {
        const fresh = await prober.probeFresh(input.abortSignal);
        if (input.abortSignal.aborted) {
          input.emitter.emitTerminal({ status: "cancelled" });
          return { cancel: async () => {}, done: Promise.resolve() };
        }
        if (fresh.status === "ready") {
          capability = fresh;
        }
      }

      if (capability.status !== "ready" || capability.binaryPath === null) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage:
            capability.detail ??
            "Claude Code is not ready. Check that it is installed and signed in.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (refuseUnheldRun(input, capability)) {
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      if (
        canonicalizeConfigDir(capability.configDir) !== initialCanonicalConfigDir ||
        credentialLock.generationOf({
          provider: "claude-code",
          configDir: capability.configDir,
        }) !== startGeneration
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "claude_session_retired",
          errorMessage: "Claude Code credentials changed before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const configDir = capability.configDir;
      const canonicalConfigDir = canonicalizeConfigDir(configDir);
      const observedFingerprint = capability.accountFingerprint ?? null;
      const reconciled = await accountTracker.reconcileRun({
        credentialLock,
        provider: "claude-code",
        configDir,
        canonicalConfigDir,
        startGeneration,
        observedFingerprint,
        nativeSessionRef: input.nativeSessionRef,
        sessionCredentialGeneration: input.sessionCredentialGeneration ?? null,
        ...(input.expectedAccountFingerprint !== undefined
          ? { expectedAccountFingerprint: input.expectedAccountFingerprint }
          : {}),
        onAccountSwitch: async () => {},
      });
      if (reconciled.retired) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "claude_session_retired",
          errorMessage: "Claude Code account changed before the session could resume.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      const runCredentialGeneration = reconciled.runCredentialGeneration;
      const sdkAbort = new AbortController();
      const isCancelled = () => sdkAbort.signal.aborted || input.abortSignal.aborted;
      let activeQuery:
        { readonly interrupt?: () => Promise<unknown>; readonly close?: () => void } | undefined;

      const cancel = async () => {
        if (sdkAbort.signal.aborted) {
          return;
        }
        sdkAbort.abort("cancelled");
        try {
          await activeQuery?.interrupt?.();
        } catch {
          // ProcessHost escalation follows in RunnerRuntime.
        }
        activeQuery?.close?.();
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
        let emittedAnyOutput = false;
        let hadToolOrApprovalInteraction = false;
        let receivedSuccessResult = false;
        let emittedSessionBinding = false;
        let startedEmitted = false;
        let terminalEmitted = false;
        let currentPlanSteps: ReadonlyArray<StudioPlanStep> = [];
        const requestedMode = claudePermissionModes[input.target.options.permissionMode];
        /** The mode Claude Code says it runs in, which settings can make a narrower one. */
        let runningMode: unknown;

        const emitTerminalOnce = (info: {
          readonly status: "completed" | "cancelled" | "failed";
          readonly errorCode?: string | null;
          readonly errorMessage?: string | null;
          readonly limit?: RunProviderLimit | null;
        }) => {
          if (terminalEmitted) {
            return;
          }
          terminalEmitted = true;
          if (info.status === "failed") {
            prober.invalidate();
          }
          input.emitter.emitTerminal(info);
        };

        const canRetryFresh = (resumeSessionRef: string | null, errMessage: string): boolean =>
          resumeSessionRef !== null &&
          !emittedAnyOutput &&
          !hadToolOrApprovalInteraction &&
          !receivedSuccessResult &&
          !emittedSessionBinding &&
          !isCancelled() &&
          isClaudeResumeSessionMissingError(errMessage);

        const runAttempt = async (
          resumeSessionRef: string | null,
          promptText: string,
          attemptProviderSessionId: string,
        ): Promise<"done" | "retry_fresh"> => {
          let emittedDeltaThisTurn = false;
          let emittedSessionRef: string | null = null;
          let sessionBindingSuppressed = false;
          const limits = makeClaudeLimitReader();
          const streamTracker = createClaudeAttemptStreamTracker({
            emitTextDelta: (delta) => input.emitter.emitTextDelta(delta),
            emitActivity: (item, call) => {
              hadToolOrApprovalInteraction = true;
              input.emitter.emitActivity(item, call);
            },
          });

          let gateway: ClaudeConnectionGateway | undefined;
          let areAppsMissing = false;
          try {
            if (input.connectionTools !== undefined && input.readOnly !== true) {
              const catalog = await raceWithAbort(input.connectionTools.catalog(), sdkAbort.signal);
              if (!catalog.aborted && catalog.value.tools.length > 0) {
                gateway = makeClaudeConnectionGateway(input.connectionTools, sdkAbort.signal);
              }
            }

            // Hold the credential read lock only during setup/spawn handshake, never across
            // multi-minute streaming or interactive approval waits.
            const setup = await credentialLock.withReadLock(
              { provider: "claude-code", configDir },
              async (gen) => {
                if (isCancelled()) {
                  return { kind: "cancelled" as const };
                }
                if (gen !== runCredentialGeneration) {
                  return { kind: "retired" as const };
                }
                if (!startedEmitted) {
                  startedEmitted = true;
                  input.emitter.emitStarted();
                }

                const canUseTool: CanUseTool = (toolName, toolInput, toolOptions) => {
                  hadToolOrApprovalInteraction = true;
                  return evaluateClaudeToolPermission(
                    input,
                    toolName,
                    toolInput,
                    toolOptions.signal,
                    {
                      mcpServer: toolOptions.mcpServer,
                      decisionReason: toolOptions.decisionReason,
                      // Claude Code sends it, but the SDK's types leave it out.
                      decisionReasonType:
                        "decisionReasonType" in toolOptions
                          ? toolOptions.decisionReasonType
                          : undefined,
                      isAskRule: toolOptions.matchedAskRule !== undefined,
                      isGatewayCall: gateway?.isCall(toolName, toolOptions.mcpServer) === true,
                      isBypassing: runningMode === "bypassPermissions",
                    },
                  );
                };

                const resolvedOptions = resolveClaudeTurnOptions({
                  modelId: input.target.model,
                  requestedEffort: input.target.options.reasoningEffort,
                  requestedExtra: input.target.options.extra,
                  modelInfos: capability.modelInfos,
                });
                for (let noteIndex = 0; noteIndex < resolvedOptions.notes.length; noteIndex += 1) {
                  const note = resolvedOptions.notes[noteIndex];
                  if (note === undefined) {
                    continue;
                  }
                  const now = new Date().toISOString();
                  input.emitter.emitActivity({
                    id: clampStudioId(`claude-option-${input.runId}-${noteIndex}`),
                    kind: "note",
                    title: clampStudioTitle(note.title, "Option adjusted"),
                    detail: note.detail,
                    status: "completed",
                    startedAt: now,
                    finishedAt: now,
                  });
                }
                const readOnly = input.readOnly === true ? readOnlyClaudeOptions(input) : undefined;
                const isIsolated = input.readOnly === true || input.withoutOwnSetup === true;
                const sandbox = readOnly?.sandbox;
                const ownHooks = folderHooks(input);
                const hooks =
                  gateway === undefined
                    ? ownHooks
                    : { PreToolUse: [...(ownHooks?.PreToolUse ?? []), gateway.hook] };
                const denyRules = privateFolderDenyRules(input);
                const workFolders = claudeWorkFolders(input);
                const settings =
                  resolvedOptions.fastMode || workFolders.length > 0 || denyRules.length > 0
                    ? {
                        ...(resolvedOptions.fastMode ? { fastMode: true } : {}),
                        ...(workFolders.length > 0 || denyRules.length > 0
                          ? {
                              permissions: {
                                // The SDK's own `additionalDirectories` would also load the
                                // skills, commands and agents of a repository nobody chose to
                                // trust.
                                ...(workFolders.length > 0
                                  ? { additionalDirectories: workFolders }
                                  : {}),
                                ...(denyRules.length > 0 ? { deny: denyRules } : {}),
                              },
                            }
                          : {}),
                      }
                    : undefined;
                const settingsDelivery: "initialize" | "argv" | undefined =
                  sandbox !== undefined || settings !== undefined
                    ? capability.version !== null && semver.gte(capability.version, "2.1.327")
                      ? "initialize"
                      : "argv"
                    : undefined;
                const mcpServers = hasStudioTools(input)
                  ? {
                      [studioDocumentMcpServerName]: makeStudioDocumentSdkMcpServer(input),
                    }
                  : undefined;
                const sdkOptions: ClaudeSdkOptions = {
                  abortController: sdkAbort,
                  cwd: input.workDir,
                  env: buildClaudeChildEnv(configDir),
                  model: input.target.model,
                  pathToClaudeCodeExecutable: binaryPath,
                  permissionMode: requestedMode,
                  ...(requestedMode === "bypassPermissions"
                    ? { allowDangerouslySkipPermissions: true }
                    : {}),
                  settingSources: isIsolated ? [] : ["user", "project", "local"],
                  strictMcpConfig: isIsolated,
                  ...(hooks !== undefined ? { hooks } : {}),
                  // Claude Code's reviewer would judge these too, though Main has their rules.
                  ...(requestedMode === "auto" && hasStudioTools(input)
                    ? { allowedTools: [...studioMcpToolNamesOf(input)] }
                    : {}),
                  includePartialMessages: true,
                  persistSession: true,
                  canUseTool,
                  spawnClaudeCodeProcess: (spawnOpts) =>
                    createTrackedSdkProcessProxy(input, spawnOpts, configDir),
                  ...(mcpServers !== undefined ? { mcpServers } : {}),
                  ...(readOnly !== undefined ? { tools: readOnly.tools } : {}),
                  ...(sandbox !== undefined ? { sandbox } : {}),
                  ...(settings !== undefined ? { settings } : {}),
                  ...(settingsDelivery !== undefined ? { settingsDelivery } : {}),
                  ...(resolvedOptions.effort !== undefined
                    ? { effort: resolvedOptions.effort }
                    : {}),
                  ...(resumeSessionRef !== null ? { resume: resumeSessionRef } : {}),
                };

                const offered = Promise.withResolvers<void>();
                const stream = queryRunner({
                  prompt:
                    gateway === undefined
                      ? promptText
                      : promptOnceReady(promptText, offered.promise, sdkAbort.signal),
                  options: sdkOptions,
                });
                activeQuery = stream;
                if (gateway !== undefined) {
                  void gateway
                    .offer(stream, mcpServers ?? {})
                    .then((isOffered) => {
                      areAppsMissing = !isOffered;
                    })
                    .finally(offered.resolve);
                }
                return { kind: "ready" as const, stream, gen };
              },
            );

            if (setup.kind === "retired") {
              emitTerminalOnce({
                status: "failed",
                errorCode: "claude_session_retired",
                errorMessage: "Claude Code credentials changed before the turn could start.",
              });
              return "done";
            }
            if (setup.kind === "cancelled" || isCancelled()) {
              emitTerminalOnce({ status: "cancelled" });
              return "done";
            }

            const pendingTaskCreates = new Map<string, string>();
            const routeContext = {
              streamTracker,
              pendingTaskCreates,
              getPlanSteps: () => currentPlanSteps,
              emitPlan: (plan: {
                readonly updatedAt: string;
                readonly steps: ReadonlyArray<StudioPlanStep>;
              }) => {
                currentPlanSteps = plan.steps;
                input.emitter.emitPlan(plan);
              },
              markOutput: () => {
                emittedAnyOutput = true;
              },
              getEmittedDeltaThisTurn: () => emittedDeltaThisTurn,
              setEmittedDeltaThisTurn: (value: boolean) => {
                emittedDeltaThisTurn = value;
              },
              gatewayToolOf: gateway?.toolOf,
            };

            let pendingInitSessionId: string | null = null;
            const emitBoundSessionIfValid = async (incomingSessionId: string) => {
              if (sessionBindingSuppressed || incomingSessionId === emittedSessionRef) {
                return;
              }
              // Re-check credential generation under a brief read lock so a delayed
              // first message can never resurrect a session retired after `queryRunner` returned.
              await credentialLock.withReadLock(
                { provider: "claude-code", configDir },
                async (currentGen) => {
                  if (currentGen !== setup.gen) {
                    sessionBindingSuppressed = true;
                    return;
                  }
                  if (isCancelled()) {
                    return;
                  }
                  emittedSessionRef = incomingSessionId;
                  emittedSessionBinding = true;
                  input.emitter.emitProviderSessionBound({
                    providerSessionId: attemptProviderSessionId,
                    nativeSessionRef: incomingSessionId,
                    configDir,
                    accountFingerprint: observedFingerprint,
                    credentialGeneration: setup.gen,
                  });
                  accountTracker.recordBoundSession({
                    canonicalConfigDir,
                    nativeSessionRef: incomingSessionId,
                    credentialGeneration: setup.gen,
                    accountFingerprint: observedFingerprint,
                  });
                },
              );
            };

            for await (const rawMessage of setup.stream) {
              if (isCancelled()) {
                break;
              }
              if (!isRecord(rawMessage)) {
                continue;
              }
              if (rawMessage.type === "system" && rawMessage.subtype === "init") {
                const isNarrowed =
                  runningMode === undefined &&
                  typeof rawMessage.permissionMode === "string" &&
                  rawMessage.permissionMode !== requestedMode;
                runningMode = rawMessage.permissionMode;
                if (isNarrowed) {
                  const now = new Date().toISOString();
                  input.emitter.emitActivity({
                    id: clampStudioId(`claude-mode-${input.runId}`),
                    kind: "note",
                    title: "Claude Code asks more than this mode does",
                    detail:
                      "This permission mode isn't available here, for example because Claude Code's settings turn it off.",
                    status: "completed",
                    startedAt: now,
                    finishedAt: now,
                  });
                }
              }
              // The process says when it was given the prompt (`createTrackedSdkProcessProxy`);
              // any message but its own set-up is an answer to it.
              if (rawMessage.type !== "system") {
                input.emitter.emitPromptHandedOver();
              }

              const isErrorResultMessage =
                rawMessage.type === "result" &&
                (rawMessage.is_error === true || rawMessage.subtype !== "success");
              const isSuccessResultMessage = rawMessage.type === "result" && !isErrorResultMessage;
              if (isSuccessResultMessage) {
                receivedSuccessResult = true;
              }
              // Only now, as a resume that fails takes no apps either, and is then tried afresh.
              if (areAppsMissing && rawMessage.type !== "system" && !isErrorResultMessage) {
                areAppsMissing = false;
                const now = new Date().toISOString();
                input.emitter.emitActivity({
                  id: clampStudioId(`claude-connections-${input.runId}`),
                  kind: "note",
                  title: "Claude Code can't use your connected apps in this run",
                  detail: "It didn't take their tools. Updating Claude Code may help.",
                  status: "completed",
                  startedAt: now,
                  finishedAt: now,
                });
              }

              if (
                !isErrorResultMessage &&
                !sessionBindingSuppressed &&
                typeof rawMessage.session_id === "string" &&
                rawMessage.session_id.length > 0 &&
                rawMessage.session_id !== emittedSessionRef
              ) {
                // While a resumable attempt is still eligible for fresh retry (no output,
                // tool/approval interaction, or success result yet), hold the incoming
                // `session_id` so a failed resume never emits a premature bind before retry.
                const canStillRetryResume =
                  resumeSessionRef !== null &&
                  !emittedAnyOutput &&
                  !hadToolOrApprovalInteraction &&
                  !isSuccessResultMessage;
                if (canStillRetryResume) {
                  pendingInitSessionId = rawMessage.session_id;
                } else {
                  pendingInitSessionId = null;
                  await emitBoundSessionIfValid(rawMessage.session_id);
                  if (isCancelled()) {
                    break;
                  }
                }
              }

              if (limits.sees(rawMessage)) {
                continue;
              }
              const routed = routeClaudeSdkMessage(rawMessage, routeContext);
              if (routed.kind === "result_error") {
                if (canRetryFresh(resumeSessionRef, routed.errorMessage)) {
                  pendingInitSessionId = null;
                  return "retry_fresh";
                }
                const cancelled = isCancelled();
                if (!cancelled) {
                  streamTracker.finalizeRunningActivities("failed");
                }
                emitTerminalOnce({
                  status: cancelled ? "cancelled" : "failed",
                  errorCode: routed.errorCode,
                  errorMessage: routed.errorMessage,
                  limit: limits.limitOf(routed.errorMessage),
                });
                return "done";
              }

              if (
                pendingInitSessionId !== null &&
                (emittedAnyOutput || hadToolOrApprovalInteraction || isSuccessResultMessage)
              ) {
                const toBind = pendingInitSessionId;
                pendingInitSessionId = null;
                await emitBoundSessionIfValid(toBind);
                if (isCancelled()) {
                  break;
                }
              }
            }

            if (!isCancelled() && pendingInitSessionId !== null) {
              const toBind = pendingInitSessionId;
              pendingInitSessionId = null;
              await emitBoundSessionIfValid(toBind);
            }

            if (isCancelled()) {
              emitTerminalOnce({ status: "cancelled" });
            } else if (limits.isStopped()) {
              const errorMessage = limits.noticeText();
              streamTracker.finalizeRunningActivities("failed");
              emitTerminalOnce({
                status: "failed",
                errorCode: "claude_result_error",
                errorMessage,
                limit: limits.limitOf(errorMessage),
              });
            } else {
              streamTracker.finalizeRunningActivities("completed");
              emitTerminalOnce({ status: "completed" });
            }
            return "done";
          } catch (error) {
            const errMessage =
              error instanceof Error ? error.message : "Claude Code stopped unexpectedly.";
            if (canRetryFresh(resumeSessionRef, errMessage)) {
              return "retry_fresh";
            }
            if (isCancelled()) {
              emitTerminalOnce({ status: "cancelled" });
            } else {
              streamTracker.finalizeRunningActivities("failed");
              emitTerminalOnce({
                status: "failed",
                errorCode: "claude_sdk_error",
                errorMessage: errMessage,
                limit: limits.limitOf(errMessage),
              });
            }
            return "done";
          } finally {
            gateway?.close();
          }
        };

        try {
          const outcome = await runAttempt(
            input.nativeSessionRef,
            input.prompt,
            input.providerSessionId ?? randomUUID(),
          );
          if (outcome === "retry_fresh") {
            activeQuery?.close?.();
            activeQuery = undefined;
            if (isCancelled()) {
              emitTerminalOnce({ status: "cancelled" });
            } else {
              // Mint a fresh `providerSessionId` on fresh retry so a failed/cancelled retry
              // never overwrites the old session row with an empty native session.
              await runAttempt(null, resolveEffectivePrompt(input, true), randomUUID());
            }
          } else if (!terminalEmitted && isCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
          }
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          activeQuery?.close?.();
        }
      })();

      return { cancel, done };
    },
  };
};
