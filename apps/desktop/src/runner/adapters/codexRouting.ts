import type { RunProviderLimit } from "@zeke/shared";
import {
  doesGrantEncloseReadOnlyRoot,
  evaluateStudioFileWritePolicy,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  doesCommandNamePrivateFolder,
  doesSearchReachPrivateFolder,
  isPrivateStudioPath,
} from "../../studio/privateFolders.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  clipInlineText,
  gitFolderQuestion,
  isRecord,
  mayEditReadOnlyFolder,
  outsideFolderQuestion,
  raceWithAbort,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import { codexLimitOf, makeCodexRateLimits } from "./agentLimits.ts";
import type { CodexConnectionOffer } from "./codexConnectionGateway.ts";
import { acceptMcpRequest } from "./codexMcpRequests.ts";
import { tryHandleStudioToolRpcRequest } from "./documentOpsTools.ts";
import {
  extractCodexFileChangePaths,
  isCodexAuthError,
  codexToolCallOf,
  mapCodexItemActivity,
  mapCodexPlan,
  readCodexCommandText,
  validateCodexAdditionalPermissions,
  validateCodexFileSystemPermissions,
  validateCodexNetworkPermissions,
} from "./codexProtocol.ts";
import type { JsonRpcNotification, JsonRpcServerRequest } from "./jsonRpcTransport.ts";

/**
 * Cohesive per-server Codex turn router and approval mediator.
 *
 * Security & concurrency invariants:
 * - Encapsulates `activeTurnsByTurnId`, `pendingTurnByThread`, `retiredTurnIds`,
 *   and per-thread `turn/start` serialization inside `createCodexTurnRouter()`.
 * - Routes every notification and approval request strictly by `turnId` (using
 *   `pendingTurnByThread` only during a serialized `turn/start` handshake) and
 *   drops late events for `retiredTurnIds`.
 * - Enforces `evaluateStudioFileWritePolicy` (`canEnforceNewFileOnly: false`)
 *   AND directory-grant ancestor containment across file changes, `grantRoot`,
 *   `item/permissions/requestApproval` (reconstructed, never echoed verbatim),
 *   and `item/commandExecution/requestApproval` `additionalPermissions`.
 * - Mediates approvals via shared `requestMediatedApproval` (zero unhandled
 *   rejections, `ApprovalSettled` only after non-aborted Main decision, always
 *   single-use `"accept"` / `"turn"`).
 */

export interface TurnTerminalResult {
  readonly status: "completed" | "cancelled" | "failed";
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly limit?: RunProviderLimit | null;
}

export interface ActiveTurnController {
  readonly input: AdapterRunInput;
  readonly threadId: string;
  readonly cancelController: AbortController;
  readonly isUserCancelled: () => boolean;
  readonly fileChangePathsByItemId: Map<string, ReadonlyArray<string>>;
  readonly streamedAgentMessageIds: Set<string>;
  /** What this turn's gateway to the person's connected apps offers, if it has one. */
  readonly connections?: Pick<CodexConnectionOffer, "serverName" | "toolNames"> | undefined;
  hasUnkeyedAgentDelta: boolean;
  turnId: string | undefined;
  readonly settle: (result: TurnTerminalResult) => void;
  settled: boolean;
}

export interface CodexTurnRouter {
  /**
   * Acquires the per-thread `turn/start` gate (preventing a cancelled pre-ack
   * turn from leaking into a subsequent turn on the same thread) and registers
   * `controller` as pending. Returns a release function or `null` if aborted.
   */
  readonly beginTurnStart: (
    threadId: string,
    controller: ActiveTurnController,
    signal: AbortSignal,
  ) => Promise<(() => void) | null>;
  readonly confirmTurnId: (
    threadId: string,
    controller: ActiveTurnController,
    turnId: string,
  ) => void;
  readonly recordRetiredTurnId: (turnId: string) => void;
  readonly unregisterTurn: (controller: ActiveTurnController) => void;
  readonly failAllTurns: (reason: string) => void;
  readonly handleNotification: (notification: JsonRpcNotification) => void;
  readonly handleServerRequest: (request: JsonRpcServerRequest) => Promise<unknown>;
}

