import {
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  type PermissionResult,
  query as defaultClaudeQuery,
  type Query,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RunnerProviderCapability,
  StudioActivityKind,
  StudioApprovalKind,
  StudioPlanStep,
} from "@zeke/shared";
import { isStudioReasoningEffort } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "../HarnessAdapter.ts";
import {
  buildProviderChildEnv,
  clampStudioId,
  clampStudioTitle,
  isRecord,
  resolveEffectivePrompt,
} from "./adapterUtils.ts";
import {
  createClaudeAttemptStreamTracker,
  extractClaudePlanFromToolUse,
} from "./claudeStreamHelpers.ts";
import { type CliDiscoveryDeps, createCapabilityProber } from "./cliDiscovery.ts";
import { type CredentialLockService, makeCredentialLock } from "./credentialLock.ts";
import { evaluateStudioFileWritePolicy, isPathWithinRoot } from "./pathContainment.ts";

export { extractClaudePlanFromToolUse };

/**
 * Claude Code harness adapter backed by `@anthropic-ai/claude-agent-sdk`.
 *
 * Security & ToS invariants:
 * - Always passes `pathToClaudeCodeExecutable` pointing at the user's installed
 *   native `claude` binary (never bundled `cli.js` from `app.asar`).
 * - Routes spawning through `ProcessHost.spawnTracked` via `spawnClaudeCodeProcess`
 *   with strict env allowlisting (only SDK plumbing keys + optional `CLAUDE_CONFIG_DIR`),
 *   continuous `stderr` draining, and `EPIPE`-safe pipe handlers.
 * - Enforces symlink-safe `evaluateStudioFileWritePolicy` and rewrites allowed
 *   write targets in `updatedInput` to their verified canonical path.
 * - Prompts for `WebFetch`/`WebSearch` in `supervised` and `allow_edits` modes.
 */

export type ClaudeQueryRunner = (params: {
  readonly prompt: string;
  readonly options: ClaudeSdkOptions;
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

const allowedSdkInternalEnvKeys: ReadonlyArray<string> = [
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SDK_READS_SESSION_STATE",
];

const readOnlyLocalToolNames: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
]);

const pathCheckedReadTools: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS"]);
const fileCreateOrWriteTools: ReadonlySet<string> = new Set(["Write", "NotebookEdit"]);
const fileEditTools: ReadonlySet<string> = new Set(["Edit", "MultiEdit"]);
const pathInputKeys: ReadonlyArray<string> = [
  "file_path",
  "path",
  "notebook_path",
  "target_file",
  "filename",
];

const extractTargetPathField = (
  toolInput: Record<string, unknown>,
): { readonly key: string; readonly value: string } | null => {
  for (const key of pathInputKeys) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return { key, value: val };
    }
  }
  return null;
};

const approvalKindForTool = (toolName: string): StudioApprovalKind => {
  if (toolName === "Bash" || toolName === "Shell") {
    return "command";
  }
  if (fileCreateOrWriteTools.has(toolName) || fileEditTools.has(toolName)) {
    return "file_write";
  }
  if (toolName.startsWith("Web")) {
    return "network";
  }
  if (toolName.startsWith("mcp__")) {
    return "tool";
  }
  return "other";
};

const activityKindForTool = (toolName: string): StudioActivityKind => {
  if (toolName === "Bash" || toolName === "Shell") {
    return "command";
  }
  if (
    toolName === "Read" ||
    toolName === "LS" ||
    fileCreateOrWriteTools.has(toolName) ||
    fileEditTools.has(toolName)
  ) {
    return "file";
  }
  if (toolName === "Glob" || toolName === "Grep") {
    return "search";
  }
  if (toolName === "WebSearch" || toolName === "WebFetch") {
    return "web";
  }
  return "tool";
};

