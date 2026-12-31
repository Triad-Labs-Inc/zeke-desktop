import type {
  HookCallbackMatcher,
  McpServerProvenance,
  Options as ClaudeSdkOptions,
  PermissionMode,
  PermissionResult,
  SandboxSettings,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { type StudioApprovalKind, type StudioPermissionMode, zekeAskUserTool } from "@zeke/shared";
import { Effect } from "effect";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { isReadableStudioPath, isReadOnlyRootWritePath } from "../../studio/fileWritePolicy.ts";
import {
  closedPrivateRoots,
  doesCommandNamePrivateFolder,
  isPrivateStudioPath,
  privateFolderNote,
  startOfGlob,
} from "../../studio/privateFolders.ts";
import { canonicalizePathWithMissingTail } from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { gitFoldersOf, isGitFolder } from "../../studio/gitFolders.ts";
import { killProcessGroup } from "../ProcessHost.ts";
import { buildSanitizedChildEnv } from "../pathResolver.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";
import {
  clampStudioTitle,
  clipInlineText,
  isRecord,
  readOnlyFolderNote,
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
import { isTraversalOrAbsoluteGlobPattern } from "./toolCallText.ts";

/**
 * Claude Code's permission modes and the answers to what it asks (`canUseTool`), and the
 * tracked OS process proxy (`spawnClaudeCodeProcess`), for `claudeCodeAdapter.ts`.
 *
 * Claude Code decides what needs asking, by its own mode and the person's settings. Zeke
 * passes those questions on, and keeps to itself only the folders a run may never edit or
 * never open (`folderHooks`).
 */

/** Studio's modes in Claude Code's own terms. */
export const claudePermissionModes: Readonly<Record<StudioPermissionMode, PermissionMode>> = {
  supervised: "default",
  allow_edits: "acceptEdits",
  auto: "auto",
  full_access: "bypassPermissions",
};

const claudeFileEditMatcher = [...claudeFileCreateOrWriteTools, ...claudeFileEditTools].join("|");

/**
 * The folders beside `workDir` where Claude Code edits as freely as in it, such as a repository
 * the thread cloned. A worktree's shared Git folder is none: edits there still ask.
 */
export const claudeWorkFolders = (
  input: Pick<AdapterRunInput, "extraWritableRoots">,
): Array<string> => (input.extraWritableRoots ?? []).filter((root) => !isGitFolder(root));

const refusedByFolder = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    permissionDecisionReason: reason,
  },
});

const claudeCommandTools: ReadonlySet<string> = new Set(["Bash", "Shell", "PowerShell", "Monitor"]);

const claudeOpeningMatcher = [
  "Read",
  "NotebookRead",
  "Glob",
  "Grep",
  "LS",
  ...claudeCommandTools,
  claudeFileEditMatcher,
].join("|");

type FolderInput = Pick<
  AdapterRunInput,
  "workDir" | "readOnlyRoots" | "extraWritableRoots" | "privateRoots"
> &
  Partial<Pick<AdapterRunInput, "inputsDir">>;

/**
 * Keeps Claude Code out of Zeke's own app data (`privateFolders.ts`) in every mode. A hook, as it
 * reads without calling `canUseTool`; it holds for its sub-agents too, but not for MCP servers
 * and programs of the person's own.
 */
const privateFolderMatcher = (input: FolderInput): HookCallbackMatcher => ({
  matcher: claudeOpeningMatcher,
  hooks: [
    async (event) => {
      if (event.hook_event_name !== "PreToolUse" || !isRecord(event.tool_input)) return {};
      const { tool_name: tool, tool_input: call, cwd } = event;
      const named = extractClaudePathFields(tool, call).all.map(({ value }) => value);
      if (tool === "Glob" || tool === "Grep" || tool === "LS") {
        // Without a path, a search starts where Claude Code's shell is.
        const folder =
          typeof call.path === "string" && call.path.trim().length > 0 ? call.path.trim() : cwd;
        named.push(folder);
        const glob = tool === "Glob" ? call.pattern : tool === "Grep" ? call.glob : undefined;
        // One that only starts above the app data is for `privateFolderDenyRules`.
        if (typeof glob === "string") named.push(startOfGlob(glob, folder));
      }
      const isRefused =
        named.some((candidate) => isPrivateStudioPath(input, candidate, cwd)) ||
        (claudeCommandTools.has(tool) &&
          typeof call.command === "string" &&
          doesCommandNamePrivateFolder(input, call.command, cwd));
      return isRefused ? refusedByFolder(privateFolderNote) : {};
    },
  ],
});

/**
 * Claude Code's own rules against reading Zeke's app data. They keep a search that starts above
 * it from walking in, which the hook sees only as a search of the folder above.
 */
export const privateFolderDenyRules = (input: FolderInput): Array<string> =>
  closedPrivateRoots(input)
    .map((root) => root.replace(/^([A-Za-z]):/u, "/$1").replace(/\\/gu, "/"))
    // A rule is a pattern, so a folder whose name reads as one has only the hook.
    .filter((root) => !/[*?[\](){}!]/u.test(root))
    .map((root) => `Read(/${root}/**)`);

