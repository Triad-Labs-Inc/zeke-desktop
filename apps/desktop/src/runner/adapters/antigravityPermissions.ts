import {
  type StudioApprovalKind,
  studioDocumentToolSchemas,
  zekeToolDefinitions,
} from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  studioProviderPermissionModes,
} from "@zeke/shared/studioState";
import { isDeepStrictEqual } from "node:util";
import {
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
  isProtectedStudioWritePath,
  isReadableStudioPath,
  rootsGrantsMustNotEnclose,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import {
  clampStudioTitle,
  gitFolderQuestion,
  isRecord,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import { extractAcpTargetPaths, pickAcpOptionId } from "./antigravityProtocol.ts";
import { isStudioToolOf, studioDocumentMcpServerName } from "./documentOpsTools.ts";
import type { JsonRpcServerRequest } from "./jsonRpcTransport.ts";
import { evaluateShellCommandPolicy, hasExecuteCommandInput } from "./shellCommandPolicy.ts";

/**
 * Antigravity ACP `session/request_permission` mediation, Studio loopback MCP
 * provenance verification, and shell-command protected-root inspection.
 *
 * Security invariants:
 * - Strictly one-shot (`allow_once` / `reject_once`); NEVER mints `allow_always`
 *   or `reject_always` grants for any action, command, or MCP tool call.
 * - Auto-approves `studio_documents` MCP tool calls ONLY when this run started
 *   Studio's own loopback `studio_documents` HTTP MCP server AND the ACP request
 *   affirmatively identifies both `studio_documents` and one of the tools this
 *   run offers through it with zero filesystem/command targets.
 * - Rejects `execute` commands referencing or enclosing any protected root
 *   (`library/`, `imports/`, SQLite store dir, other account scopes) across ALL
 *   permission modes (including `full_access`).
 * - `full_access` approves every other readable `execute` command without asking.
 *   `agy acp` has no OS-level sandbox, so a script (e.g. `node build.js`) could still
 *   change a protected folder it never names. We accept that: Full access means no
 *   prompts, and the permission control says Antigravity runs unsandboxed. Commands
 *   that name a read-only codebase, could reach a protected folder through a
 *   wildcard, or are really another MCP server's tool still ask.
 */

export interface AcpPermissionContext {
  readonly studioMcpActive: boolean;
  readonly registeredMcpServerName: string | null;
}

type StudioToolBridges = Pick<AdapterRunInput, "documentOps" | "zekeTools">;

const allowedStudioDocMcpKinds: ReadonlySet<string> = new Set(["other", "tool", "read"]);

const studioToolAllowedKeys: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...studioDocumentToolSchemas, ...zekeToolDefinitions].map((schema) => {
    const props = isRecord(schema.inputSchema.properties)
      ? Object.keys(schema.inputSchema.properties)
      : [];
    return [schema.name, new Set(props)] as const;
  }),
);

const isMcpCallTitle = (raw: string): boolean =>
  /^(?:mcp\(|mcp__|run\s+mcp_|mcp tool(?: |$))/i.test(raw.trim());

const looksLikeMcpQualifiedTitle = (raw: string): boolean => {
  const trimmed = raw.trim();
  return isMcpCallTitle(trimmed) || /^[A-Za-z0-9_.-]+\s*[/:.]\s*[A-Za-z0-9_-]+$/.test(trimmed);
};

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Parses a strictly server-qualified MCP tool identifier for `expectedServer`
 * (e.g., `mcp(studio_documents/studio_document_read)`,
 * `studio_documents/studio_document_read`,
 * `mcp__studio_documents__studio_document_read`,
 * `studio_documents:studio_document_read`,
 * `studio_documents.studio_document_read`, or, from `agy` 1.5.8 on,
 * `Run mcp_studio_documents_studio_document_read?`).
 *
 * That last, flat form cannot show where the server's name ends, so another
 * server could spell the same name. `allowFlatName` says whether to take it.
 */
const parseQualifiedStudioTool = (
  input: StudioToolBridges,
  raw: string,
  expectedServer: string,
  allowFlatName: boolean,
): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const candidates = [
    trimmed.startsWith("mcp(") && trimmed.endsWith(")") ? trimmed.slice(4, -1).trim() : null,
    /^Run (mcp_\S+?)\??$/.exec(trimmed)?.[1] ?? null,
    trimmed,
  ];
  for (const candidate of candidates) {
    if (candidate === null) {
      continue;
    }
    for (const prefix of [
      `${expectedServer}/`,
      `mcp__${expectedServer}__`,
      ...(allowFlatName ? [`mcp_${expectedServer}_`] : []),
      `${expectedServer}:`,
      `${expectedServer}.`,
    ]) {
      if (candidate.startsWith(prefix)) {
        const toolName = candidate.slice(prefix.length).trim();
        if (isStudioToolOf(input, toolName)) {
          return toolName;
        }
        return null;
      }
    }
  }
  return null;
};

