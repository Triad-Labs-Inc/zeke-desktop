import type {
  McpServerProvenance,
  PermissionResult,
  SandboxSettings,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type { StudioApprovalKind } from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  studioProviderPermissionModes,
} from "@zeke/shared/studioState";
import { Effect } from "effect";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  evaluateStudioFileWritePolicy,
  filterVerifiedExtraWritableRoots,
  type StudioWriteRoots,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  canonicalizePathWithMissingTail,
  isPathWithinRoot,
  isWithinDirectoryCaseInsensitive,
} from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { killProcessGroup } from "../ProcessHost.ts";
import { buildSanitizedChildEnv } from "../pathResolver.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";
import { clampStudioTitle, requestMediatedApproval } from "./adapterUtils.ts";
import { isStudioDocumentMcpToolName, studioDocumentMcpServerName } from "./documentOpsTools.ts";
import {
  claudeFileCreateOrWriteTools,
  claudeFileEditTools,
  extractClaudePathFields,
} from "./claudeStreamHelpers.ts";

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

const maxGlobBraceBranches = 64;
const maxGlobBraceDepth = 6;

const safeBracedGlobChars = /^[A-Za-z0-9._\-,/{}*?]+$/;

const isUnsafeSingleGlobBranch = (branch: string): boolean => {
  const unescaped = branch.replace(/\\([^\\/])/g, "$1");
  for (const candidate of [branch, unescaped]) {
    if (
      candidate.includes("\0") ||
      /[\u00A0\uFEFF]/.test(candidate) ||
      path.isAbsolute(candidate) ||
      /^(?:[\\/]|~|[A-Za-z]:|\[[^\]]*[\\/~])/.test(candidate) ||
      /(?:^|[\\/])(?:\.|\[[^\]]*\.[^\]]*\]){2}(?:$|[\\/])/.test(candidate) ||
      /[@?*+!]\(/.test(candidate)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Boundedly expands `{a,b}` brace groups (including single-element `{.}` to
 * match Rust `globset` / ripgrep) and returns `null` (fail closed) on
 * unbalanced braces, non-allowlisted tokenizer chars, range syntax, or
 * depth/branch overflow.
 */
const expandGlobBracesBounded = (pattern: string, depth = 0): ReadonlyArray<string> | null => {
  const openIndex = pattern.indexOf("{");
  const closeIndex = pattern.indexOf("}");
  if (openIndex === -1 && closeIndex === -1) {
    return [pattern];
  }
  // Fail closed when braces contain any character outside a minimal safe allowlist
  // (eliminating parser differentials from quotes, escapes, brackets, parens, NBSP/BOM, etc.).
  if (
    openIndex === -1 ||
    (closeIndex !== -1 && closeIndex < openIndex) ||
    !safeBracedGlobChars.test(pattern)
  ) {
    return null;
  }
  if (depth >= maxGlobBraceDepth) {
    return null;
  }
  let braceDepth = 0;
  let matchClose = -1;
  const parts: Array<string> = [];
  let partStart = openIndex + 1;
  for (let i = openIndex; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) {
        parts.push(pattern.slice(partStart, i));
        matchClose = i;
        break;
      }
    } else if (ch === "," && braceDepth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }
  if (matchClose === -1) {
    return null;
  }
  // Fail closed on brace sequence/range syntax such as `{-..0}` or `{-..0..1}`.
  if (parts.length === 1 && (parts[0]?.includes("..") ?? false)) {
    return null;
  }
  const prefix = pattern.slice(0, openIndex);
  const suffix = pattern.slice(matchClose + 1);
  const results: Array<string> = [];
  for (const part of parts) {
    const expanded = expandGlobBracesBounded(`${prefix}${part}${suffix}`, depth + 1);
    if (expanded === null) {
      return null;
    }
    for (const item of expanded) {
      results.push(item);
      if (results.length > maxGlobBraceBranches) {
        return null;
      }
    }
  }
  return results;
};

const isTraversalOrAbsoluteGlobPattern = (pattern: string): boolean => {
  if (pattern.includes("\0")) {
    return true;
  }
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const branches = expandGlobBracesBounded(trimmed);
  if (branches === null) {
    return true;
  }
  return branches.some(isUnsafeSingleGlobBranch);
};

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
 * Builds OS-level sandbox settings for Claude Code command execution (`Bash` / `Shell`)
 * whenever Studio has protected roots configured.
 *
 * Security invariants:
 * - `enabled: true` + `failIfUnavailable: true` enforces OS-level default-deny-write
 *   outside `cwd` (`workDir`), protecting sibling chats, other accounts, and SQLite
 *   stores even when `permissionMode === "full_access"`.
 * - `autoAllowBashIfSandboxed: false` preserves Studio's `canUseTool` approval gate in
 *   `supervised` and `allow_edits` modes.
 * - `allowUnsandboxedCommands: false` forbids `dangerouslyDisableSandbox` escapes.
 * - `filesystem.denyWrite` explicitly locks non-ancestor protected roots (such as
 *   `library/`, `imports/`, and `storeDir`) using both raw and canonical paths;
 *   ancestors of `workDir` (such as `studioRoot`) are omitted because `denyWrite`
 *   overrides `allowWrite`, while default-deny-write keeps every sibling path locked.
 * - `filesystem.allowWrite` adds only a linked worktree's Git common dir (so `git
 *   commit` works) and never a protected root or a folder holding one. Read-only
 *   roots already sit outside `cwd` under default-deny-write; one nested inside
 *   `workDir` is added to `denyWrite`.
 */
export const buildClaudeSandboxSettings = (
  workDir: string,
  protectedRoots: ReadonlyArray<string>,
  roots: Pick<StudioWriteRoots, "extraWritableRoots" | "readOnlyRoots"> = {},
): SandboxSettings | undefined => {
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
    allowUnsandboxedCommands: false,
    ...(Object.keys(filesystem).length > 0 ? { filesystem } : {}),
  };
};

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
): Promise<PermissionResult> => {
  const summary = summarizeToolRequest(toolName, toolInput, targetPath);
  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: approvalKindForTool(toolName),
    title: summary.title,
    plainSummary: summary.plainSummary,
    technicalDetails: { toolName, input: toolInput },
    targetPath,
  });
  if (mediated.outcome === "cancelled") {
    return { behavior: "deny", message: "Task was stopped.", interrupt: true };
  }
  if (mediated.outcome === "approved") {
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

export const evaluateClaudeToolPermission = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  signal: AbortSignal,
  mcpServer?: McpServerProvenance,
): Promise<PermissionResult> => {
  if (signal.aborted || input.abortSignal.aborted) {
    return { behavior: "deny", message: "Task was stopped.", interrupt: true };
  }

  // Studio's in-process MCP document tools (`strictMcpConfig: true`, `settingSources: []`)
  // execute strictly in Main's scoped, versioned `studioDocumentOps` service.
  // Require affirmative SDK provenance (`mcpServer.source === "sdk"` and exact
  // server name); if an older CLI omits `mcpServer`, fail closed and route
  // through ordinary permission approval.
  const isVerifiedStudioDocMcp =
    input.documentOps !== undefined &&
    isStudioDocumentMcpToolName(toolName) &&
    mcpServer !== undefined &&
    mcpServer.source === "sdk" &&
    mcpServer.name === studioDocumentMcpServerName;
  if (isVerifiedStudioDocMcp) {
    return { behavior: "allow", updatedInput: toolInput };
  }

  // Claude Code has no Studio-safe `auto`: anything it cannot enforce narrows
  // (so `auto` acts as `allow_edits`) instead of reaching the checks below.
  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes["claude-code"],
  );
  const pathFields = extractClaudePathFields(toolName, toolInput);
  const targetPath = pathFields.primary?.value ?? null;
  const isWriteTool =
    claudeFileCreateOrWriteTools.has(toolName) || claudeFileEditTools.has(toolName);

  if (isWriteTool) {
    const allowCreateInSupervised = claudeFileCreateOrWriteTools.has(toolName);
    const evaluated: Array<{
      readonly key: string;
      readonly decision: "allow" | "prompt";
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
        canonicalTarget: policy.canonicalTarget,
      });
    }

    if (pathFields.primary === null) {
      // Fail closed when a file-write tool omits its authoritative target path key.
      return requestInteractiveClaudeApproval(input, toolName, toolInput, null, signal);
    }

    const primaryEval = evaluated.find((entry) => entry.key === pathFields.primary?.key);
    if (primaryEval === undefined) {
      return requestInteractiveClaudeApproval(input, toolName, toolInput, null, signal);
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
    );
  }

  if (readOnlyLocalToolNames.has(toolName)) {
    if (pathCheckedReadTools.has(toolName)) {
      const hasDisallowedGlobPattern =
        toolName === "Glob" &&
        typeof toolInput.pattern === "string" &&
        isTraversalOrAbsoluteGlobPattern(toolInput.pattern);
      const allPathsAllowed = pathFields.all.every((field) => {
        const inWork = isPathWithinRoot(input.workDir, field.value, input.workDir);
        const inInputs =
          input.inputsDir !== null && isPathWithinRoot(input.inputsDir, field.value, input.workDir);
        // A project's other codebases are readable, never writable.
        const inReadOnlyRoot = (input.readOnlyRoots ?? []).some((root) =>
          isPathWithinRoot(root, field.value, input.workDir),
        );
        const inGitDir = (input.extraWritableRoots ?? []).some((root) =>
          isPathWithinRoot(root, field.value, input.workDir),
        );
        return inWork || inInputs || inReadOnlyRoot || inGitDir;
      });
      if (mode === "full_access" || (allPathsAllowed && !hasDisallowedGlobPattern)) {
        return { behavior: "allow", updatedInput: toolInput };
      }
      // Reads/globs outside this conversation's workspace prompt the user.
    } else {
      return { behavior: "allow", updatedInput: toolInput };
    }
  }

  const hasSandboxGuardRoots =
    input.protectedRoots.some((root) => root.trim().length > 0) ||
    (input.readOnlyRoots ?? []).some((root) => root.trim().length > 0);
  if (
    (toolName === "Bash" || toolName === "Shell") &&
    hasSandboxGuardRoots &&
    toolInput.dangerouslyDisableSandbox === true
  ) {
    return {
      behavior: "deny",
      message: "Refused unsandboxed command while protected folders are active.",
    };
  }

  if (mode === "full_access" && toolName !== "AskUserQuestion") {
    return { behavior: "allow", updatedInput: toolInput };
  }

  return requestInteractiveClaudeApproval(input, toolName, toolInput, targetPath, signal);
};