/**
 * Refuses edits in the folders a run may only read, such as a worktree thread's main
 * checkout. A hook, as Claude Code edits without calling `canUseTool` in most modes.
 */
const readOnlyFolderMatcher = (input: FolderInput): HookCallbackMatcher => ({
  matcher: claudeFileEditMatcher,
  hooks: [
    async (event) => {
      if (event.hook_event_name !== "PreToolUse" || !isRecord(event.tool_input)) return {};
      const { all } = extractClaudePathFields(event.tool_name, event.tool_input);
      const isRefused = all.some(({ value }) =>
        // Claude Code's shell can have moved to another folder, where a short path starts.
        isReadOnlyRootWritePath(
          input.workDir,
          path.isAbsolute(value) ? value : `${event.cwd}/${value}`,
          {
            readOnlyRoots: input.readOnlyRoots ?? [],
            extraWritableRoots: input.extraWritableRoots ?? [],
          },
        ),
      );
      return isRefused ? refusedByFolder(readOnlyFolderNote) : {};
    },
  ],
});

/** What keeps a run out of the folders it may not edit, or not open. */
export const folderHooks = (input: FolderInput): ClaudeSdkOptions["hooks"] => {
  const matchers = [
    ...((input.privateRoots ?? []).length > 0 ? [privateFolderMatcher(input)] : []),
    ...((input.readOnlyRoots ?? []).length > 0 ? [readOnlyFolderMatcher(input)] : []),
  ];
  return matchers.length === 0 ? undefined : { PreToolUse: matchers };
};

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
  decisionReason?: string,
): { readonly title: string; readonly plainSummary: string } => {
  const cleanReason =
    decisionReason !== undefined ? stripVTControlCharacters(decisionReason).trim() : "";
  const withReason = (summary: string): string =>
    cleanReason.length > 0 && !summary.includes(cleanReason)
      ? `${summary} (${clipInlineText(cleanReason)})`
      : summary;

  if (toolName === "Bash" || toolName === "Shell") {
    const command = typeof toolInput.command === "string" ? clipInlineText(toolInput.command) : "";
    const runsUnsandboxed = toolInput.dangerouslyDisableSandbox === true;
    if (runsUnsandboxed) {
      return {
        title: "Run terminal command outside sandbox",
        plainSummary: withReason(
          command.length > 0
            ? `Claude wants to run a command outside the sandbox (with your user permissions): ${command}`
            : "Claude wants to run a terminal command outside the sandbox (with your user permissions).",
        ),
      };
    }
    return {
      title: "Run terminal command",
      plainSummary: withReason(
        command.length > 0
          ? `Claude wants to run: ${command}`
          : "Claude wants to run a terminal command.",
      ),
    };
  }
  if (claudeFileCreateOrWriteTools.has(toolName) || claudeFileEditTools.has(toolName)) {
    return {
      title: clampStudioTitle(targetPath !== null ? `Edit ${targetPath}` : "", "Modify a file"),
      plainSummary: withReason(
        targetPath !== null
          ? `Claude wants to write changes to ${targetPath}.`
          : "Claude wants to write changes to a file.",
      ),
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
      plainSummary: withReason(
        target.length > 0
          ? `Claude wants network access for ${toolName}: ${target}`
          : `Claude wants network access to use ${toolName}.`,
      ),
    };
  }
  return {
    title: clampStudioTitle(`Use ${toolName}`, "Use tool"),
    plainSummary: withReason(`Claude wants permission to use ${toolName}.`),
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
 * What holds a run that may only read to it, on top of the runner denying every approval.
 * Its tools read, but for Bash, where Claude Code runs commands it knows only read (such
 * as `git diff`) without asking: the sandbox may write nowhere in the folder, and there
 * is no leaving it. Of its own accord it lets a linked worktree write in the Git folder of
 * the main checkout, so that is denied by name too. With no settings read from the folder or the person (`settingSources`,
 * `strictMcpConfig`), no hook, rule or MCP server of theirs loads. Checked against Claude
 * Code 2.1.358 (`readOnlyAgents.ts`).
 */
export const readOnlyClaudeOptions = (
  input: FolderInput,
): { readonly tools: Array<string>; readonly sandbox: SandboxSettings } => {
  const workDir = path.resolve(input.workDir);
  const canonicalWorkDir = canonicalizePathWithMissingTail(workDir) ?? workDir;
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
            ...(input.readOnlyRoots ?? []),
          ]),
        ],
        ...(closedPrivateRoots(input).length > 0
          ? { denyRead: [...closedPrivateRoots(input)] }
          : {}),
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
  signal: AbortSignal,
  context?: Pick<ClaudeAskContext, "decisionReason" | "decisionReasonType">,
): Promise<PermissionResult> => {
  const targetPath = extractClaudePathFields(toolName, toolInput).primary?.value ?? null;
  const summary = summarizeToolRequest(toolName, toolInput, targetPath, context?.decisionReason);
  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: approvalKindForTool(toolName),
    title: summary.title,
    plainSummary: summary.plainSummary,
    technicalDetails: {
      toolName,
      input: toolInput,
      ...(context?.decisionReason !== undefined ? { decisionReason: context.decisionReason } : {}),
      ...(context?.decisionReasonType !== undefined
        ? { decisionReasonType: context.decisionReasonType }
        : {}),
    },
    targetPath,
    // What Full access lets through never gets here.
    inFullAccess: "ask",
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
  reason === "This shell -c script runs rm and could not be checked" ||
  reason === "A permission rule denies a command in this shell -c script";

/** What Claude Code says about a call it asks about. */
export interface ClaudeAskContext {
  readonly mcpServer?: McpServerProvenance | undefined;
  /** Why it asks, in its own words. */
  readonly decisionReason?: string | undefined;
  /** What kind of thing made it ask, such as `rule`, `hook` or `safetyCheck`. */
  readonly decisionReasonType?: unknown;
  /** An `ask` rule in the person's settings made it ask, though it gives a reason of its own. */
  readonly isAskRule?: boolean;
  /** Whether it surely goes to this run's gateway to connected apps (`claudeConnectionGateway.ts`). */
  readonly isGatewayCall?: boolean;
  /**
   * Whether Claude Code really runs in the mode Full access stands for. Settings, a company's
   * among them, can turn that mode off, and then its questions are the person's to answer.
   */
  readonly isBypassing: boolean;
}

const isReadableRequest = (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
): boolean =>
  extractClaudePathFields(toolName, toolInput).all.every(({ value }) =>
    isReadableStudioPath(input, value),
  ) &&
  !(
    toolName === "Glob" &&
    typeof toolInput.pattern === "string" &&
    isTraversalOrAbsoluteGlobPattern(toolInput.pattern)
  );

export const evaluateClaudeToolPermission = async (
  input: AdapterRunInput,
  toolName: string,
  toolInput: Record<string, unknown>,
  signal: AbortSignal,
  context: ClaudeAskContext,
): Promise<PermissionResult> => {
  if (signal.aborted || input.abortSignal.aborted) {
    return { behavior: "deny", message: "Task was stopped.", interrupt: true };
  }
  const allowed: PermissionResult = { behavior: "allow", updatedInput: toolInput };
  const reasonType = context.decisionReasonType;

  // Studio's in-process MCP tools execute strictly in Main: `studioDocumentOps` or the Zeke
  // tool registry, each with its own rules. The person's settings can name a server the same,
  // so the call must say it comes from the SDK's; without that it is asked about like any other.
  // Rules the person wrote for these tools still ask, below. The same goes for the tools of
  // connected apps, which Main decides about one call at a time.
  if (
    context.isAskRule !== true &&
    reasonType !== "hook" &&
    reasonType !== "rule" &&
    (context.isGatewayCall === true ||
      (isStudioMcpToolOf(input, toolName) &&
        context.mcpServer?.source === "sdk" &&
        context.mcpServer.name === studioDocumentMcpServerName))
  ) {
    return allowed;
  }
  if (toolName === "AskUserQuestion") {
    // Studio can only allow or refuse this one, never give its answers.
    return isStudioToolOf(input, zekeAskUserTool.name)
      ? {
          behavior: "deny",
          message: `Nobody can answer this here. Ask with ${zekeAskUserTool.name} instead.`,
        }
      : requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
  }
  if (context.isAskRule === true || reasonType === "hook") {
    return requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
  }
  if (context.isBypassing) {
    const warning = stripVTControlCharacters(context.decisionReason ?? "").trim();
    // Such as `rm -rf $UNSET/*`. Nobody is there to notice it in Full access.
    if (isClaudeRemovalWarning(warning)) {
      return {
        behavior: "deny",
        message: `Claude Code's removal safety check stopped this command; the person did not reject it, and it did not run. Don't get around the check with a script or another tool. If the warning suggests a safe rewrite, use it. Otherwise carry on without the removal, and say what you needed to delete and why. Warning: ${warning}`,
      };
    }
  }
  // The person's own `ask` rules hold in every mode.
  if (reasonType === "rule") {
    return requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
  }
  // Never override Claude's own safety check or Auto classifier when it asks about a read,
  // even when bypassPermissions is active.
  if (
    readOnlyLocalToolNames.has(toolName) &&
    (reasonType === "safetyCheck" || reasonType === "classifier")
  ) {
    return requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
  }
  if (context.isBypassing) {
    // Without a type it could be a rule.
    return typeof reasonType === "string"
      ? allowed
      : requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
  }
  // Attachments and the project's other folders lie outside the one Claude Code works in.
  if (readOnlyLocalToolNames.has(toolName) && isReadableRequest(input, toolName, toolInput)) {
    return allowed;
  }
  return requestInteractiveClaudeApproval(input, toolName, toolInput, signal, context);
};
