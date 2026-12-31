import {
  type StudioApprovalKind,
  studioDocumentToolSchemas,
  zekeToolDefinitions,
} from "@zeke/shared";
import { isDeepStrictEqual } from "node:util";
import {
  doesGrantEncloseReadOnlyRoot,
  evaluateStudioFileWritePolicy,
  isReadableStudioPath,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  doesCommandNamePrivateFolder,
  doesSearchReachPrivateFolder,
  isPrivateStudioPath,
} from "../../studio/privateFolders.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import {
  clampStudioTitle,
  gitFolderQuestion,
  isRecord,
  mayEditReadOnlyFolder,
  outsideFolderQuestion,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import { extractAcpTargetPaths, pickAcpOptionId } from "./antigravityProtocol.ts";
import { isStudioToolOf, withPlainServerName } from "./documentOpsTools.ts";
import type { JsonRpcServerRequest } from "./jsonRpcTransport.ts";
import type { RunGateway } from "./runGateway.ts";
import { extractShellCommandText, hasExecuteCommandInput } from "./toolCallText.ts";

/**
 * Antigravity ACP `session/request_permission` mediation and Studio loopback
 * MCP provenance verification.
 *
 * Security invariants:
 * - Strictly one-shot (`allow_once` / `reject_once`); NEVER mints `allow_always`
 *   or `reject_always` grants for any action, command, or MCP tool call.
 * - Auto-approves Studio's own MCP tool calls ONLY when this run started its
 *   loopback HTTP MCP server AND the ACP request affirmatively identifies both
 *   the name THIS run registered that server under (never plain
 *   `studio_documents`, nor another run's) and one of the tools this run offers
 *   through it with zero filesystem/command targets.
 * - Lets a call to the run's own connected apps' gateway through in every mode, as main
 *   asks about those itself. It is held to the names alone: an app's tool may well take a
 *   path or a command.
 * - Refuses direct edits targeting or enclosing `readOnlyRoots` across ALL
 *   permission modes (including `full_access`) whenever `agy` asks Studio.
 * - In `auto`, `agy` reviews its own actions and sends only what it wants a person to see.
 *   In the other modes it asks about everything and Studio answers by the mode.
 * - `full_access` never asks for a permission; only `agy`'s own questions still reach the
 *   person.
 */

export interface AcpPermissionContext {
  readonly studioMcpActive: boolean;
  readonly registeredMcpServerName: string | null;
  readonly gateway?: Pick<RunGateway, "name" | "toolNames">;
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
 * What follows `expectedServer` in a strictly server-qualified MCP tool identifier
 * (e.g., `mcp(<server>/studio_document_read)`, `<server>/studio_document_read`,
 * `mcp__<server>__studio_document_read`, `<server>:studio_document_read`,
 * `<server>.studio_document_read`, or, from `agy` 1.5.8 on,
 * `Run mcp_<server>_studio_document_read?`).
 *
 * That last, flat form cannot show where the server's name ends, so another
 * server could spell the same name. `allowFlatName` says whether to take it.
 */
const parseQualifiedTool = (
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
        return candidate.slice(prefix.length).trim();
      }
    }
  }
  return null;
};

const parseQualifiedStudioTool = (
  input: StudioToolBridges,
  raw: string,
  expectedServer: string,
  allowFlatName: boolean,
): string | null => {
  const toolName = parseQualifiedTool(raw, expectedServer, allowFlatName);
  return toolName !== null && isStudioToolOf(input, toolName) ? toolName : null;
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
  params: Record<string, unknown>,
  expectedServer: string,
  isTool: (name: string) => boolean,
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
    rawInput.ServerName !== expectedServer ||
    rawInput.ToolName !== titled ||
    !isTool(titled) ||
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
      title: `${expectedServer}/${titled}`,
      rawInput: rawInput.Arguments ?? {},
    },
  };
};

/**
 * Verifies that an ACP `session/request_permission` request is affirmatively a
 * call to Studio's own loopback MCP server, by the name this run registered it
 * under, and one of the tools this run offers through it. Fails closed on inactive
 * MCP servers, foreign/third-party servers, contradictory fields, unexpected
 * `rawInput` keys, filesystem targets, shell commands, or bare unqualified titles.
 */
