import type {
  McpServerProvenance,
  PermissionResult,
  SandboxSettings,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { type StudioApprovalKind, type StudioPermissionMode, zekeAskUserTool } from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  studioProviderPermissionModes,
} from "@zeke/shared/studioState";
import { Effect } from "effect";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import {
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
  filterVerifiedExtraWritableRoots,
  isProtectedStudioWritePath,
  isReadableStudioPath,
  type StudioWriteRoots,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  canonicalizePathWithMissingTail,
  isPathWithinRoot,
  isWithinDirectoryCaseInsensitive,
} from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { gitFoldersOf } from "../../studio/gitFolders.ts";
import { killProcessGroup } from "../ProcessHost.ts";
import { buildSanitizedChildEnv } from "../pathResolver.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";
import {
  clampStudioTitle,
  gitFolderQuestion,
  type InFullAccess,
  refusedByZekeNote,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import {
  isStudioMcpToolOf,
  isStudioToolOf,
  studioDocumentMcpServerName,
} from "./documentOpsTools.ts";
import {
  claudeFileCreateOrWriteTools,
  claudeFileEditTools,
  extractClaudePathFields,
} from "./claudeStreamHelpers.ts";
import {
  evaluateShellCommandPolicy,
  isTraversalOrAbsoluteGlobPattern,
} from "./shellCommandPolicy.ts";

/**
 * Permission mediation (`canUseTool`) and tracked OS process proxy
 * (`spawnClaudeCodeProcess`) for `claudeCodeAdapter.ts`.
 *
 * Security invariants:
 * - Delegates ALL file-write containment and protected-root checks to Stage A's
 *   canonical `evaluateStudioFileWritePolicy` with `protectedRoots` and
 *   `canEnforceNewFileOnly: false` (Claude Code's `Write` tool cannot enforce
 *   atomic `O_CREAT | O_EXCL` without TOCTOU).
 * - Resolves each tool's authoritative path key AND validates every auxiliary
 *   path-like key (rejecting conflicting write targets and `Glob` traversal
 *   patterns) before rewriting approved inputs to canonical paths.
 * - Routes every spawned child process through `ProcessHost.spawnTracked` so
 *   PGID registration, `ChildRegisteredAck` gating, stderr draining, and
 *   deterministic process-group reaping apply identically on cancel/quit/crash.
 */

const allowedSdkInternalEnvKeys: ReadonlyArray<string> = [
  "CLAUDE_AGENT_SDK_VERSION",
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
const directorySearchReadTools: ReadonlySet<string> = new Set(["Glob", "Grep", "LS"]);

const approvalKindForTool = (toolName: string): StudioApprovalKind => {
  if (toolName === "Bash" || toolName === "Shell") {
    return "command";
  }
  if (claudeFileCreateOrWriteTools.has(toolName) || claudeFileEditTools.has(toolName)) {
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

const summarizeToolRequest = (
  toolName: string,
  toolInput: Record<string, unknown>,
  targetPath: string | null,
  runsUnsandboxed = false,
  commandTextOverride?: string,
): { readonly title: string; readonly plainSummary: string } => {
  if (toolName === "Bash" || toolName === "Shell") {
    const rawCommand =
      commandTextOverride !== undefined && commandTextOverride.length > 0
        ? commandTextOverride
        : typeof toolInput.command === "string"
          ? toolInput.command
          : "";
    const command = rawCommand.slice(0, 140);
    if (runsUnsandboxed) {
      return {
        title: "Run unsandboxed command",
        plainSummary:
          command.length > 0
            ? `Claude wants to run this command outside the sandbox (with your user permissions): ${command}`
            : "Claude wants to run a terminal command outside the sandbox (with your user permissions).",
      };
    }
    return {
      title: "Run terminal command",
      plainSummary:
        command.length > 0
          ? `Claude wants to run: ${command}`
          : "Claude wants to run a terminal command.",
    };
  }
  if (claudeFileCreateOrWriteTools.has(toolName) || claudeFileEditTools.has(toolName)) {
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

const posixSignals: ReadonlyArray<NodeJS.Signals> = [
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGILL",
  "SIGTRAP",
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGKILL",
  "SIGUSR1",
  "SIGSEGV",
  "SIGUSR2",
  "SIGPIPE",
  "SIGALRM",
  "SIGTERM",
  "SIGCHLD",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGVTALRM",
  "SIGPROF",
  "SIGWINCH",
  "SIGIO",
  "SIGSYS",
];

const posixSignalMap: ReadonlyMap<string, NodeJS.Signals> = new Map(
  posixSignals.map((sig) => [sig, sig]),
);

const toNodeSignal = (signal: string | null): NodeJS.Signals | null =>
  signal !== null ? (posixSignalMap.get(signal) ?? null) : null;

const extractAllowedSdkExtraEnv = (
  configDir: string | null,
  sdkEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> => {
  // The SDK's env starts from the one `buildClaudeChildEnv` gave it, so it already
  // holds the user's own Claude auth variables when there is one.
  const extraEnv: Record<string, string | undefined> = pickProviderEnv(
    "claude-code",
    sdkEnv ?? process.env,
  );
  if (sdkEnv !== undefined) {
    for (const key of allowedSdkInternalEnvKeys) {
      if (sdkEnv[key] !== undefined) {
        extraEnv[key] = sdkEnv[key];
      }
    }
  }
  const effectiveConfigDir = resolveConfigDir(configDir, process.env.CLAUDE_CONFIG_DIR);
  if (effectiveConfigDir !== null) {
    extraEnv.CLAUDE_CONFIG_DIR = effectiveConfigDir;
  }
  return extraEnv;
};

export const buildClaudeChildEnv = (
  configDir: string | null,
  sdkEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  buildSanitizedChildEnv({ extraEnv: extractAllowedSdkExtraEnv(configDir, sdkEnv) });

/**
 * Builds OS-level sandbox settings for Claude Code command execution (`Bash` / `Shell`).
 *
 * Security invariants:
 * - In `full_access`, returns `undefined` so commands run unsandboxed with the user's
 *   normal local permissions (`canUseTool` still enforces protected roots
 *   for commands and edits, and read-only roots for edits).
 * - In `supervised` and `allow_edits` (whenever protected or read-only roots are active),
 *   `enabled: true` + `failIfUnavailable: true` enforces OS-level default-deny-write
 *   outside `cwd` (`workDir`), `autoAllowBashIfSandboxed: false` keeps `canUseTool`
 *   approval gates active, `network.allowLocalBinding: true` lets local dev servers bind
 *   loopback ports, and `allowUnsandboxedCommands: true` allows Claude to request
 *   user-approved one-shot `dangerouslyDisableSandbox: true` escalation when a command
 *   needs unsandboxed execution (still hard-denying protected & read-only roots).
 * - `filesystem.denyWrite` explicitly locks non-ancestor protected roots (such as
 *   `library/`, `imports/`, and `storeDir`) using both raw and canonical paths;
 *   ancestors of `workDir` (such as `studioRoot`) are omitted because `denyWrite`
 *   overrides `allowWrite`, while default-deny-write keeps every sibling path locked.
 * - `filesystem.allowWrite` adds only a linked worktree's Git common dir (so `git
 *   commit` works) and never a protected root or a folder holding one.
 */
export const buildClaudeSandboxSettings = (
  mode: StudioPermissionMode,
  workDir: string,
  protectedRoots: ReadonlyArray<string>,
  roots: Pick<StudioWriteRoots, "extraWritableRoots" | "readOnlyRoots"> = {},
): SandboxSettings | undefined => {
  const effectiveMode = clampPermissionModeToSupported(
    mode,
    studioProviderPermissionModes["claude-code"],
  );
  if (effectiveMode === "full_access") {
    return undefined;
  }
  const hasProtected = protectedRoots.some((root) => root.trim().length > 0);
  const hasReadOnly = (roots.readOnlyRoots ?? []).some((root) => root.trim().length > 0);
  if (!hasProtected && !hasReadOnly) {
    return undefined;
  }
  const canonicalWorkDir =
    canonicalizePathWithMissingTail(path.resolve(workDir)) ?? path.resolve(workDir);
  const allowWrite = Array.from(
    filterVerifiedExtraWritableRoots(canonicalWorkDir, {
      protectedRoots,
      readOnlyRoots: roots.readOnlyRoots ?? null,
      extraWritableRoots: roots.extraWritableRoots ?? null,
    }),
  );
  const denyWrite = new Set<string>();
  const addDenied = (raw: string): void => {
    const resolved = path.resolve(raw);
    denyWrite.add(resolved);
    const canonical = canonicalizePathWithMissingTail(resolved);
    if (canonical !== null) {
      denyWrite.add(canonical);
    }
  };
  for (const rawRoot of roots.readOnlyRoots ?? []) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const canonicalRoot = canonicalizePathWithMissingTail(path.resolve(trimmed));
    // Omit only read-only ancestors of `workDir` or of a verified extraWritableRoot
    // (such as a repo root holding its own `.git` common dir) because `denyWrite`
    // overrides `allowWrite`; every other read-only root is explicitly denied.
    if (
      isPathWithinRoot(trimmed, workDir) ||
      (canonicalRoot !== null &&
        allowWrite.some((extra) => isWithinDirectoryCaseInsensitive(canonicalRoot, extra)))
    ) {
      continue;
    }
    addDenied(trimmed);
  }
  for (const rawRoot of protectedRoots) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (isPathWithinRoot(trimmed, workDir)) {
      continue;
    }
    addDenied(trimmed);
  }
  const denyWriteList = Array.from(denyWrite);
  const filesystem = {
    ...(allowWrite.length > 0 ? { allowWrite } : {}),
    ...(denyWriteList.length > 0 ? { denyWrite: denyWriteList } : {}),
  };
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: true,
    network: { allowLocalBinding: true },
    ...(Object.keys(filesystem).length > 0 ? { filesystem } : {}),
  };
};

/**
 * What holds a run that may only read to it, on top of the runner denying every approval.
 * Its tools read, but for Bash, where Claude Code runs commands it knows only read (such
 * as `git diff`) without asking: the sandbox may write nowhere in the folder, and there
 * is no leaving it. Of its own accord it lets a linked worktree write in the Git folder of
 * the main checkout, so that is denied by name too. With no settings read from the folder or the person (`settingSources`,
 * `strictMcpConfig`), no hook, rule or MCP server of theirs loads. Checked against Claude
 * Code 2.1.358 (`readOnlyAgents.ts`).
 */
export const readOnlyClaudeOptions = (
  input: Pick<AdapterRunInput, "workDir" | "protectedRoots" | "readOnlyRoots">,
): { readonly tools: Array<string>; readonly sandbox: SandboxSettings } => {
  const workDir = path.resolve(input.workDir);
  const canonicalWorkDir = canonicalizePathWithMissingTail(workDir) ?? workDir;
  const usual = buildClaudeSandboxSettings("supervised", input.workDir, input.protectedRoots, {
    readOnlyRoots: input.readOnlyRoots ?? [],
  });
  return {
    tools: ["Read", "Glob", "Grep", "Bash"],
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyWrite: [
          ...new Set([
            workDir,
            canonicalWorkDir,
            ...gitFoldersOf(canonicalWorkDir),
            ...(usual?.filesystem?.denyWrite ?? []),
          ]),
        ],
      },
    },
  };
};

/** Whether SDK input holds more than its own set-up requests: the prompt is what it sends besides them. */
const isBeyondSetup = (input: string): boolean =>
  input.split("\n").some((line) => line.trim().length > 0 && !line.includes('"type":"control_re'));

/**
 * Synchronous `SpawnedProcess` proxy bridging the SDK's `spawnClaudeCodeProcess`
 * callback to `ProcessHost.spawnTracked` (preserving `ChildRegisteredAck` gating,
 * detached PGID tracking, stderr draining, fast-exit stdout preservation, and
 * non-re-entrant abort cleanup).
 */
export const createTrackedSdkProcessProxy = (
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
  let exitEmitted = false;
  let stdoutWired = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let pendingExit:
    { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  let pendingKillSignal: NodeJS.Signals | undefined;
  let spawnedPgid: number | undefined;
  let realChildKill: ((signal: NodeJS.Signals) => boolean) | undefined;

  const emitExitOnce = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitEmitted) {
      return;
    }
    exitEmitted = true;
    emitter.emit("exit", code, signal);
  };

  const terminateSpawnedPgid = () => {
    if (spawnedPgid !== undefined) {
      void Effect.runPromise(input.processHost.terminateChild(spawnedPgid, 1_500)).catch(
        () => undefined,
      );
    }
  };

  const facade: SpawnedProcess = {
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
      if (exited) {
        return false;
      }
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

  if (spawnOptions.signal.aborted || input.abortSignal.aborted) {
    killed = true;
    exited = true;
    exitCode = null;
    signalCode = "SIGTERM";
    stdinProxy.destroy();
    stdoutProxy.end();
    queueMicrotask(() => {
      emitExitOnce(null, "SIGTERM");
    });
    return facade;
  }

  // Pass only allowlisted SDK plumbing, Claude's own auth variables, and
  // `CLAUDE_CONFIG_DIR` as `extraEnv`;
  // `ProcessHost.spawnTracked` runs `buildSanitizedChildEnv` once.
  const spawnExtraEnv = extractAllowedSdkExtraEnv(configDir, spawnOptions.env);

  const onAbort = () => {
    killed = true;
    stdinProxy.destroy();
    terminateSpawnedPgid();
  };
  spawnOptions.signal.addEventListener("abort", onAbort, { once: true });
  input.abortSignal.addEventListener("abort", onAbort, { once: true });

  void Effect.runPromise(
    input.processHost.spawnTracked({
      runId: input.runId,
      command: spawnOptions.command,
      args: spawnOptions.args,
      cwd: spawnOptions.cwd ?? input.workDir,
      env: spawnExtraEnv,
      stdio: ["pipe", "pipe", "pipe"],
      onSpawned: (child) => {
        // Attach stdout piping and stderr draining synchronously at spawn time so a
        // fast-exiting child never loses buffered stdout while awaiting `ChildRegisteredAck`.
        if (child.stderr !== null) {
          child.stderr.on("error", () => undefined);
          child.stderr.resume();
        }
        if (child.stdout !== null) {
          child.stdout.on("error", () => undefined);
          child.stdout.pipe(stdoutProxy);
        } else {
          stdoutProxy.end();
        }
        stdoutWired = true;
      },
      onExit: (info) => {
        spawnOptions.signal.removeEventListener("abort", onAbort);
        input.abortSignal.removeEventListener("abort", onAbort);
        exited = true;
        exitCode = info.exitCode;
        signalCode = toNodeSignal(info.signal);
        stdinProxy.unpipe();
        stdinProxy.destroy();
        if (!stdoutWired) {
          pendingExit = { code: exitCode, signal: signalCode };
          return;
        }
        emitExitOnce(exitCode, signalCode);
      },
    }),
  )
    .then(({ child, pgid }) => {
      spawnedPgid = pgid;
      realChildKill = (sig) => killProcessGroup(pgid, sig) || child.kill(sig);

      if (!stdoutWired) {
        if (child.stderr !== null) {
          child.stderr.on("error", () => undefined);
          child.stderr.resume();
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
        stdoutWired = true;
      }

      if (child.stdin !== null) {
        child.stdin.on("error", () => undefined);
        if (!killed && !exited) {
          // What the SDK wrote so far waited for the process, so this is when the prompt leaves.
          const watchForPrompt = (chunk: Buffer | string) => {
            if (isBeyondSetup(String(chunk))) {
              stdinProxy.off("data", watchForPrompt);
              input.emitter.emitPromptHandedOver();
            }
          };
          stdinProxy.on("data", watchForPrompt);
          stdinProxy.pipe(child.stdin);
        }
      }

      if (pendingExit !== undefined) {
        const deferred = pendingExit;
        pendingExit = undefined;
        emitExitOnce(deferred.code, deferred.signal);
      }

      if (pendingKillSignal !== undefined && !exited) {
        realChildKill(pendingKillSignal);
      } else if (killed && !exited) {
        terminateSpawnedPgid();
      }
    })
    .catch((error) => {
      spawnOptions.signal.removeEventListener("abort", onAbort);
      input.abortSignal.removeEventListener("abort", onAbort);
      exited = true;
      exitCode = 1;
      signalCode = null;
      stdinProxy.destroy();
      stdoutProxy.end();
      const err = error instanceof Error ? error : new Error("claude_spawn_failed");
      if (emitter.listenerCount("error") > 0) {
        emitter.emit("error", err);
      }
      emitExitOnce(1, null);
    });

  return facade;
};

const requestInteractiveClaudeApproval = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  targetPath: string | null,
  signal: AbortSignal,
  {
    inFullAccess,
    runsUnsandboxed = false,
    commandText,
    question,
  }: {
    readonly inFullAccess: InFullAccess;
    readonly runsUnsandboxed?: boolean;
    readonly commandText?: string;
    readonly question?: { readonly title: string; readonly plainSummary: string } | undefined;
  },
): Promise<PermissionResult> => {
  const summary =
    question ?? summarizeToolRequest(toolName, toolInput, targetPath, runsUnsandboxed, commandText);
  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: approvalKindForTool(toolName),
    title: summary.title,
    plainSummary: summary.plainSummary,
    technicalDetails: { toolName, input: toolInput },
    targetPath,
    inFullAccess,
  });
  if (mediated.outcome === "cancelled") {
    return { behavior: "deny", message: "Task was stopped.", interrupt: true };
  }
  if (mediated.outcome === "approved") {
    // Allow strictly this single tool call (never widen thread permission mode).
    return { behavior: "allow", updatedInput: toolInput };
  }
  return {
    behavior: "deny",
    message:
      mediated.decisionNote !== null && mediated.decisionNote.trim().length > 0
        ? mediated.decisionNote
        : "User declined permission.",
  };
};

/** Claude gives this check no code of its own, only these words. */
const isClaudeRemovalWarning = (reason: string): boolean =>
  /^Dangerous rm(?:dir)?\b|\bdangerous (?:rm operation|removal)s?\b/i.test(reason) ||
  reason === "This shell -c script runs rm and could not be checked";

export const evaluateClaudeToolPermission = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  signal: AbortSignal,
  mcpServer?: McpServerProvenance,
  /** Why Claude Code asks, in its own words. */
  decisionReason?: string,
): Promise<PermissionResult> => {
  if (signal.aborted || input.abortSignal.aborted) {
    return { behavior: "deny", message: "Task was stopped.", interrupt: true };
  }

  // Studio's in-process MCP tools (`strictMcpConfig: true`, `settingSources: []`) execute
  // strictly in Main: `studioDocumentOps` or the Zeke tool registry, each with its own rules.
  // Require affirmative SDK provenance (`mcpServer.source === "sdk"` and exact
  // server name); if an older CLI omits `mcpServer`, fail closed and route
  // through ordinary permission approval.
  const isVerifiedStudioMcp =
    isStudioMcpToolOf(input, toolName) &&
    mcpServer !== undefined &&
    mcpServer.source === "sdk" &&
    mcpServer.name === studioDocumentMcpServerName;
  if (isVerifiedStudioMcp) {
    return { behavior: "allow", updatedInput: toolInput };
  }
  if (toolName === "AskUserQuestion" && isStudioToolOf(input, zekeAskUserTool.name)) {
    // Studio can only allow or refuse this one, never give its answers.
    return {
      behavior: "deny",
      message: `Nobody can answer this here. Ask with ${zekeAskUserTool.name} instead.`,
    };
  }

  // Claude Code has no Studio-safe `auto`: anything it cannot enforce narrows
  // (so `auto` acts as `allow_edits`) instead of reaching the checks below.
  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes["claude-code"],
  );
  const pathFields = extractClaudePathFields(toolName, toolInput);
  const targetPath = pathFields.primary?.value ?? null;
  // Where Zeke can't tell that a path stays out of its protected folders.
  const askAboutUncheckedPath = (shownPath: string | null) =>
    requestInteractiveClaudeApproval(input, toolName, toolInput, shownPath, signal, {
      inFullAccess: "refuse",
    });
  const isWriteTool =
    claudeFileCreateOrWriteTools.has(toolName) || claudeFileEditTools.has(toolName);

  if (isWriteTool) {
    const allowCreateInSupervised = claudeFileCreateOrWriteTools.has(toolName);
    const evaluated: Array<{
      readonly key: string;
      readonly decision: "allow" | "prompt";
      readonly isInGitFolder: boolean;
      readonly canonicalTarget: string;
    }> = [];
    for (const field of pathFields.all) {
      const policy = evaluateStudioFileWritePolicy({
        workDir: input.workDir,
        targetPath: field.value,
        mode,
        ...writeRootsOf(input),
        allowCreateInSupervised,
        canEnforceNewFileOnly: false,
      });
      if (policy.decision === "deny") {
        // Refuse immediately if ANY present path field targets a protected root or invalid path.
        return {
          behavior: "deny",
          message: `Refused write (${policy.reason}).`,
        };
      }
      evaluated.push({
        key: field.key,
        decision: policy.decision,
        isInGitFolder:
          policy.decision === "prompt" && policy.reason === "git_folder_requires_approval",
        canonicalTarget: policy.canonicalTarget,
      });
    }

    if (pathFields.primary === null) {
      // Fail closed when a file-write tool omits its authoritative target path key.
      return askAboutUncheckedPath(null);
    }

    const primaryEval = evaluated.find((entry) => entry.key === pathFields.primary?.key);
    if (primaryEval === undefined) {
      return askAboutUncheckedPath(null);
    }

    // Reject multi-key path confusion where a write tool passes conflicting path fields.
    if (evaluated.some((entry) => entry.canonicalTarget !== primaryEval.canonicalTarget)) {
      return {
        behavior: "deny",
        message: "Refused write (conflicting_target_paths).",
      };
    }

    const canonicalInput: Record<string, unknown> = { ...toolInput };
    for (const entry of evaluated) {
      canonicalInput[entry.key] = entry.canonicalTarget;
    }

    if (primaryEval.decision === "allow") {
      return { behavior: "allow", updatedInput: canonicalInput };
    }
    return requestInteractiveClaudeApproval(
      input,
      toolName,
      canonicalInput,
      primaryEval.canonicalTarget,
      signal,
      {
        inFullAccess: "allow",
        question: primaryEval.isInGitFolder
          ? gitFolderQuestion("Claude", primaryEval.canonicalTarget)
          : undefined,
      },
    );
  }

  if (readOnlyLocalToolNames.has(toolName)) {
    if (pathCheckedReadTools.has(toolName)) {
      const hasDisallowedGlobPattern =
        toolName === "Glob" &&
        typeof toolInput.pattern === "string" &&
        isTraversalOrAbsoluteGlobPattern(toolInput.pattern);
      const isDirectorySearch = directorySearchReadTools.has(toolName);
      let enclosesProtectedRoot = false;
      // Hard-deny reading protected Studio folders (`library/`, `imports/`, `studio.sqlite`,
      // sibling chats) across ALL modes, including `full_access`.
      for (const field of pathFields.all) {
        if (!isReadableStudioPath(input, field.value)) {
          if (
            isProtectedStudioWritePath(
              input.workDir,
              field.value,
              input.protectedRoots,
              input.extraWritableRoots,
              input.readOnlyRoots,
            )
          ) {
            return {
              behavior: "deny",
              message: "Refused read inside protected Studio folder.",
            };
          }
          if (
            isDirectorySearch &&
            doesDirectoryGrantEncloseProtectedRoot(field.value, input.workDir, input.protectedRoots)
          ) {
            enclosesProtectedRoot = true;
          }
        }
      }
      const allPathsAllowed = pathFields.all.every((field) =>
        isReadableStudioPath(input, field.value),
      );
      if (
        !hasDisallowedGlobPattern &&
        !enclosesProtectedRoot &&
        (mode === "full_access" || allPathsAllowed)
      ) {
        return { behavior: "allow", updatedInput: toolInput };
      }
      // Reads/globs outside this conversation's workspace, traversal globs, or recursive
      // searches enclosing protected roots prompt, or are refused in `full_access`.
      return askAboutUncheckedPath(targetPath);
    }
    return { behavior: "allow", updatedInput: toolInput };
  }

  if (toolName === "Bash" || toolName === "Shell") {
    // Exclude Claude's human-readable `description` string so prose mentioning `~` or `..`
    // never false-positives as a shell path target, while preserving every executable field.
    const { description: _description, ...execInput } = toolInput;
    const commandToolCall: Record<string, unknown> = {
      title: toolName,
      rawInput: execInput,
    };
    const wantsUnsandboxed = toolInput.dangerouslyDisableSandbox === true;
    const sandboxEnforcesReadOnlyInputs =
      mode !== "full_access" &&
      !wantsUnsandboxed &&
      buildClaudeSandboxSettings(mode, input.workDir, input.protectedRoots, {
        extraWritableRoots: input.extraWritableRoots ?? [],
        readOnlyRoots: input.readOnlyRoots ?? [],
      }) !== undefined;
    const shellPolicy = evaluateShellCommandPolicy({
      toolCall: commandToolCall,
      mode,
      workDir: input.workDir,
      inputsDir: input.inputsDir,
      sandboxEnforcesReadOnlyInputs,
      ...writeRootsOf(input),
    });
    if (shellPolicy.decision === "deny") {
      return {
        behavior: "deny",
        message: refusedByZekeNote,
      };
    }
    const claudeWarning = stripVTControlCharacters(decisionReason ?? "").trim();
    // Such as `rm -rf $UNSET/*`. Nobody is there to notice it in Full access.
    if (mode === "full_access" && isClaudeRemovalWarning(claudeWarning)) {
      return {
        behavior: "deny",
        message: `Claude Code's removal safety check stopped this command; the person did not reject it, and it did not run. Don't get around the check with a script or another tool. If the warning suggests a safe rewrite, use it. Otherwise carry on without the removal, and say what you needed to delete and why. Warning: ${claudeWarning}`,
      };
    }
    if (shellPolicy.decision === "allow") {
      return { behavior: "allow", updatedInput: toolInput };
    }

    if (wantsUnsandboxed) {
      if (
        shellPolicy.reason === "read_only_root" ||
        shellPolicy.reason === "uninspectable_command" ||
        shellPolicy.reason === "may_reach_guarded_root"
      ) {
        return {
          behavior: "deny",
          message:
            shellPolicy.reason === "read_only_root"
              ? "Refused unsandboxed command targeting a read-only folder."
              : "Refused unsandboxed command that could reach protected or read-only folders.",
        };
      }
    }

    return requestInteractiveClaudeApproval(input, toolName, toolInput, targetPath, signal, {
      // The shell policy already answered in Full access.
      inFullAccess: "refuse",
      runsUnsandboxed: wantsUnsandboxed,
      commandText: shellPolicy.commandText,
    });
  }

  return requestInteractiveClaudeApproval(input, toolName, toolInput, targetPath, signal, {
    inFullAccess: toolName === "AskUserQuestion" ? "ask" : "allow",
  });
};