const summarizeToolRequest = (
  toolName: string,
  toolInput: Record<string, unknown>,
  targetPath: string | null,
): { readonly title: string; readonly plainSummary: string } => {
  if (toolName === "Bash" || toolName === "Shell") {
    const command = typeof toolInput.command === "string" ? toolInput.command.slice(0, 140) : "";
    return {
      title: "Run terminal command",
      plainSummary:
        command.length > 0
          ? `Claude wants to run: ${command}`
          : "Claude wants to run a terminal command.",
    };
  }
  if (fileCreateOrWriteTools.has(toolName) || fileEditTools.has(toolName)) {
    return {
      title: clampStudioTitle(targetPath !== null ? `Edit ${targetPath}` : "", "Modify a file"),
      plainSummary:
        targetPath !== null
          ? `Claude wants to write changes to ${targetPath}.`
          : "Claude wants to write changes to a file.",
    };
  }
  if (toolName === "WebFetch" || toolName === "WebSearch") {
    const target =
      typeof toolInput.url === "string"
        ? toolInput.url.slice(0, 140)
        : typeof toolInput.query === "string"
          ? toolInput.query.slice(0, 140)
          : "";
    return {
      title: clampStudioTitle(
        toolName === "WebFetch" ? "Fetch web page" : "Search the web",
        toolName,
      ),
      plainSummary:
        target.length > 0
          ? `Claude wants network access for ${toolName}: ${target}`
          : `Claude wants network access to use ${toolName}.`,
    };
  }
  return {
    title: clampStudioTitle(`Use ${toolName}`, "Use tool"),
    plainSummary: `Claude wants permission to use ${toolName}.`,
  };
};

const toNodeSignal = (signal: string | null): NodeJS.Signals | null => {
  switch (signal) {
    case "SIGTERM":
    case "SIGKILL":
    case "SIGINT":
    case "SIGHUP":
    case "SIGABRT":
    case "SIGQUIT":
      return signal;
    default:
      return null;
  }
};

const buildClaudeChildEnv = (
  configDir: string | null,
  sdkEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const extraEnv: Record<string, string | undefined> = {};
  if (sdkEnv !== undefined) {
    for (const key of allowedSdkInternalEnvKeys) {
      if (sdkEnv[key] !== undefined) {
        extraEnv[key] = sdkEnv[key];
      }
    }
  }
  return buildProviderChildEnv({
    provider: "claude-code",
    configDir,
    extraEnv,
  });
};

/**
 * Synchronous `SpawnedProcess` proxy bridging the SDK's `spawnClaudeCodeProcess`
 * callback to `ProcessHost.spawnTracked` (preserving `ChildRegisteredAck` gating,
 * detached PGID tracking, stderr draining, and non-re-entrant abort cleanup).
 */
const createTrackedSdkProcessProxy = (
  input: AdapterRunInput,
  spawnOptions: SpawnOptions,
  configDir: string | null,
): SpawnedProcess => {
  const emitter = new EventEmitter();
  const stdinProxy = new PassThrough();
  const stdoutProxy = new PassThrough();
  stdinProxy.on("error", () => undefined);
  stdoutProxy.on("error", () => undefined);

  let killed = false;
  let exited = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let pendingKillSignal: NodeJS.Signals | undefined;
  let spawnedPgid: number | undefined;
  let realChildKill: ((signal: NodeJS.Signals) => boolean) | undefined;

  const terminateSpawnedPgid = () => {
    if (spawnedPgid !== undefined) {
      void Effect.runPromise(input.processHost.terminateChild(spawnedPgid, 1_500)).catch(
        () => undefined,
      );
    }
  };

  if (spawnOptions.signal.aborted || input.abortSignal.aborted) {
    killed = true;
    exitCode = 1;
    stdinProxy.destroy();
    stdoutProxy.end();
    queueMicrotask(() => {
      emitter.emit("exit", 1, "SIGTERM");
    });
    return {
      stdin: stdinProxy,
      stdout: stdoutProxy,
      get killed() {
        return killed;
      },
      get exitCode() {
        return exitCode;
      },
      get signalCode() {
        return signalCode;
      },
      kill: () => true,
      on: (event, listener) => {
        emitter.on(event, listener);
      },
      once: (event, listener) => {
        emitter.once(event, listener);
      },
      off: (event, listener) => {
        emitter.off(event, listener);
      },
    };
  }

  const spawnEnv = buildClaudeChildEnv(configDir, spawnOptions.env);

  const onAbort = () => {
    killed = true;
    stdinProxy.destroy();
    terminateSpawnedPgid();
  };
  spawnOptions.signal.addEventListener("abort", onAbort, { once: true });

  void Effect.runPromise(
    input.processHost.spawnTracked({
      runId: input.runId,
      command: spawnOptions.command,
      args: spawnOptions.args,
      cwd: spawnOptions.cwd ?? input.workDir,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      onExit: (info) => {
        spawnOptions.signal.removeEventListener("abort", onAbort);
        exited = true;
        exitCode = info.exitCode;
        signalCode = toNodeSignal(info.signal);
        stdinProxy.unpipe();
        stdinProxy.destroy();
        // Do NOT call `stdoutProxy.end()` here: `child.stdout.pipe(stdoutProxy)` ends
        // `stdoutProxy` naturally at EOF so buffered trailing JSON frames are never truncated.
        emitter.emit("exit", exitCode, signalCode);
      },
    }),
  )
    .then(({ child, pgid }) => {
      spawnedPgid = pgid;
      realChildKill = (sig) => child.kill(sig);

      // Drain stderr continuously to prevent 64 KiB OS pipe-buffer deadlocks.
      if (child.stderr !== null) {
        child.stderr.on("error", () => undefined);
        child.stderr.resume();
      }
      if (child.stdin !== null) {
        child.stdin.on("error", () => undefined);
        if (!killed && !exited) {
          stdinProxy.pipe(child.stdin);
        }
      }
      if (child.stdout !== null) {
        child.stdout.on("error", () => undefined);
        if (child.stdout.readableEnded) {
          stdoutProxy.end();
        } else {
          child.stdout.pipe(stdoutProxy);
        }
      } else {
        stdoutProxy.end();
      }

      if (pendingKillSignal !== undefined) {
        child.kill(pendingKillSignal);
      } else if (killed) {
        terminateSpawnedPgid();
      }
    })
    .catch((error) => {
      spawnOptions.signal.removeEventListener("abort", onAbort);
      exitCode = 1;
      stdinProxy.destroy();
      stdoutProxy.end();
      const err = error instanceof Error ? error : new Error("claude_spawn_failed");
      if (emitter.listenerCount("error") > 0) {
        emitter.emit("error", err);
      }
      emitter.emit("exit", 1, null);
    });

  return {
    stdin: stdinProxy,
    stdout: stdoutProxy,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill: (signal: NodeJS.Signals) => {
      killed = true;
      if (realChildKill !== undefined) {
        return realChildKill(signal);
      }
      pendingKillSignal = signal;
      return true;
    },
    on: (event, listener) => {
      emitter.on(event, listener);
    },
    once: (event, listener) => {
      emitter.once(event, listener);
    },
    off: (event, listener) => {
      emitter.off(event, listener);
    },
  };
};