const maxRetiredTurnIds = 500;

export const extractThreadId = (response: unknown): string | undefined => {
  if (isRecord(response) && isRecord(response.thread) && typeof response.thread.id === "string") {
    return response.thread.id;
  }
  if (isRecord(response) && typeof response.threadId === "string") {
    return response.threadId;
  }
  return undefined;
};

export const extractTurnId = (response: unknown): string | undefined => {
  if (isRecord(response) && isRecord(response.turn) && typeof response.turn.id === "string") {
    return response.turn.id;
  }
  if (isRecord(response) && typeof response.turnId === "string") {
    return response.turnId;
  }
  return undefined;
};

/**
 * Why a call to a resumed thread's tool address is not from `turnId` of `threadId`, or
 * `null` when it is. A sub-agent inherits its parent thread's address and may outlive the
 * turn that started it, so having the address says nothing about whose call it is.
 *
 * Codex names the turn since 0.117 and the thread since 0.123. A turn's ID is its own
 * among all threads, so it decides alone where the thread is not named.
 */
export const codexToolCallRefusal = (
  meta: unknown,
  threadId: string,
  turnId: string | undefined,
): string | null => {
  const call = isRecord(meta) ? meta : {};
  const turn = isRecord(call["x-codex-turn-metadata"]) ? call["x-codex-turn-metadata"] : {};
  if (typeof turn.turn_id !== "string") {
    return "This version of Codex does not say which turn a tool call is from, so Studio cannot answer it. Tell the person to update Codex.";
  }
  const isThisThread = [call.threadId, turn.thread_id].every(
    (named) => named === undefined || named === threadId,
  );
  if (!isThisThread) {
    return "Only the thread's own agent can use Studio's tools, not a sub-agent. Leave this call to it.";
  }
  return turn.turn_id === turnId
    ? null
    : "This call is not from the turn Studio is running, so it was not answered.";
};

const mergeUniquePaths = (
  primary: ReadonlyArray<string>,
  secondary: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (secondary.length === 0) {
    return primary;
  }
  if (primary.length === 0) {
    return secondary;
  }
  const seen = new Set<string>(primary);
  const merged = [...primary];
  for (const item of secondary) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
};

const isTurnActive = (turn: ActiveTurnController | undefined): turn is ActiveTurnController =>
  turn !== undefined &&
  !turn.settled &&
  !turn.cancelController.signal.aborted &&
  !turn.input.abortSignal.aborted;

