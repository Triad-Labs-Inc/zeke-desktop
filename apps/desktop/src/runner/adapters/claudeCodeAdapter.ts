import {
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  query as defaultClaudeQuery,
  type Query,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RunnerProviderCapability,
  StudioDocumentToolSchema,
  StudioPlanStep,
} from "@zeke/shared";
import { isStudioReasoningEffort, studioProviderPermissionModes } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import semver from "semver";
import type {
  AdapterDocumentOpsBridge,
  AdapterRunHandle,
  AdapterRunInput,
  AdapterTitleInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { vendorInstallCommands } from "../../studio/providerSetup.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { isRecord, resolveEffectivePrompt } from "./adapterUtils.ts";
import {
  getStudioDocumentToolSchemas,
  makeStudioDocumentSdkMcpServer,
  studioDocumentMcpServerName,
} from "./documentOpsTools.ts";
import {
  buildClaudeChildEnv,
  buildClaudeSandboxSettings,
  createTrackedSdkProcessProxy,
  evaluateClaudeToolPermission,
} from "./claudePermissionMediator.ts";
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
import { installVendorCli, unsupportedSignInResult } from "./vendorCliInstall.ts";

/**
 * Claude Code adapter backed by `@anthropic-ai/claude-agent-sdk`.
 *
 * Security & ToS invariants:
 * - Always passes `pathToClaudeCodeExecutable` pointing at the user's installed
 *   native `claude` binary (never a bundled CLI inside `app.asar`).
 * - Enables SDK isolation (`settingSources: []`, `strictMcpConfig: true`) so
 *   project/user `.claude/settings*.json` hooks, MCP configs, or `permissions.allow`
 *   rules can never bypass Studio's `canUseTool` or `protectedRoots` enforcement.
 * - Routes spawning through `ProcessHost.spawnTracked` via `spawnClaudeCodeProcess`
 *   with strict env allowlisting (SDK plumbing keys, Claude's own auth variables from
 *   `providerEnv.ts`, and optional `CLAUDE_CONFIG_DIR`),
 *   continuous `stderr` draining, and `EPIPE`-safe pipe handlers.
 * - Enforces symlink-safe `evaluateStudioFileWritePolicy` (`canEnforceNewFileOnly: false`)
 *   and rewrites allowed write targets in `updatedInput` to their verified canonical path.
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
  readonly prompt: string;
  readonly options: ClaudeSdkOptions;
  readonly documentOps?: AdapterDocumentOpsBridge;
  readonly documentToolSchemas?: ReadonlyArray<StudioDocumentToolSchema>;
}) => AsyncIterable<unknown> & {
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

const mapReasoningEffort = (
  effort: AdapterRunInput["target"]["options"]["reasoningEffort"],
): "low" | "medium" | "high" | "max" | undefined =>
  isStudioReasoningEffort(effort) ? effort : undefined;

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

    runSetupStep: (step, abortSignal) =>
      step === "install"
        ? installVendorCli(
            {
              provider: "claude-code",
              cliLabel: "Claude Code",
              installerLabel: "Anthropic's installer",
              configDirEnvKey: "CLAUDE_CONFIG_DIR",
              configDir: configuredDir,
              probe: (signal) => prober.probeForRun({ bypassCache: true, signal }),
              tracker: probeTracker,
              ...(options.discoveryDeps !== undefined
                ? { discoveryDeps: options.discoveryDeps }
                : {}),
            },
            abortSignal,
          )
        : Promise.resolve(unsupportedSignInResult("claude auth login")),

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

      const capability = await prober.probeForRun({
        bypassCache: true,
        signal: input.abortSignal,
      });
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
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

        const emitTerminalOnce = (info: {
          readonly status: "completed" | "cancelled" | "failed";
          readonly errorCode?: string | null;
          readonly errorMessage?: string | null;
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
          const streamTracker = createClaudeAttemptStreamTracker({
            emitTextDelta: (delta) => input.emitter.emitTextDelta(delta),
            emitActivity: (item) => {
              hadToolOrApprovalInteraction = true;
              input.emitter.emitActivity(item);
            },
          });

          try {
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
                    toolOptions.mcpServer,
                  );
                };

                const effort = mapReasoningEffort(input.target.options.reasoningEffort);
                const sandbox = buildClaudeSandboxSettings(
                  input.target.options.permissionMode,
                  input.workDir,
                  input.protectedRoots,
                  {
                    extraWritableRoots: input.extraWritableRoots ?? [],
                    readOnlyRoots: input.readOnlyRoots ?? [],
                  },
                );
                const settingsDelivery: "initialize" | "argv" | undefined =
                  sandbox !== undefined
                    ? capability.version !== null && semver.gte(capability.version, "2.1.327")
                      ? "initialize"
                      : "argv"
                    : undefined;
                const documentToolSchemas = getStudioDocumentToolSchemas(input);
                const mcpServers =
                  input.documentOps !== undefined
                    ? {
                        [studioDocumentMcpServerName]: makeStudioDocumentSdkMcpServer(
                          input.documentOps,
                          documentToolSchemas,
                        ),
                      }
                    : undefined;
                const sdkOptions: ClaudeSdkOptions = {
                  abortController: sdkAbort,
                  cwd: input.workDir,
                  env: buildClaudeChildEnv(configDir),
                  model: input.target.model,
                  pathToClaudeCodeExecutable: binaryPath,
                  permissionMode: "default",
                  settingSources: [],
                  strictMcpConfig: true,
                  includePartialMessages: true,
                  persistSession: true,
                  canUseTool,
                  spawnClaudeCodeProcess: (spawnOpts) =>
                    createTrackedSdkProcessProxy(input, spawnOpts, configDir),
                  ...(mcpServers !== undefined ? { mcpServers } : {}),
                  ...(sandbox !== undefined ? { sandbox } : {}),
                  ...(settingsDelivery !== undefined ? { settingsDelivery } : {}),
                  ...(effort !== undefined ? { effort } : {}),
                  ...(resumeSessionRef !== null ? { resume: resumeSessionRef } : {}),
                };

                const stream = queryRunner({
                  prompt: promptText,
                  options: sdkOptions,
                  ...(input.documentOps !== undefined ? { documentOps: input.documentOps } : {}),
                  documentToolSchemas,
                });
                activeQuery = stream;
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

              const isErrorResultMessage =
                rawMessage.type === "result" &&
                (rawMessage.is_error === true || rawMessage.subtype !== "success");
              const isSuccessResultMessage = rawMessage.type === "result" && !isErrorResultMessage;
              if (isSuccessResultMessage) {
                receivedSuccessResult = true;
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
              });
            }
            return "done";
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