const raceWithAbort = async <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> => {
  if (signal.aborted) {
    return { aborted: true };
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ aborted: false as const, value })),
      new Promise<{ readonly aborted: true }>((resolve) => {
        onAbort = () => resolve({ aborted: true });
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
};

const evaluateClaudeToolPermission = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  signal: AbortSignal,
): Promise<PermissionResult> => {
  if (signal.aborted || input.abortSignal.aborted) {
    return { behavior: "deny", message: "Run was cancelled.", interrupt: true };
  }

  const mode = input.target.options.permissionMode;
  const targetField = extractTargetPathField(toolInput);
  const targetPath = targetField?.value ?? null;
  const isWriteTool = fileCreateOrWriteTools.has(toolName) || fileEditTools.has(toolName);

  if (isWriteTool && targetField !== null) {
    const policy = evaluateStudioFileWritePolicy({
      workDir: input.workDir,
      inputsDir: input.inputsDir,
      targetPath: targetField.value,
      mode,
      allowCreateInSupervised: fileCreateOrWriteTools.has(toolName),
    });
    if (policy.decision === "deny") {
      return {
        behavior: "deny",
        message: `Refused write (${policy.reason}).`,
      };
    }
    const canonicalInput: Record<string, unknown> = {
      ...toolInput,
      [targetField.key]: policy.canonicalTarget,
    };
    if (policy.decision === "allow") {
      return { behavior: "allow", updatedInput: canonicalInput };
    }
    // `policy.decision === "prompt"` falls through to interactive approval with canonical path.
    return requestInteractiveClaudeApproval(
      input,
      toolName,
      canonicalInput,
      policy.canonicalTarget,
      signal,
    );
  }

  if (readOnlyLocalToolNames.has(toolName)) {
    if (targetPath !== null && pathCheckedReadTools.has(toolName)) {
      const inWork = isPathWithinRoot(input.workDir, targetPath, input.workDir);
      const inInputs =
        input.inputsDir !== null && isPathWithinRoot(input.inputsDir, targetPath, input.workDir);
      if (inWork || inInputs || mode === "full_access") {
        return { behavior: "allow", updatedInput: toolInput };
      }
      // Reads outside chat workspace prompt the user.
    } else {
      return { behavior: "allow", updatedInput: toolInput };
    }
  }

  if (mode === "full_access" && toolName !== "AskUserQuestion") {
    return { behavior: "allow", updatedInput: toolInput };
  }

  return requestInteractiveClaudeApproval(input, toolName, toolInput, targetPath, signal);
};