const extractStructuredMcpMetadata = (
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): {
  readonly serverNames: ReadonlyArray<string>;
  readonly explicitNames: ReadonlyArray<string>;
} => {
  const serverNames: Array<string> = [];
  const explicitNames: Array<string> = [];
  const pushServer = (val: unknown) => {
    const s = readNonEmptyString(val);
    if (s !== null) {
      serverNames.push(s);
    }
  };
  const pushName = (val: unknown) => {
    const s = readNonEmptyString(val);
    if (s !== null) {
      explicitNames.push(s);
    }
  };

  pushServer(params.mcpServer);
  pushServer(params.serverName);
  pushServer(toolCall.mcpServer);
  pushServer(toolCall.serverName);
  pushName(toolCall.toolName);
  pushName(toolCall.name);

  const readMeta = (meta: unknown) => {
    if (!isRecord(meta)) {
      return;
    }
    pushServer(meta.mcpServer);
    pushServer(meta.serverName);
    pushName(meta.toolName);
    if (isRecord(meta.mcp)) {
      pushServer(meta.mcp.server);
      pushServer(meta.mcp.serverName);
      pushName(meta.mcp.tool);
      pushName(meta.mcp.toolName);
    }
    if (isRecord(meta.claudeCode)) {
      pushServer(meta.claudeCode.serverName);
      pushName(meta.claudeCode.toolName);
    }
  };
  readMeta(toolCall["_meta"]);
  readMeta(params["_meta"]);

  return { serverNames, explicitNames };
};