export const isVerifiedStudioMcpCall = (
  rawParams: Record<string, unknown>,
  input: StudioToolBridges,
  context: AcpPermissionContext,
  options: { readonly allowFlatName?: boolean } = {},
): boolean => {
  const expectedServer = context.registeredMcpServerName;
  if (!context.studioMcpActive || expectedServer === null) {
    return false;
  }

  const params = unwrapProxiedMcpCall(rawParams, expectedServer, (name) =>
    isStudioToolOf(input, name),
  );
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
    // Without structured server provenance (e.g. `agy acp` sending `title: "mcp(<server>/studio_document_read)"`),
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

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/** `agy` asks its own questions as permission requests, so allowing one would answer it. */
const isAgentsQuestion = ({ toolCallId }: Record<string, unknown>): boolean =>
  typeof toolCallId === "string" && toolCallId.startsWith("interaction_");

/**
 * Verifies that a request is a call to one of `tools` on this run's own gateway. Every name in
 * it must say so, and one must name the server. That may be `mcp_<server>_<tool>`: see
 * `newGatewayName` for why no other server can spell it.
 */
export const isVerifiedGatewayCall = (
  rawParams: Record<string, unknown>,
  server: string,
  tools: ReadonlySet<string>,
): boolean => {
  const params = unwrapProxiedMcpCall(rawParams, server, (name) => tools.has(name));
  if (params === null) return false;
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const kind = readNonEmptyString(toolCall.kind)?.toLowerCase() ?? "other";
  // A command's title is the model's own words, and so is a question's.
  if (!allowedStudioDocMcpKinds.has(kind) || isAgentsQuestion(toolCall)) return false;
  // A file tool's request carries these. `agy` sends a call to an MCP tool without them.
  if ([toolCall.locations, toolCall.content].some((value) => !isEmpty(value))) return false;

  const { serverNames, explicitNames } = extractStructuredMcpMetadata(params, toolCall);
  const title = readNonEmptyString(toolCall.title);
  const names = (title === null ? explicitNames : [...explicitNames, title]).map((given) => ({
    given,
    qualified: parseQualifiedTool(given, server, true),
  }));
  const named = new Set(names.map(({ given, qualified }) => qualified ?? given));
  return (
    serverNames.every((name) => name === server) &&
    (serverNames.length > 0 || names.some(({ qualified }) => qualified !== null)) &&
    named.size === 1 &&
    Array.from(named).every((name) => tools.has(name))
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
  const reportedTitle = clampStudioTitle(
    toolCall.title,
    toolKind === "execute" ? "Run shell command" : "Approve action",
  );
  const title =
    context.registeredMcpServerName === null
      ? reportedTitle
      : withPlainServerName(reportedTitle, context.registeredMcpServerName);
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

  // Never let the agent change the mode Studio started it in.
  if (toolKind === "switch_mode") {
    return rejectResult();
  }

  const mode = input.target.options.permissionMode;

  // Auto-approve calls to Studio's own registered loopback MCP server
  // via one-shot `allow_once`: Main answers each one, scoped to this run and under its
  // own rules.
  if (
    isVerifiedStudioMcpCall(params, input, context, {
      allowFlatName: mode === "full_access",
    })
  ) {
    return allowResult();
  }

  const { gateway } = context;
  if (
    gateway !== undefined &&
    // Main is asked what the run may call, so only for a request that could be one.
    JSON.stringify(params).includes(gateway.name) &&
    isVerifiedGatewayCall(params, gateway.name, await gateway.toolNames())
  ) {
    return allowResult();
  }

  if (
    targetPaths.some((candidate) =>
      toolKind === "search"
        ? doesSearchReachPrivateFolder(input, candidate)
        : isPrivateStudioPath(input, candidate),
    ) ||
    (toolKind === "execute" &&
      doesCommandNamePrivateFolder(input, extractShellCommandText(toolCall)))
  ) {
    return rejectResult();
  }

  if (isFileWrite && mayEditReadOnlyFolder(input, targetPaths)) {
    return rejectResult();
  }

  let gitPath: string | null = null;
  const outsidePaths: Array<string> = [];
  const mayChangeFiles = !["read", "search", "think", "fetch", "execute"].includes(toolKind);
  if (mayChangeFiles && targetPaths.length > 0) {
    let allAllowed = true;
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
        doesGrantEncloseReadOnlyRoot(candidate, input.workDir, input.readOnlyRoots ?? [])
      ) {
        return rejectResult();
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
        if (isFileWrite && policy.reason === "git_folder_requires_approval") {
          gitPath ??= policy.canonicalTarget;
        } else if (isFileWrite && policy.reason === "outside_work_dir") {
          outsidePaths.push(policy.canonicalTarget);
        }
      }
    }
    if (isFileWrite && allAllowed && mode !== "auto") {
      return allowResult();
    }
  }

  // In Auto `agy` settles the ordinary ones itself, so one it asks about is for the person.
  // Otherwise reads inside this thread's folder, its attachments, or a project's other
  // codebases (read-only roots) need no approval; writes there were refused above.
  if (
    mode !== "auto" &&
    (toolKind === "read" || toolKind === "search") &&
    targetPaths.length > 0 &&
    targetPaths.every((candidate) => isReadableStudioPath(input, candidate))
  ) {
    return allowResult();
  }

  const commandText = extractShellCommandText(toolCall);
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
    targetPath: primaryPath,
    inFullAccess: isAgentsQuestion(toolCall) ? "ask" : "allow",
    ...(gitPath !== null
      ? gitFolderQuestion("Antigravity", gitPath, outsidePaths)
      : outsidePaths.length > 0
        ? outsideFolderQuestion("Antigravity", outsidePaths)
        : {}),
  });

  if (mediated.outcome === "approved") {
    return allowResult();
  }
  if (mediated.outcome === "denied") {
    return rejectResult();
  }
  return { outcome: { outcome: "cancelled" } };
};