const requestInteractiveClaudeApproval = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  targetPath: string | null,
  signal: AbortSignal,
): Promise<PermissionResult> => {
  const summary = summarizeToolRequest(toolName, toolInput, targetPath);
  const approvalId = randomUUID();
  try {
    const raced = await raceWithAbort(
      input.emitter.requestApproval({
        approvalId,
        kind: approvalKindForTool(toolName),
        title: summary.title,
        plainSummary: summary.plainSummary,
        technicalDetails: { toolName, input: toolInput },
        targetPath,
      }),
      signal,
    );
    input.emitter.emitApprovalSettled(approvalId);
    if (raced.aborted || input.abortSignal.aborted) {
      return { behavior: "deny", message: "Run was cancelled.", interrupt: true };
    }
    if (raced.value.decision === "approved") {
      return { behavior: "allow", updatedInput: toolInput };
    }
    return {
      behavior: "deny",
      message:
        raced.value.decisionNote !== null && raced.value.decisionNote.trim().length > 0
          ? raced.value.decisionNote
          : "User declined permission.",
    };
  } catch {
    input.emitter.emitApprovalSettled(approvalId);
    return { behavior: "deny", message: "Run was cancelled.", interrupt: true };
  }
};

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
  return /no conversation found|session\b[^\n]*\bnot found|could not (?:find|resume) (?:conversation|session)|invalid session|unknown session|failed to resume/i.test(
    message,
  );
};