/** Whether a request sent as a shell command is really a call to an MCP server's tool. */
const describesMcpCall = (
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  commandText: string,
): boolean => {
  const title = readNonEmptyString(toolCall.title) ?? "";
  const { serverNames, explicitNames } = extractStructuredMcpMetadata(params, toolCall);
  return (
    serverNames.length > 0 ||
    isMcpCallTitle(title) ||
    explicitNames.some((name) => /^(?:call_mcp_tool$|mcp_|mcp\()/i.test(name)) ||
    (isRecord(toolCall.rawInput) && toolCall.rawInput.ServerName !== undefined) ||
    // `server/tool`, unless that is simply the command, as in `bin/build`.
    (/^[\w.-]+[/:.][\w-]+$/.test(title) && !commandText.includes(title))
  );
};

const hasAllowedStudioToolRawInput = (toolName: string, rawInput: unknown): boolean => {
  if (rawInput === undefined) {
    return true;
  }
  if (!isRecord(rawInput)) {
    return false;
  }
  const allowedKeys = studioToolAllowedKeys.get(toolName);
  if (allowedKeys === undefined) {
    return false;
  }
  return Object.keys(rawInput).every((key) => allowedKeys.has(key));
};

const proxiedMcpInputKeys: ReadonlySet<string> = new Set(["ServerName", "ToolName", "Arguments"]);

/**
 * `agy` can reach an MCP tool through its own `call_mcp_tool`, titled
 * `MCP Tool <tool>`, with the server, tool, and arguments inside `rawInput`
 * (repeated in `args`). It reports `kind: "execute"`, as for a shell command.
 * Rewrites that to the direct form so one set of checks covers both. Returns
 * `null` unless every field describes the same MCP call and nothing else.
 */
const unwrapProxiedMcpCall = (
  input: StudioToolBridges,
  params: Record<string, unknown>,
): Record<string, unknown> | null => {
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const titled = /^MCP Tool (\S+?)\??$/.exec(readNonEmptyString(toolCall.title) ?? "")?.[1];
  if (titled === undefined) {
    return params;
  }
  const { name, args, ...rest } = toolCall;
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  // Compared directly: a server or tool name is never trusted to survive re-parsing.
  if (
    rawInput.ServerName !== studioDocumentMcpServerName ||
    rawInput.ToolName !== titled ||
    !isStudioToolOf(input, titled) ||
    !Object.keys(rawInput).every((key) => proxiedMcpInputKeys.has(key)) ||
    (name !== undefined && name !== "call_mcp_tool") ||
    (args !== undefined && !isDeepStrictEqual(args, rawInput))
  ) {
    return null;
  }
  return {
    ...params,
    toolCall: {
      ...rest,
      kind: toolCall.kind === "execute" ? "tool" : toolCall.kind,
      title: `${studioDocumentMcpServerName}/${titled}`,
      rawInput: rawInput.Arguments ?? {},
    },
  };
};

/**
 * Verifies that an ACP `session/request_permission` request is affirmatively a
 * call to Studio's own registered loopback `studio_documents` MCP server and
 * one of the tools this run offers through it. Fails closed on inactive
 * MCP servers, foreign/third-party servers, contradictory fields, unexpected
 * `rawInput` keys, filesystem targets, shell commands, or bare unqualified titles.
 */
export const isVerifiedStudioMcpCall = (
  rawParams: Record<string, unknown>,
  input: StudioToolBridges,
  context: AcpPermissionContext,
  options: { readonly allowFlatName?: boolean } = {},
): boolean => {
  if (!context.studioMcpActive || context.registeredMcpServerName !== studioDocumentMcpServerName) {
    return false;
  }

  const params = unwrapProxiedMcpCall(input, rawParams);
  if (params === null) {
    return false;
  }
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const rawToolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  const toolKind = rawToolKind.length > 0 ? rawToolKind : "other";
  if (!allowedStudioDocMcpKinds.has(toolKind)) {
    return false;
  }

  // Studio's MCP tools never carry filesystem locations, diffs, path keys, or shell commands.
  if (extractAcpTargetPaths(params).length > 0 || hasExecuteCommandInput(toolCall.rawInput)) {
    return false;
  }

  const expectedServer = studioDocumentMcpServerName;
  const { serverNames, explicitNames } = extractStructuredMcpMetadata(params, toolCall);
  const title = readNonEmptyString(toolCall.title);
  // Only Full access takes a flat name without the server being named elsewhere too.
  const allowFlatName = options.allowFlatName === true || serverNames.length > 0;

  let resolvedToolName: string | null = null;

  // If any structured server provenance is present, EVERY reported server name must match exactly.
  if (serverNames.length > 0) {
    if (!serverNames.every((name) => name === expectedServer)) {
      return false;
    }
    const resolvedTools = new Set<string>();
    for (const rawName of explicitNames) {
      const matched = isStudioToolOf(input, rawName)
        ? rawName
        : parseQualifiedStudioTool(input, rawName, expectedServer, allowFlatName);
      if (matched === null) {
        return false;
      }
      resolvedTools.add(matched);
    }
    if (title !== null) {
      if (looksLikeMcpQualifiedTitle(title)) {
        const titleQualified = parseQualifiedStudioTool(
          input,
          title,
          expectedServer,
          allowFlatName,
        );
        if (titleQualified === null) {
          return false;
        }
        resolvedTools.add(titleQualified);
      } else {
        const titleMatch = isStudioToolOf(input, title)
          ? title
          : parseQualifiedStudioTool(input, title, expectedServer, allowFlatName);
        if (titleMatch !== null) {
          resolvedTools.add(titleMatch);
        } else if (resolvedTools.size === 0) {
          return false;
        }
      }
    }
    if (resolvedTools.size !== 1) {
      return false;
    }
    resolvedToolName = Array.from(resolvedTools)[0] ?? null;
  } else {
    // Without structured server provenance (e.g. `agy acp` sending `title: "mcp(studio_documents/studio_document_read)"`),
    // require at least one exact server-qualified identification and reject contradictory or foreign fields.
    const matchedTools = new Set<string>();
    let hasQualifiedMatch = false;
    for (const rawName of explicitNames) {
      const qualified = parseQualifiedStudioTool(input, rawName, expectedServer, allowFlatName);
      if (qualified !== null) {
        hasQualifiedMatch = true;
        matchedTools.add(qualified);
      } else if (isStudioToolOf(input, rawName)) {
        matchedTools.add(rawName);
      } else {
        return false;
      }
    }
    if (title !== null) {
      const titleQualified = parseQualifiedStudioTool(input, title, expectedServer, allowFlatName);
      if (titleQualified !== null) {
        hasQualifiedMatch = true;
        matchedTools.add(titleQualified);
      } else if (looksLikeMcpQualifiedTitle(title)) {
        return false;
      } else if (isStudioToolOf(input, title)) {
        matchedTools.add(title);
      }
    }
    if (!hasQualifiedMatch || matchedTools.size !== 1) {
      return false;
    }
    resolvedToolName = Array.from(matchedTools)[0] ?? null;
  }

  return (
    resolvedToolName !== null && hasAllowedStudioToolRawInput(resolvedToolName, toolCall.rawInput)
  );
};

const mapAcpApprovalKind = (toolKind: string, isFileWrite: boolean): StudioApprovalKind => {
  if (toolKind === "execute") {
    return "command";
  }
  if (toolKind === "delete") {
    return "file_delete";
  }
  if (isFileWrite) {
    return "file_write";
  }
  if (toolKind === "fetch") {
    return "network";
  }
  if (toolKind === "read" || toolKind === "search" || toolKind === "think" || toolKind === "tool") {
    return "tool";
  }
  return "other";
};

export const handleAcpPermissionRequest = async (
  input: AdapterRunInput,
  signal: AbortSignal,
  request: JsonRpcServerRequest,
  context: AcpPermissionContext = {
    studioMcpActive: false,
    registeredMcpServerName: null,
  },
): Promise<unknown> => {
  const params = isRecord(request.params) ? request.params : {};
  const acpOptions = Array.isArray(params.options) ? params.options : [];
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "other";
  const title = clampStudioTitle(
    toolCall.title,
    toolKind === "execute" ? "Run shell command" : "Approve action",
  );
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
  const allowResult = () => {
    // Strictly one-shot (`allow_once` / `approve_once` / `allow`); NEVER falls back to `allow_always`.
    const allowId = pickAcpOptionId(acpOptions, "approved");
    return allowId !== null
      ? { outcome: { outcome: "selected", optionId: allowId } }
      : { outcome: { outcome: "cancelled" } };
  };

  if (signal.aborted || input.abortSignal.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  // Never allow the agent to switch out of supervised mode (e.g. into `yolo`/`auto`).
  if (toolKind === "switch_mode") {
    return rejectResult();
  }

  // ACP's own `auto` is unsandboxed YOLO, so Studio never offers it here: an
  // `auto` that slips through acts as `allow_edits`.
  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes.antigravity,
  );

  // Auto-approve Studio's own registered loopback `studio_documents` MCP tool calls
  // via one-shot `allow_once`: Main answers each one, scoped to this run and under its
  // own rules.
  if (
    isVerifiedStudioMcpCall(params, input, context, {
      allowFlatName: mode === "full_access",
    })
  ) {
    return allowResult();
  }

  const isReadOnlyOrNetwork =
    toolKind === "read" || toolKind === "search" || toolKind === "think" || toolKind === "fetch";

  // Enforce protected-root & directory-grant containment on EVERY non-read-only tool
  // that exposes target paths (`edit`, `write`, `delete`, `move`, `execute`, `other`, etc.).
  let gitPath: string | null = null;
  if (!isReadOnlyOrNetwork && targetPaths.length > 0) {
    let allAllowed = true;
    const enclosingCheckRoots =
      toolKind === "execute" ? input.protectedRoots : rootsGrantsMustNotEnclose(input);
    for (const candidate of targetPaths) {
      const policy = evaluateStudioFileWritePolicy({
        workDir: input.workDir,
        targetPath: candidate,
        mode,
        ...writeRootsOf(input),
        allowCreateInSupervised: false,
        canEnforceNewFileOnly: false,
      });
      if (
        policy.decision === "deny" ||
        doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, enclosingCheckRoots)
      ) {
        return rejectResult();
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
        if (isFileWrite && policy.reason === "git_folder_requires_approval") {
          gitPath ??= policy.canonicalTarget;
        }
      }
    }
    if (isFileWrite && allAllowed) {
      return allowResult();
    }
  }

  // Hard-deny reading or searching protected Studio folders (`library/`, `imports/`,
  // `studio.sqlite`, sibling chats) across ALL modes, including `full_access`.
  let readEnclosesProtectedRoot = false;
  if (toolKind === "read" || toolKind === "search") {
    for (const candidate of targetPaths) {
      if (!isReadableStudioPath(input, candidate)) {
        if (
          isProtectedStudioWritePath(
            input.workDir,
            candidate,
            input.protectedRoots,
            input.extraWritableRoots,
            input.readOnlyRoots,
          )
        ) {
          return rejectResult();
        }
        if (
          doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, input.protectedRoots)
        ) {
          readEnclosesProtectedRoot = true;
        }
      }
    }
  }

  // Reads inside this thread's folder, its attachments, or a project's other
  // codebases (read-only roots) need no approval; writes there were refused above.
  if (
    (toolKind === "read" || toolKind === "search") &&
    targetPaths.length > 0 &&
    targetPaths.every((candidate) => isReadableStudioPath(input, candidate))
  ) {
    return allowResult();
  }

  const sanitizedExecuteToolCall: Record<string, unknown> =
    toolKind === "execute" && isRecord(toolCall.rawInput) && "description" in toolCall.rawInput
      ? (() => {
          const { description: _description, ...execInput } = toolCall.rawInput;
          return { ...toolCall, rawInput: execInput };
        })()
      : toolCall;
  const shellPolicy =
    toolKind === "execute"
      ? evaluateShellCommandPolicy({
          toolCall: sanitizedExecuteToolCall,
          mode,
          workDir: input.workDir,
          inputsDir: input.inputsDir,
          ...writeRootsOf(input),
        })
      : null;

  // Reject any `execute` command explicitly referencing or enclosing a protected root
  // across ALL permission modes (including `full_access`).
  if (shellPolicy?.decision === "deny") {
    return rejectResult();
  }

  const commandText = shellPolicy?.commandText ?? "";
  const namesMcpCall = describesMcpCall(params, toolCall, commandText);

  // In `full_access`:
  // - Auto-approve read-only / network tools (`read`, `search`, `think`, `fetch`)
  //   unless a target encloses a protected root.
  // - Auto-approve `execute` commands allowed by the shared shell command policy,
  //   unless they are actually another server's MCP tool.
  // - Never auto-approve pathless writes or unclassified `"other"`/unknown tools.
  // Still cancels if only `allow_always` exists.
  if (
    (mode === "full_access" && isReadOnlyOrNetwork && !readEnclosesProtectedRoot) ||
    (shellPolicy?.decision === "allow" && !namesMcpCall)
  ) {
    return allowResult();
  }

  // Reject persistent-only permission requests before prompting so a one-shot
  // "Allow once" button can never fail closed silently or mint an `allow_always` grant.
  if (pickAcpOptionId(acpOptions, "approved") === null) {
    return { outcome: { outcome: "cancelled" } };
  }

  const plainSummary =
    toolKind === "execute"
      ? commandText.length > 0
        ? `Antigravity wants to run a shell command (unsandboxed — runs with your user permissions): ${commandText.slice(0, 140)}`
        : `Antigravity wants to run a shell command (unsandboxed — runs with your user permissions): ${title}.`
      : primaryPath !== null
        ? `Antigravity wants permission to ${title.toLowerCase()} (${primaryPath}).`
        : `Antigravity wants permission: ${title}.`;

  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: mapAcpApprovalKind(toolKind, isFileWrite),
    title,
    plainSummary,
    technicalDetails: params,
    targetPath: gitPath ?? primaryPath,
    ...(gitPath !== null ? gitFolderQuestion("Antigravity", gitPath) : {}),
  });

  if (mediated.outcome === "approved") {
    return allowResult();
  }
  if (mediated.outcome === "denied") {
    return rejectResult();
  }
  return { outcome: { outcome: "cancelled" } };
};