const hasDeniedWritePath = (
  turn: ActiveTurnController,
  paths: ReadonlyArray<string>,
  roots = writeRootsOf(turn.input),
): boolean => {
  for (const candidate of paths) {
    const policy = evaluateStudioFileWritePolicy({
      workDir: turn.input.workDir,
      targetPath: candidate,
      mode: turn.input.target.options.permissionMode,
      ...roots,
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    if (policy.decision === "deny") {
      return true;
    }
  }
  return false;
};

const handleCommandApproval = async (
  turn: ActiveTurnController | undefined,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (!isTurnActive(turn)) {
    return { decision: "decline" };
  }
  const additionalCheck = validateCodexAdditionalPermissions(params.additionalPermissions, {
    workDir: turn.input.workDir,
    mode: turn.input.target.options.permissionMode,
    ...writeRootsOf(turn.input),
  });
  if (!additionalCheck.ok) {
    return { decision: "decline" };
  }
  const command = readCodexCommandText(params.command);
  const cwd = typeof params.cwd === "string" ? params.cwd : turn.input.workDir;
  // What Codex makes of the command, such as the file it reads.
  const actions = Array.isArray(params.commandActions) ? params.commandActions : [];
  if (
    doesCommandNamePrivateFolder(turn.input, command, cwd) ||
    actions.some(
      (action) =>
        isRecord(action) &&
        typeof action.path === "string" &&
        isPrivateStudioPath(turn.input, action.path, cwd),
    )
  ) {
    return { decision: "decline" };
  }
  const reason =
    typeof params.reason === "string" && params.reason.trim().length > 0
      ? params.reason.trim()
      : null;
  const isNetwork = isRecord(params.networkApprovalContext);
  const mode = turn.input.target.options.permissionMode;
  const requestedWritePaths: Array<string> = [];
  if (isRecord(params.additionalPermissions) && isRecord(params.additionalPermissions.fileSystem)) {
    const validatedFs = validateCodexFileSystemPermissions(
      params.additionalPermissions.fileSystem,
      {
        workDir: turn.input.workDir,
        mode,
        ...writeRootsOf(turn.input),
      },
    );
    if (validatedFs.ok) {
      requestedWritePaths.push(...validatedFs.writePaths);
    }
  }
  const leavesSandbox =
    !isNetwork &&
    (mode === "allow_edits" ||
      mode === "auto" ||
      requestedWritePaths.length > 0 ||
      isRecord(params.additionalPermissions));
  const commandSummary =
    command.length > 0
      ? leavesSandbox
        ? `Codex wants to run outside the sandbox: ${clipInlineText(command)}`
        : `Codex wants to run: ${clipInlineText(command)}`
      : leavesSandbox
        ? "Codex wants to run a terminal command outside the sandbox."
        : "Codex wants to run a terminal command.";
  const writeScopeNote =
    requestedWritePaths.length > 0
      ? ` Additional write access: ${requestedWritePaths.slice(0, 3).join(", ")}${requestedWritePaths.length > 3 ? `, and ${requestedWritePaths.length - 3} more` : ""}.`
      : "";
  const reasonNote = reason !== null ? ` (${clipInlineText(reason)})` : "";
  const mediated = await requestMediatedApproval({
    input: turn.input,
    signal: turn.cancelController.signal,
    kind: isNetwork ? "network" : "command",
    title: isNetwork
      ? "Allow network access"
      : leavesSandbox
        ? "Run terminal command outside sandbox"
        : "Run terminal command",
    plainSummary: `${commandSummary}${writeScopeNote}${reasonNote}`,
    technicalDetails: params,
    targetPath: requestedWritePaths[0] ?? (typeof params.cwd === "string" ? params.cwd : null),
    // A managed network rule can come from the person's organization, so it isn't Zeke's to answer.
    inFullAccess: isNetwork ? "ask" : "allow",
  });
  if (mediated.outcome === "approved") {
    // Always respond with single-use `accept` (never `acceptForSession`).
    return { decision: "accept" };
  }
  return { decision: mediated.outcome === "cancelled" ? "cancel" : "decline" };
};

/**
 * Whether Codex asks if a tool of this turn's gateway may run, as it does before 0.122 or
 * when its own settings say so. Main decides about each call and asks the person itself. No
 * server can write the name Codex gives it here, and the gateway has a name nobody else has.
 */
const isAboutGatewayCall = (
  { connections }: ActiveTurnController,
  params: Record<string, unknown>,
): boolean => {
  const meta = isRecord(params["_meta"]) ? params["_meta"] : {};
  return (
    connections !== undefined &&
    params.serverName === connections.serverName &&
    meta.codex_approval_kind === "mcp_tool_call" &&
    typeof meta.tool_name === "string" &&
    connections.toolNames.has(meta.tool_name)
  );
};

/** An MCP server's question, or Codex asking whether one of its tools may run. */
const handleMcpRequest = (
  turn: ActiveTurnController | undefined,
  params: Record<string, unknown>,
  requestId: JsonRpcServerRequest["id"],
): unknown => {
  if (!isTurnActive(turn)) {
    return { action: "decline", content: null };
  }
  if (isAboutGatewayCall(turn, params)) {
    return { action: "accept", content: {} };
  }
  const isFullAccess = turn.input.target.options.permissionMode === "full_access";
  const acceptance = isFullAccess ? acceptMcpRequest(params) : null;
  if (acceptance !== null) {
    return acceptance;
  }
  const server =
    typeof params.serverName === "string" && params.serverName.trim().length > 0
      ? params.serverName.trim()
      : "an MCP server";
  const message = typeof params.message === "string" ? params.message : "";
  const now = new Date().toISOString();
  turn.input.emitter.emitActivity({
    id: clampStudioId(`codex-mcp-${requestId}-${turn.input.runId}`),
    kind: "note",
    title: clampStudioTitle(`Said no to a request from ${server}`, "Said no to a request"),
    detail: clampActivityDetail(
      `${isFullAccess ? "Only you could answer it, and Zeke can't show it here yet." : "Zeke only answers these in Full access."} ${message}`,
    ),
    status: "completed",
    startedAt: now,
    finishedAt: now,
  });
  // A server may keep a `decline` as the person's lasting no, and nobody saw this one.
  return { action: isFullAccess ? "cancel" : "decline", content: null };
};

const handleFileChangeApproval = async (
  turn: ActiveTurnController | undefined,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (!isTurnActive(turn)) {
    return { decision: "decline" };
  }
  if (
    typeof params.grantRoot === "string" &&
    params.grantRoot.trim().length > 0 &&
    (doesSearchReachPrivateFolder(turn.input, params.grantRoot) ||
      doesGrantEncloseReadOnlyRoot(
        params.grantRoot,
        turn.input.workDir,
        turn.input.readOnlyRoots ?? [],
      ))
  ) {
    return { decision: "decline" };
  }
  const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
  const cachedPaths = itemId !== undefined ? (turn.fileChangePathsByItemId.get(itemId) ?? []) : [];
  const candidatePaths = mergeUniquePaths(extractCodexFileChangePaths(params), cachedPaths);
  if (
    hasDeniedWritePath(turn, candidatePaths) ||
    mayEditReadOnlyFolder(turn.input, candidatePaths)
  ) {
    return { decision: "decline" };
  }

  const mode = turn.input.target.options.permissionMode;
  // Codex asks before each change in Full access only so that the check above can refuse one.
  if (mode === "full_access") {
    return { decision: "accept" };
  }

  // Beyond `supervised`, edits in the thread's own folder need nobody; anything else asks.
  // `candidatePaths` holds `grantRoot` too.
  const policies = candidatePaths.map((targetPath) =>
    evaluateStudioFileWritePolicy({
      workDir: turn.input.workDir,
      targetPath,
      mode,
      ...writeRootsOf(turn.input),
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    }),
  );
  const gitPolicy = policies.find(
    (policy) => policy.decision === "prompt" && policy.reason === "git_folder_requires_approval",
  );
  const gitPath = gitPolicy?.decision === "prompt" ? gitPolicy.canonicalTarget : null;
  const outsidePaths = policies.flatMap((policy) =>
    policy.decision === "prompt" && policy.reason === "outside_work_dir"
      ? [policy.canonicalTarget]
      : [],
  );
  if (policies.length > 0 && policies.every((policy) => policy.decision === "allow")) {
    return { decision: "accept" };
  }

  const primaryPath = candidatePaths[0] ?? null;
  const mediated = await requestMediatedApproval({
    input: turn.input,
    signal: turn.cancelController.signal,
    kind: "file_write",
    title: clampStudioTitle(
      primaryPath !== null ? `Edit files in ${primaryPath}` : "",
      "Modify files",
    ),
    plainSummary:
      typeof params.reason === "string" && params.reason.trim().length > 0
        ? params.reason.trim()
        : primaryPath !== null
          ? `Codex wants permission to modify ${primaryPath}.`
          : "Codex wants permission to modify files.",
    technicalDetails: candidatePaths.length > 0 ? { ...params, candidatePaths } : params,
    targetPath: primaryPath,
    ...(gitPath !== null
      ? gitFolderQuestion("Codex", gitPath, outsidePaths)
      : outsidePaths.length > 0
        ? outsideFolderQuestion("Codex", outsidePaths)
        : {}),
    inFullAccess: "allow",
  });
  if (mediated.outcome === "approved") {
    return { decision: "accept" };
  }
  return { decision: mediated.outcome === "cancelled" ? "cancel" : "decline" };
};

const handlePermissionsApproval = async (
  turn: ActiveTurnController | undefined,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (!isTurnActive(turn)) {
    return { permissions: {}, scope: "turn" };
  }
  const permissions = isRecord(params.permissions) ? params.permissions : {};
  const hasFileSystem = permissions.fileSystem !== undefined && permissions.fileSystem !== null;
  const hasNetwork = permissions.network !== undefined && permissions.network !== null;

  let sanitizedFileSystem: Record<string, unknown> | undefined;
  let sanitizedNetwork: Record<string, unknown> | undefined;
  let grantedWritePaths: ReadonlyArray<string> = [];
  if (hasFileSystem) {
    const validated = validateCodexFileSystemPermissions(permissions.fileSystem, {
      workDir: turn.input.workDir,
      mode: turn.input.target.options.permissionMode,
      ...writeRootsOf(turn.input),
    });
    if (!validated.ok) {
      return { permissions: {}, scope: "turn" };
    }
    sanitizedFileSystem = validated.sanitizedFileSystem;
    grantedWritePaths = validated.writePaths;
  }
  if (hasNetwork) {
    const validated = validateCodexNetworkPermissions(permissions.network);
    if (!validated.ok) {
      return { permissions: {}, scope: "turn" };
    }
    sanitizedNetwork = validated.sanitizedNetwork;
  }

  const outsideGrantPaths = grantedWritePaths.filter((candidate) => {
    const policy = evaluateStudioFileWritePolicy({
      workDir: turn.input.workDir,
      targetPath: candidate,
      mode: "allow_edits",
      ...writeRootsOf(turn.input),
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    return policy.decision === "prompt";
  });
  const outsideGrantSet = new Set(outsideGrantPaths);
  const visibleGrantPaths = [
    ...outsideGrantPaths,
    ...grantedWritePaths.filter((candidate) => !outsideGrantSet.has(candidate)),
  ];
  const reason =
    typeof params.reason === "string" && params.reason.trim().length > 0
      ? ` (${clipInlineText(params.reason.trim())})`
      : "";
  const grantSummary =
    visibleGrantPaths.length > 0
      ? `Codex wants write access to ${visibleGrantPaths.slice(0, 3).join(", ")}${visibleGrantPaths.length > 3 ? `, and ${visibleGrantPaths.length - 3} more` : ""}${hasNetwork ? " and network access" : ""} for this turn.${reason}`
      : hasNetwork
        ? `Codex wants network access for this turn.${reason}`
        : `Codex wants additional permissions for this turn.${reason}`;
  const mediated = await requestMediatedApproval({
    input: turn.input,
    signal: turn.cancelController.signal,
    kind: hasNetwork && !hasFileSystem ? "network" : hasFileSystem ? "file_write" : "tool",
    title:
      hasNetwork && !hasFileSystem
        ? "Allow network access"
        : outsideGrantPaths.length > 0
          ? "Grant write access outside this folder"
          : "Grant additional permissions",
    plainSummary: grantSummary,
    technicalDetails: params,
    targetPath: visibleGrantPaths[0] ?? null,
    inFullAccess: "allow",
  });
  if (mediated.outcome !== "approved") {
    return { permissions: {}, scope: "turn" };
  }
  const granted: Record<string, unknown> = {};
  if (sanitizedNetwork !== undefined) {
    // Reconstructed strictly from validated fields — never echo untrusted `network` verbatim.
    granted.network = sanitizedNetwork;
  }
  if (sanitizedFileSystem !== undefined) {
    // Reconstructed strictly from validated fields — never echo untrusted `fileSystem` verbatim.
    granted.fileSystem = sanitizedFileSystem;
  }
  // Always scope to `"turn"`, never `"session"`.
  return { permissions: granted, scope: "turn" };
};

export const createCodexTurnRouter = (): CodexTurnRouter => {
  const rateLimits = makeCodexRateLimits();
  const activeTurnsByTurnId = new Map<string, ActiveTurnController>();
  const pendingTurnByThread = new Map<string, ActiveTurnController>();
  const retiredTurnIds = new Set<string>();
  const threadStartLocks = new Map<string, Promise<void>>();

  const recordRetiredTurnId = (turnId: string) => {
    retiredTurnIds.add(turnId);
    if (retiredTurnIds.size > maxRetiredTurnIds) {
      const oldest = retiredTurnIds.values().next().value;
      if (oldest !== undefined) {
        retiredTurnIds.delete(oldest);
      }
    }
  };

  const resolveTurn = (params: Record<string, unknown>): ActiveTurnController | undefined => {
    const incomingTurnId = extractTurnId(params);
    const incomingThreadId =
      typeof params.threadId === "string" && params.threadId.length > 0
        ? params.threadId
        : undefined;
    if (incomingTurnId !== undefined) {
      if (retiredTurnIds.has(incomingTurnId)) {
        return undefined;
      }
      const direct = activeTurnsByTurnId.get(incomingTurnId);
      if (direct !== undefined) {
        // Reject contradictory `(threadId, turnId)` ownership so a mismatched
        // notification or approval can never route across concurrent chats.
        if (incomingThreadId !== undefined && direct.threadId !== incomingThreadId) {
          return undefined;
        }
        return direct;
      }
    }
    if (incomingThreadId !== undefined) {
      const pending = pendingTurnByThread.get(incomingThreadId);
      if (pending !== undefined) {
        if (incomingTurnId !== undefined) {
          if (pending.turnId !== undefined && pending.turnId !== incomingTurnId) {
            return undefined;
          }
          if (pending.turnId === undefined) {
            const existingOwner = activeTurnsByTurnId.get(incomingTurnId);
            if (existingOwner !== undefined && existingOwner !== pending) {
              return undefined;
            }
            pending.turnId = incomingTurnId;
            activeTurnsByTurnId.set(incomingTurnId, pending);
          }
        }
        return pending;
      }
    }
    return undefined;
  };

  return {
    beginTurnStart: async (threadId, controller, signal) => {
      if (signal.aborted) {
        return null;
      }
      while (true) {
        const prev = threadStartLocks.get(threadId);
        if (prev === undefined) {
          break;
        }
        const raced = await raceWithAbort(prev, signal);
        if (raced.aborted || signal.aborted) {
          return null;
        }
      }
      let releaseLock!: () => void;
      const nextLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      threadStartLocks.set(threadId, nextLock);
      pendingTurnByThread.set(threadId, controller);

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        if (pendingTurnByThread.get(threadId) === controller) {
          pendingTurnByThread.delete(threadId);
        }
        if (threadStartLocks.get(threadId) === nextLock) {
          threadStartLocks.delete(threadId);
        }
        releaseLock();
      };
    },

    confirmTurnId: (threadId, controller, turnId) => {
      if (controller.settled) {
        recordRetiredTurnId(turnId);
        return;
      }
      if (pendingTurnByThread.get(threadId) === controller) {
        pendingTurnByThread.delete(threadId);
      }
      if (controller.turnId !== undefined && controller.turnId !== turnId) {
        activeTurnsByTurnId.delete(controller.turnId);
        recordRetiredTurnId(controller.turnId);
      }
      controller.turnId = turnId;
      activeTurnsByTurnId.set(turnId, controller);
    },

    recordRetiredTurnId,

    unregisterTurn: (controller) => {
      if (pendingTurnByThread.get(controller.threadId) === controller) {
        pendingTurnByThread.delete(controller.threadId);
      }
      if (controller.turnId !== undefined) {
        if (activeTurnsByTurnId.get(controller.turnId) === controller) {
          activeTurnsByTurnId.delete(controller.turnId);
        }
        recordRetiredTurnId(controller.turnId);
      }
    },

    failAllTurns: (reason) => {
      const allTurns = new Set<ActiveTurnController>([
        ...activeTurnsByTurnId.values(),
        ...pendingTurnByThread.values(),
      ]);
      activeTurnsByTurnId.clear();
      pendingTurnByThread.clear();
      for (const turn of allTurns) {
        if (!turn.cancelController.signal.aborted) {
          turn.cancelController.abort(reason);
        }
        if (!turn.settled) {
          turn.settle(
            turn.isUserCancelled()
              ? { status: "cancelled" }
              : {
                  status: "failed",
                  errorCode: "codex_server_exited",
                  errorMessage: "Codex app-server stopped unexpectedly.",
                },
          );
        }
      }
    },

    handleServerRequest: async (request) => {
      const params = isRecord(request.params) ? request.params : {};
      const turn = resolveTurn(params);
      if (isTurnActive(turn)) {
        const toolCall = tryHandleStudioToolRpcRequest(turn.input, request);
        if (toolCall !== undefined) {
          return toolCall;
        }
      }
      switch (request.method) {
        case "item/commandExecution/requestApproval":
        case "execCommandApproval":
          return handleCommandApproval(turn, params);
        case "item/fileChange/requestApproval":
        case "applyPatchApproval":
          return handleFileChangeApproval(turn, params);
        case "item/permissions/requestApproval":
          return handlePermissionsApproval(turn, params);
        case "mcpServer/elicitation/request":
          return handleMcpRequest(turn, params, request.id);
        case "item/tool/requestUserInput":
          return { answers: {} };
        case "item/tool/call":
          return {
            contentItems: [
              {
                type: "inputText",
                text: JSON.stringify({
                  ok: false,
                  error: "not_found",
                  message:
                    "Tool call declined because the turn is inactive or the tool is unsupported.",
                }),
              },
            ],
            success: false,
          };
        default:
          return { decision: "decline" };
      }
    },

    handleNotification: (notification) => {
      const params = isRecord(notification.params) ? notification.params : {};
      if (notification.method === "account/rateLimits/updated") {
        rateLimits.sees(params.rateLimits);
        return;
      }
      const turn = resolveTurn(params);
      if (turn === undefined || turn.settled) {
        return;
      }

      if (
        notification.method === "item/agentMessage/delta" &&
        typeof params.delta === "string" &&
        params.delta.length > 0
      ) {
        if (typeof params.itemId === "string" && params.itemId.length > 0) {
          turn.streamedAgentMessageIds.add(params.itemId);
        } else {
          turn.hasUnkeyedAgentDelta = true;
        }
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

      if (notification.method === "item/fileChange/patchUpdated") {
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        if (itemId !== undefined) {
          const nextPaths = extractCodexFileChangePaths(params);
          if (nextPaths.length > 0) {
            const prev = turn.fileChangePathsByItemId.get(itemId) ?? [];
            turn.fileChangePathsByItemId.set(itemId, mergeUniquePaths(prev, nextPaths));
          }
        }
        return;
      }

      if (
        (notification.method === "item/started" || notification.method === "item/completed") &&
        isRecord(params.item)
      ) {
        const item = params.item;
        if (item.type === "fileChange" && typeof item.id === "string" && item.id.length > 0) {
          const paths = extractCodexFileChangePaths(item);
          if (paths.length > 0) {
            const prev = turn.fileChangePathsByItemId.get(item.id) ?? [];
            turn.fileChangePathsByItemId.set(item.id, mergeUniquePaths(prev, paths));
          }
        }
        if (
          notification.method === "item/completed" &&
          item.type === "agentMessage" &&
          typeof item.text === "string" &&
          item.text.length > 0 &&
          !turn.hasUnkeyedAgentDelta &&
          (typeof item.id !== "string" || !turn.streamedAgentMessageIds.has(item.id))
        ) {
          turn.input.emitter.emitTextDelta(item.text);
          return;
        }
        const activity = mapCodexItemActivity(
          item,
          notification.method === "item/started" ? "running" : "completed",
          turn.connections?.serverName,
        );
        if (activity !== null) {
          turn.input.emitter.emitActivity(
            activity,
            codexToolCallOf(item, turn.connections?.serverName),
          );
        }
        return;
      }

      if (notification.method === "turn/completed") {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const status = typeof turnObj.status === "string" ? turnObj.status : "completed";
        if (status === "interrupted" || status === "cancelled") {
          turn.settle({ status: "cancelled" });
        } else if (status === "failed") {
          const errorObj = isRecord(turnObj.error) ? turnObj.error : undefined;
          const errMsg =
            errorObj !== undefined && typeof errorObj.message === "string"
              ? errorObj.message
              : "Codex turn failed.";
          const authExpired = isCodexAuthError(errorObj?.codexErrorInfo, errMsg);
          turn.settle({
            status: "failed",
            errorCode: authExpired ? "provider_signed_out" : "codex_turn_failed",
            errorMessage: errMsg,
            limit: authExpired
              ? null
              : codexLimitOf(
                  errorObj,
                  rateLimits.newestFor(turn.input.target.model, errMsg),
                  turn.input.target.model,
                ),
          });
        } else {
          turn.settle({ status: "completed" });
        }
      }
    },
  };
};