export const makeClaudeCodeAdapter = (options: ClaudeCodeAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const queryRunner = options.queryRunner ?? defaultQueryRunner;
  const prober = createCapabilityProber({
    provider: "claude-code",
    configDir: options.configDir ?? null,
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  return {
    kind: "local_cli",
    provider: "claude-code",

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "claude-code", configDir },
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
          errorMessage: capability.detail ?? "Claude Code CLI is not ready.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const configDir = capability.configDir;
      const sdkAbort = new AbortController();
      let cancelRequested = false;
      let activeQuery:
        { readonly interrupt?: () => Promise<unknown>; readonly close?: () => void } | undefined;

      const cancel = async () => {
        if (cancelRequested) {
          return;
        }
        cancelRequested = true;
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

        const runAttempt = async (
          resumeSessionRef: string | null,
          promptText: string,
          attemptProviderSessionId: string,
        ): Promise<"done" | "retry_fresh"> => {
          let emittedDeltaThisTurn = false;
          let emittedSessionRef: string | null = null;
          let sessionBindingSuppressed = false;
          let retryFresh = false;
          const streamTracker = createClaudeAttemptStreamTracker({
            emitTextDelta: (delta) => input.emitter.emitTextDelta(delta),
            emitActivity: (item) => input.emitter.emitActivity(item),
          });

          try {
            // Hold the credential read lock only during setup/spawn handshake, never across
            // multi-minute streaming or interactive approval waits.
            const setup = await credentialLock.withReadLock(
              { provider: "claude-code", configDir },
              async (gen) => {
                if (cancelRequested || input.abortSignal.aborted) {
                  return null;
                }
                if (!startedEmitted) {
                  startedEmitted = true;
                  input.emitter.emitStarted();
                }

                const canUseTool: CanUseTool = (toolName, toolInput, toolOptions) =>
                  evaluateClaudeToolPermission(input, toolName, toolInput, toolOptions.signal);

                const effort = mapReasoningEffort(input.target.options.reasoningEffort);
                const sdkOptions: ClaudeSdkOptions = {
                  abortController: sdkAbort,
                  cwd: input.workDir,
                  env: buildClaudeChildEnv(configDir),
                  model: input.target.model,
                  pathToClaudeCodeExecutable: binaryPath,
                  permissionMode: "default",
                  includePartialMessages: true,
                  persistSession: true,
                  canUseTool,
                  spawnClaudeCodeProcess: (spawnOpts) =>
                    createTrackedSdkProcessProxy(input, spawnOpts, configDir),
                  ...(effort !== undefined ? { effort } : {}),
                  ...(resumeSessionRef !== null ? { resume: resumeSessionRef } : {}),
                };

                const stream = queryRunner({ prompt: promptText, options: sdkOptions });
                activeQuery = stream;
                return { stream, gen };
              },
            );

            if (setup === null || cancelRequested || sdkAbort.signal.aborted) {
              emitTerminalOnce({ status: "cancelled" });
              return "done";
            }

            for await (const rawMessage of setup.stream) {
              if (cancelRequested || sdkAbort.signal.aborted) {
                break;
              }
              if (!isRecord(rawMessage)) {
                continue;
              }

              const isErrorResultMessage =
                rawMessage.type === "result" &&
                (rawMessage.is_error === true || rawMessage.subtype !== "success");

              if (
                !isErrorResultMessage &&
                !sessionBindingSuppressed &&
                typeof rawMessage.session_id === "string" &&
                rawMessage.session_id.length > 0 &&
                rawMessage.session_id !== emittedSessionRef
              ) {
                const incomingSessionId = rawMessage.session_id;
                // Re-check credential generation under a brief read lock so a delayed
                // first message can never resurrect a session retired after `queryRunner` returned.
                await credentialLock.withReadLock(
                  { provider: "claude-code", configDir },
                  async (currentGen) => {
                    if (currentGen !== setup.gen) {
                      sessionBindingSuppressed = true;
                      return;
                    }
                    if (cancelRequested || sdkAbort.signal.aborted) {
                      return;
                    }
                    emittedSessionRef = incomingSessionId;
                    input.emitter.emitProviderSessionBound({
                      providerSessionId: attemptProviderSessionId,
                      nativeSessionRef: incomingSessionId,
                      configDir,
                      credentialGeneration: setup.gen,
                    });
                  },
                );
                if (cancelRequested || sdkAbort.signal.aborted) {
                  break;
                }
              }

              if (rawMessage.type === "stream_event") {
                const event = rawMessage.event;
                if (
                  isRecord(event) &&
                  event.type === "content_block_delta" &&
                  isRecord(event.delta) &&
                  event.delta.type === "text_delta" &&
                  typeof event.delta.text === "string" &&
                  event.delta.text.length > 0
                ) {
                  emittedDeltaThisTurn = true;
                  emittedAnyOutput = true;
                  streamTracker.emitText(event.delta.text);
                }
              } else if (rawMessage.type === "assistant") {
                const content = isRecord(rawMessage.message)
                  ? rawMessage.message.content
                  : undefined;
                if (Array.isArray(content)) {
                  for (const block of content) {
                    if (!isRecord(block)) {
                      continue;
                    }
                    if (
                      block.type === "text" &&
                      typeof block.text === "string" &&
                      block.text.length > 0 &&
                      !emittedDeltaThisTurn
                    ) {
                      emittedAnyOutput = true;
                      streamTracker.emitText(block.text);
                    } else if (block.type === "tool_use" && typeof block.name === "string") {
                      emittedAnyOutput = true;
                      const plan = extractClaudePlanFromToolUse(
                        block.name,
                        block.input,
                        currentPlanSteps,
                      );
                      if (plan !== null) {
                        currentPlanSteps = plan.steps;
                        streamTracker.markTurnBoundary();
                        input.emitter.emitPlan(plan);
                      } else {
                        const targetPath = isRecord(block.input)
                          ? (extractTargetPathField(block.input)?.value ?? null)
                          : null;
                        const backgrounded =
                          isRecord(block.input) && block.input.run_in_background === true;
                        streamTracker.recordToolUse({
                          id: clampStudioId(block.id),
                          kind: activityKindForTool(block.name),
                          title: clampStudioTitle(
                            targetPath !== null ? `${block.name} ${targetPath}` : block.name,
                            "Tool call",
                          ),
                          backgrounded,
                        });
                      }
                    }
                  }
                }
                emittedDeltaThisTurn = false;
              } else if (rawMessage.type === "user") {
                const content = isRecord(rawMessage.message)
                  ? rawMessage.message.content
                  : undefined;
                if (Array.isArray(content)) {
                  for (const block of content) {
                    if (
                      isRecord(block) &&
                      block.type === "tool_result" &&
                      typeof block.tool_use_id === "string" &&
                      block.tool_use_id.length > 0
                    ) {
                      streamTracker.recordToolResult(block.tool_use_id, block.is_error === true);
                    }
                  }
                }
              } else if (rawMessage.type === "system") {
                const subtype = rawMessage.subtype;
                if (subtype === "task_started" && typeof rawMessage.task_id === "string") {
                  streamTracker.recordTaskStarted({
                    taskId: rawMessage.task_id,
                    toolUseId:
                      typeof rawMessage.tool_use_id === "string" ? rawMessage.tool_use_id : null,
                    description:
                      typeof rawMessage.description === "string" ? rawMessage.description : "",
                    isBackgrounded: rawMessage.is_backgrounded === true,
                    ambient: rawMessage.ambient === true,
                  });
                } else if (
                  subtype === "task_updated" &&
                  typeof rawMessage.task_id === "string" &&
                  isRecord(rawMessage.patch)
                ) {
                  streamTracker.recordTaskUpdated({
                    taskId: rawMessage.task_id,
                    isBackgrounded: rawMessage.patch.is_backgrounded === true,
                    status:
                      typeof rawMessage.patch.status === "string" ? rawMessage.patch.status : null,
                  });
                } else if (
                  subtype === "task_notification" &&
                  typeof rawMessage.task_id === "string"
                ) {
                  streamTracker.recordTaskNotification({
                    taskId: rawMessage.task_id,
                    toolUseId:
                      typeof rawMessage.tool_use_id === "string" ? rawMessage.tool_use_id : null,
                    status: typeof rawMessage.status === "string" ? rawMessage.status : "completed",
                  });
                }
              } else if (rawMessage.type === "tool_progress") {
                emittedAnyOutput = true;
                const toolName =
                  typeof rawMessage.tool_name === "string" && rawMessage.tool_name.trim().length > 0
                    ? rawMessage.tool_name.trim()
                    : "Tool";
                streamTracker.recordToolProgress({
                  id: clampStudioId(rawMessage.tool_use_id),
                  kind: activityKindForTool(toolName),
                  title: clampStudioTitle(toolName, "Tool"),
                });
              } else if (rawMessage.type === "result") {
                const subtype =
                  typeof rawMessage.subtype === "string" ? rawMessage.subtype : "error";
                const isError = rawMessage.is_error === true;
                if (subtype === "success" && !isError) {
                  // Do not emit RunTerminal yet: Claude Code may keep the stream open for
                  // in-flight background tasks (e.g. `Bash` with `run_in_background`) and
                  // stream a follow-up reply once they notify. `for await` ends as soon as
                  // the SDK's session reaches `idle` and closes the stream.
                  emittedDeltaThisTurn = false;
                  streamTracker.markTurnBoundary();
                } else {
                  const errMessage =
                    Array.isArray(rawMessage.errors) && rawMessage.errors.length > 0
                      ? String(rawMessage.errors[0])
                      : typeof rawMessage.result === "string" && rawMessage.result.trim().length > 0
                        ? rawMessage.result.trim()
                        : `Claude Code ended with ${subtype}.`;
                  if (
                    resumeSessionRef !== null &&
                    !emittedAnyOutput &&
                    !cancelRequested &&
                    !sdkAbort.signal.aborted &&
                    isClaudeResumeSessionMissingError(errMessage)
                  ) {
                    retryFresh = true;
                    break;
                  }
                  const cancelled = cancelRequested || sdkAbort.signal.aborted;
                  if (!cancelled) {
                    streamTracker.finalizeRunningActivities("failed");
                  }
                  emitTerminalOnce({
                    status: cancelled ? "cancelled" : "failed",
                    errorCode: isError && subtype === "success" ? "claude_result_error" : subtype,
                    errorMessage: errMessage,
                  });
                  break;
                }
              }
            }

            if (retryFresh) {
              return cancelRequested || sdkAbort.signal.aborted ? "done" : "retry_fresh";
            }
            if (cancelRequested || sdkAbort.signal.aborted) {
              emitTerminalOnce({ status: "cancelled" });
            } else {
              streamTracker.finalizeRunningActivities("completed");
              emitTerminalOnce({ status: "completed" });
            }
            return "done";
          } catch (error) {
            if (retryFresh && !cancelRequested && !sdkAbort.signal.aborted) {
              return "retry_fresh";
            }
            const errMessage =
              error instanceof Error ? error.message : "Claude Code execution failed.";
            if (
              resumeSessionRef !== null &&
              !emittedAnyOutput &&
              !cancelRequested &&
              !sdkAbort.signal.aborted &&
              isClaudeResumeSessionMissingError(errMessage)
            ) {
              return "retry_fresh";
            }
            if (cancelRequested || sdkAbort.signal.aborted) {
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
            if (cancelRequested || sdkAbort.signal.aborted) {
              emitTerminalOnce({ status: "cancelled" });
            } else {
              // Mint a fresh `providerSessionId` on fresh retry so a failed/cancelled retry
              // never overwrites the old session row with an empty native session.
              await runAttempt(null, resolveEffectivePrompt(input, true), randomUUID());
            }
          } else if (!terminalEmitted && (cancelRequested || sdkAbort.signal.aborted)) {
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
