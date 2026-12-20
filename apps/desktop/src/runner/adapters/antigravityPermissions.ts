import { type StudioApprovalKind, studioDocumentToolSchemas } from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  studioProviderPermissionModes,
} from "@zeke/shared/studioState";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkProtectedStudioFolder,
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
  rootsGrantsMustNotEnclose,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  canonicalizePathWithMissingTail,
  collectAllowedAncestorSymlinks,
  foldPathSegment,
  isPathWithinRoot,
  isWithinDirectory,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
  walkPathResolvingSymlinks,
} from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { clampStudioTitle, isRecord, requestMediatedApproval } from "./adapterUtils.ts";
import { extractAcpTargetPaths, pickAcpOptionId } from "./antigravityProtocol.ts";
import { isStudioDocumentToolName, studioDocumentMcpServerName } from "./documentOpsTools.ts";
import type { JsonRpcServerRequest } from "./jsonRpcTransport.ts";

/**
 * Antigravity ACP `session/request_permission` mediation, Studio loopback MCP
 * provenance verification, and shell-command protected-root inspection.
 *
 * Security invariants:
 * - Strictly one-shot (`allow_once` / `reject_once`); NEVER mints `allow_always`
 *   or `reject_always` grants for any action, command, or MCP tool call.
 * - Auto-approves `studio_documents` MCP tool calls ONLY when this run started
 *   Studio's own loopback `studio_documents` HTTP MCP server AND the ACP request
 *   affirmatively identifies both `studio_documents` and one of the 4 canonical
 *   `studio_document_*` tool names with zero filesystem/command targets.
 * - Rejects `execute` commands referencing or enclosing any protected root
 *   (`library/`, `imports/`, SQLite store dir, other account scopes) across ALL
 *   permission modes (including `full_access`). Because `agy acp` does not provide
 *   an OS-level filesystem sandbox, non-protected `execute` commands ALWAYS route
 *   through mediated one-shot user approval (with an explicit unsandboxed warning)
 *   whenever `protectedRoots` are active — even in `full_access` — so an agent-written
 *   script (e.g. `node build.js`) can never silently overwrite protected folders.
 *   One-shot `full_access` auto-approval of inspectable `execute` commands applies
 *   only when no `protectedRoots` are active.
 */

export interface AcpPermissionContext {
  readonly studioDocumentMcpActive: boolean;
  readonly registeredMcpServerName: string | null;
}

const allowedStudioDocMcpKinds: ReadonlySet<string> = new Set(["other", "tool", "read"]);

const studioDocumentToolAllowedKeys: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  studioDocumentToolSchemas.map((schema) => {
    const props = isRecord(schema.inputSchema.properties)
      ? Object.keys(schema.inputSchema.properties)
      : [];
    return [schema.name, new Set(props)] as const;
  }),
);

const executeCommandKeys: ReadonlySet<string> = new Set([
  "command",
  "cmd",
  "commandline",
  "script",
  "args",
  "argv",
]);

const executeCwdKeys: ReadonlySet<string> = new Set([
  "cwd",
  "workingdirectory",
  "dir",
  "directory",
  "directorypath",
]);

const looksLikeMcpQualifiedTitle = (raw: string): boolean => {
  const trimmed = raw.trim();
  return (
    /^(?:mcp\(|mcp__)/i.test(trimmed) || /^[A-Za-z0-9_.-]+\s*[/:.]\s*[A-Za-z0-9_-]+$/.test(trimmed)
  );
};

const normalizeKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const hasExecuteCommandInput = (rawInput: unknown): boolean => {
  if (!isRecord(rawInput)) {
    return false;
  }
  for (const [key, val] of Object.entries(rawInput)) {
    if (!executeCommandKeys.has(normalizeKey(key))) {
      continue;
    }
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
    if (Array.isArray(val) && val.length > 0) {
      return true;
    }
  }
  return false;
};

/**
 * Parses a strictly server-qualified MCP tool identifier for `expectedServer`
 * (e.g., `mcp(studio_documents/studio_document_read)`,
 * `studio_documents/studio_document_read`,
 * `mcp__studio_documents__studio_document_read`,
 * `studio_documents:studio_document_read`, or
 * `studio_documents.studio_document_read`).
 */
const parseQualifiedStudioDocTool = (raw: string, expectedServer: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const candidates = [
    trimmed.startsWith("mcp(") && trimmed.endsWith(")") ? trimmed.slice(4, -1).trim() : null,
    trimmed,
  ];
  for (const candidate of candidates) {
    if (candidate === null) {
      continue;
    }
    for (const prefix of [
      `${expectedServer}/`,
      `mcp__${expectedServer}__`,
      `${expectedServer}:`,
      `${expectedServer}.`,
    ]) {
      if (candidate.startsWith(prefix)) {
        const toolName = candidate.slice(prefix.length).trim();
        if (isStudioDocumentToolName(toolName)) {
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

const hasAllowedStudioDocRawInput = (toolName: string, rawInput: unknown): boolean => {
  if (rawInput === undefined) {
    return true;
  }
  if (!isRecord(rawInput)) {
    return false;
  }
  const allowedKeys = studioDocumentToolAllowedKeys.get(toolName);
  if (allowedKeys === undefined) {
    return false;
  }
  return Object.keys(rawInput).every((key) => allowedKeys.has(key));
};

/**
 * Verifies that an ACP `session/request_permission` request is affirmatively a
 * call to Studio's own registered loopback `studio_documents` MCP server and
 * one of the 4 canonical `studio_document_*` tools. Fails closed on inactive
 * MCP servers, foreign/third-party servers, contradictory fields, unexpected
 * `rawInput` keys, filesystem targets, shell commands, or bare unqualified titles.
 */
export const isVerifiedStudioDocumentMcpCall = (
  params: Record<string, unknown>,
  input: Pick<AdapterRunInput, "documentOps">,
  context: AcpPermissionContext,
): boolean => {
  if (
    !context.studioDocumentMcpActive ||
    context.registeredMcpServerName !== studioDocumentMcpServerName ||
    input.documentOps === undefined
  ) {
    return false;
  }

  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const rawToolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  const toolKind = rawToolKind.length > 0 ? rawToolKind : "other";
  if (!allowedStudioDocMcpKinds.has(toolKind)) {
    return false;
  }

  // Studio's 4 document MCP tools never carry filesystem locations, diffs, path keys, or shell commands.
  if (extractAcpTargetPaths(params).length > 0 || hasExecuteCommandInput(toolCall.rawInput)) {
    return false;
  }

  const expectedServer = studioDocumentMcpServerName;
  const { serverNames, explicitNames } = extractStructuredMcpMetadata(params, toolCall);
  const title = readNonEmptyString(toolCall.title);

  let resolvedToolName: string | null = null;

  // If any structured server provenance is present, EVERY reported server name must match exactly.
  if (serverNames.length > 0) {
    if (!serverNames.every((name) => name === expectedServer)) {
      return false;
    }
    const resolvedTools = new Set<string>();
    for (const rawName of explicitNames) {
      const matched = isStudioDocumentToolName(rawName)
        ? rawName
        : parseQualifiedStudioDocTool(rawName, expectedServer);
      if (matched === null) {
        return false;
      }
      resolvedTools.add(matched);
    }
    if (title !== null) {
      if (looksLikeMcpQualifiedTitle(title)) {
        const titleQualified = parseQualifiedStudioDocTool(title, expectedServer);
        if (titleQualified === null) {
          return false;
        }
        resolvedTools.add(titleQualified);
      } else {
        const titleMatch = isStudioDocumentToolName(title)
          ? title
          : parseQualifiedStudioDocTool(title, expectedServer);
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
      const qualified = parseQualifiedStudioDocTool(rawName, expectedServer);
      if (qualified !== null) {
        hasQualifiedMatch = true;
        matchedTools.add(qualified);
      } else if (isStudioDocumentToolName(rawName)) {
        matchedTools.add(rawName);
      } else {
        return false;
      }
    }
    if (title !== null) {
      const titleQualified = parseQualifiedStudioDocTool(title, expectedServer);
      if (titleQualified !== null) {
        hasQualifiedMatch = true;
        matchedTools.add(titleQualified);
      } else if (looksLikeMcpQualifiedTitle(title)) {
        return false;
      } else if (isStudioDocumentToolName(title)) {
        matchedTools.add(title);
      }
    }
    if (!hasQualifiedMatch || matchedTools.size !== 1) {
      return false;
    }
    resolvedToolName = Array.from(matchedTools)[0] ?? null;
  }

  return (
    resolvedToolName !== null && hasAllowedStudioDocRawInput(resolvedToolName, toolCall.rawInput)
  );
};

/** Extracts human-readable command text from an ACP `execute` tool call's `rawInput`. */
export const extractAcpExecuteCommandText = (toolCall: Record<string, unknown>): string => {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (rawInput === null) {
    return "";
  }
  let commandStr = "";
  let argsParts: Array<string> = [];
  for (const [key, val] of Object.entries(rawInput)) {
    const norm = normalizeKey(key);
    if (
      (norm === "command" || norm === "cmd" || norm === "commandline" || norm === "script") &&
      commandStr.length === 0
    ) {
      if (typeof val === "string" && val.trim().length > 0) {
        commandStr = val.trim();
      } else if (Array.isArray(val)) {
        const parts = val.filter((entry): entry is string => typeof entry === "string");
        if (parts.length > 0) {
          commandStr = parts.join(" ").trim();
        }
      }
    } else if (
      (norm === "args" || norm === "argv") &&
      Array.isArray(val) &&
      argsParts.length === 0
    ) {
      argsParts = val.filter((entry): entry is string => typeof entry === "string");
    }
  }
  if (commandStr.length > 0 && argsParts.length > 0) {
    return `${commandStr} ${argsParts.join(" ")}`.trim();
  }
  return commandStr.length > 0 ? commandStr : argsParts.join(" ").trim();
};

const maxCollectedInputStrings = 1_024;
const maxCollectedInputDepth = 10;

const collectInspectableExecuteStrings = (
  toolCall: Record<string, unknown>,
): { readonly strings: ReadonlyArray<string>; readonly truncated: boolean } => {
  const out: Array<string> = [];
  let truncated = false;
  const visit = (value: unknown, depth: number) => {
    if (value === null || value === undefined) {
      return;
    }
    if (typeof value === "string") {
      if (value.length === 0) {
        return;
      }
      if (out.length >= maxCollectedInputStrings) {
        truncated = true;
        return;
      }
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return;
      }
      if (depth >= maxCollectedInputDepth) {
        truncated = true;
        return;
      }
      for (const item of value) {
        visit(item, depth + 1);
        if (truncated) {
          return;
        }
      }
      return;
    }
    if (isRecord(value)) {
      const entries = Object.values(value);
      if (entries.length === 0) {
        return;
      }
      if (depth >= maxCollectedInputDepth) {
        truncated = true;
        return;
      }
      for (const entry of entries) {
        visit(entry, depth + 1);
        if (truncated) {
          return;
        }
      }
    }
  };
  visit(toolCall.rawInput, 0);
  const title = readNonEmptyString(toolCall.title);
  if (title !== null) {
    if (out.length >= maxCollectedInputStrings) {
      truncated = true;
    } else {
      out.push(title);
    }
  }
  return { strings: out, truncated };
};

const extractExecuteCwd = (toolCall: Record<string, unknown>): string | null => {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (rawInput === null) {
    return null;
  }
  for (const [key, val] of Object.entries(rawInput)) {
    if (executeCwdKeys.has(normalizeKey(key)) && typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
};

const parseFileUriPath = (uri: string): string => {
  try {
    return fileURLToPath(uri);
  } catch {
    const stripped = uri.slice(7);
    return stripped.toLowerCase().startsWith("localhost/") ? stripped.slice(9) : stripped;
  }
};

const extractCandidatePathTokens = (command: string): ReadonlyArray<string> => {
  const tokens = new Set<string>();
  const addCandidate = (raw: string) => {
    const trimmed = raw.trim().replace(/^["'`]+|["'`,;]+$/g, "");
    if (trimmed.length === 0) {
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      if (trimmed.toLowerCase().startsWith("file://")) {
        const filePath = parseFileUriPath(trimmed);
        if (filePath.length > 0) {
          tokens.add(filePath);
        }
      }
      return;
    }
    tokens.add(trimmed);
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0 && eqIdx < trimmed.length - 1) {
      const rhs = trimmed.slice(eqIdx + 1).replace(/^["'`]+|["'`]+$/g, "");
      if (rhs.length > 0) {
        addCandidate(rhs);
      }
    }
  };

  const addQuotedPayload = (payload: string) => {
    addCandidate(payload);
    if (/[\s;|&<>()`]/.test(payload)) {
      for (const part of payload.split(/[\s;|&<>()`]+/)) {
        if (part.length > 0) {
          addCandidate(part);
        }
      }
    }
  };

  // 1. Shell-aware tokenization preserving quoted paths (including paths with spaces)
  //    AND sub-splitting quoted shell payloads (e.g. `bash -c "cat escape-lib/secret.md"`).
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) {
        addQuotedPayload(current);
        current = "";
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        current += command[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (current.length > 0 && current.endsWith("=")) {
        // Keep `flag="path"` together for the `=` split.
        quote = ch;
      } else {
        if (current.length > 0) {
          addCandidate(current);
          current = "";
        }
        quote = ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      current += command[i]!;
      continue;
    }
    if (/[\s;|&<>()`]/.test(ch)) {
      if (current.length > 0) {
        addCandidate(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    addQuotedPayload(current);
  }

  // 2. Also scan for embedded quoted paths inside inline scripts (e.g. python3 -c "open('/path/to/library')").
  for (const pattern of [/"([^"\n]{2,512})"/g, /'([^'\n]{2,512})'/g]) {
    for (const match of command.matchAll(pattern)) {
      const inner = match[1];
      if (inner !== undefined) {
        addQuotedPayload(inner);
      }
    }
  }

  return Array.from(tokens);
};

const isPathBoundaryChar = (ch: string | undefined): boolean =>
  ch === undefined || /[\s/"'`;|&<>()[\]{},:=]/.test(ch);

const containsProtectedRootReference = (text: string, rawRoot: string): boolean => {
  const haystack = foldPathSegment(text);
  const needle = foldPathSegment(rawRoot.replace(/[\\/]+$/, ""));
  if (needle.length === 0) {
    return false;
  }
  const isSqliteFile = needle.endsWith(".sqlite") || needle.endsWith(".db");
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) {
      return false;
    }
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = haystack[idx + needle.length];
    const afterOk = isPathBoundaryChar(after) || (isSqliteFile && after === "-");
    if (isPathBoundaryChar(before) && afterOk) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
};

const expandShellPathVars = (candidate: string, pwdDir: string): string => {
  const home = homedir();
  let expanded = candidate;
  if (expanded === "~") {
    expanded = home;
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(2));
  }
  if (expanded.includes("$")) {
    expanded = expanded
      .replace(/\$\{HOME\}/g, () => home)
      .replace(/\$HOME(?=$|[\\/])/g, () => home)
      .replace(/\$\{PWD\}/g, () => pwdDir)
      .replace(/\$PWD(?=$|[\\/])/g, () => pwdDir);
  }
  return expanded;
};

const isBareSymlinkInDir = (baseDir: string, token: string): boolean => {
  if (
    token.length === 0 ||
    token.startsWith("-") ||
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("\0")
  ) {
    return false;
  }
  try {
    return lstatSync(path.join(baseDir, token)).isSymbolicLink();
  } catch {
    return false;
  }
};

const looksLikePathCandidate = (
  token: string,
  protectedBasenames: ReadonlySet<string>,
): boolean => {
  if (token.startsWith("-") && !token.includes("/") && !token.includes("\\")) {
    return false;
  }
  if (
    token === ".." ||
    token === "~" ||
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.startsWith("~/") ||
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("..")
  ) {
    return true;
  }
  const folded = foldPathSegment(token);
  return protectedBasenames.has(folded);
};

/**
 * Inspects an ACP `execute` tool call's command string and arguments for any
 * explicit reference to or enclosure of Studio's protected roots (`library/`,
 * `imports/`, SQLite store dir, other account scopes).
 */
export const doesExecuteCommandTouchProtectedRoot = (
  toolCall: Record<string, unknown>,
  input: Pick<AdapterRunInput, "workDir" | "protectedRoots">,
): boolean => {
  const nonEmptyRoots = input.protectedRoots
    .map((root) => root.trim())
    .filter((root) => root.length > 0);
  const canonicalWorkDir = resolveExistingDirectory(input.workDir);
  if (canonicalWorkDir === null) {
    return true;
  }
  const canonicalProtectedRoots: Array<string> = [];
  const nonAncestorRoots: Array<string> = [];
  const protectedBasenames = new Set<string>();

  for (const rawRoot of nonEmptyRoots) {
    if (rawRoot.includes("\0")) {
      return true;
    }
    const canonical = canonicalizePathWithMissingTail(rawRoot);
    if (canonical === null) {
      return true;
    }
    canonicalProtectedRoots.push(canonical);
    const enclosesWorkDir =
      isWithinDirectory(canonical, canonicalWorkDir) && canonical !== canonicalWorkDir;
    if (!enclosesWorkDir) {
      nonAncestorRoots.push(rawRoot);
      if (canonical !== rawRoot) {
        nonAncestorRoots.push(canonical);
      }
      const base = foldPathSegment(path.basename(canonical));
      if (base.length > 0 && (base.endsWith(".sqlite") || base.endsWith(".db"))) {
        protectedBasenames.add(base);
      }
    }
  }

  const allowedAncestors = collectAllowedAncestorSymlinks(input.workDir, canonicalWorkDir);
  const checkResolvedPathProtected = (walkBaseDir: string, targetCandidate: string): boolean => {
    const walked = walkPathResolvingSymlinks(walkBaseDir, targetCandidate, allowedAncestors);
    if (!walked.ok) {
      return (
        walked.reason === "symlink_loop_or_unreadable" || walked.reason === "work_dir_unavailable"
      );
    }
    if (
      checkProtectedStudioFolder(walked.resolvedPath, canonicalWorkDir, canonicalProtectedRoots) !==
      null
    ) {
      return true;
    }
    if (walked.danglingSymlink && !isWithinDirectory(canonicalWorkDir, walked.resolvedPath)) {
      return true;
    }
    for (const canonicalRoot of canonicalProtectedRoots) {
      if (isWithinDirectoryCaseInsensitive(walked.resolvedPath, canonicalRoot)) {
        return true;
      }
    }
    return false;
  };

  const rawCwd = extractExecuteCwd(toolCall);
  let effectiveBaseDir = canonicalWorkDir;
  let logicalBaseDir = canonicalWorkDir;
  if (rawCwd !== null) {
    if (rawCwd.includes("\0")) {
      return true;
    }
    const expandedCwd = expandShellPathVars(rawCwd, canonicalWorkDir);
    const resolvedCwd = path.isAbsolute(expandedCwd)
      ? expandedCwd
      : path.resolve(canonicalWorkDir, expandedCwd);
    if (
      checkResolvedPathProtected(canonicalWorkDir, expandedCwd) ||
      doesDirectoryGrantEncloseProtectedRoot(resolvedCwd, input.workDir, input.protectedRoots)
    ) {
      return true;
    }
    const existingCwd = resolveExistingDirectory(resolvedCwd);
    effectiveBaseDir = existingCwd ?? canonicalWorkDir;
    logicalBaseDir = existingCwd ?? resolvedCwd;
  }

  const collected = collectInspectableExecuteStrings(toolCall);
  if (collected.truncated) {
    return true;
  }
  if (collected.strings.length === 0) {
    return false;
  }

  for (const cmdText of collected.strings) {
    if (cmdText.includes("\0")) {
      return true;
    }
    // 1. Direct reference check against every non-ancestor protected root (e.g. library/, imports/, studio.sqlite).
    for (const rootRef of nonAncestorRoots) {
      if (containsProtectedRootReference(cmdText, rootRef)) {
        return true;
      }
    }
    // 2. Token-level symlink/VFS path resolution against protected roots & directory enclosure.
    const tokens = extractCandidatePathTokens(cmdText);
    for (const rawToken of tokens) {
      const expanded = expandShellPathVars(rawToken, logicalBaseDir);
      if (
        !looksLikePathCandidate(expanded, protectedBasenames) &&
        !isBareSymlinkInDir(effectiveBaseDir, rawToken)
      ) {
        continue;
      }
      const candidateTarget =
        logicalBaseDir !== effectiveBaseDir && !path.isAbsolute(expanded)
          ? path.resolve(logicalBaseDir, expanded)
          : expanded;
      if (checkResolvedPathProtected(effectiveBaseDir, candidateTarget)) {
        return true;
      }
    }
  }

  return false;
};

/** Whether a read target sits in `workDir`, the inputs folder, or a read-only root. */
const isReadablePath = (
  input: Pick<AdapterRunInput, "workDir" | "inputsDir" | "readOnlyRoots" | "protectedRoots">,
  candidate: string,
): boolean => {
  if (candidate.includes("\0")) {
    return false;
  }
  const roots = [
    input.workDir,
    ...(input.inputsDir !== null ? [input.inputsDir] : []),
    ...(input.readOnlyRoots ?? []),
  ];
  return roots.some((root) => isPathWithinRoot(root, candidate, input.workDir));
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
    studioDocumentMcpActive: false,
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

  // Auto-approve Studio's own registered loopback `studio_documents` MCP tool calls
  // via one-shot `allow_once` (all mutations are strictly scoped, validated, and
  // versioned in Electron Main's `studioDocumentOps` service).
  if (isVerifiedStudioDocumentMcpCall(params, input, context)) {
    return allowResult();
  }

  // ACP's own `auto` is unsandboxed YOLO, so Studio never offers it here: an
  // `auto` that slips through acts as `allow_edits`.
  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes.antigravity,
  );
  const isReadOnlyOrNetwork =
    toolKind === "read" || toolKind === "search" || toolKind === "think" || toolKind === "fetch";

  // Enforce protected-root & directory-grant containment on EVERY non-read-only tool
  // that exposes target paths (`edit`, `write`, `delete`, `move`, `execute`, `other`, etc.).
  if (!isReadOnlyOrNetwork && targetPaths.length > 0) {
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
        doesDirectoryGrantEncloseProtectedRoot(
          candidate,
          input.workDir,
          rootsGrantsMustNotEnclose(input),
        )
      ) {
        return rejectResult();
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
      }
    }
    if (isFileWrite && allAllowed) {
      return allowResult();
    }
  }

  // Reads inside this thread's folder, its attachments, or a project's other
  // codebases (read-only roots) need no approval; writes there were refused above.
  if (
    (toolKind === "read" || toolKind === "search") &&
    targetPaths.length > 0 &&
    targetPaths.every((candidate) => isReadablePath(input, candidate))
  ) {
    return allowResult();
  }

  // Reject any `execute` command explicitly referencing or enclosing a protected root
  // across ALL permission modes (including `full_access`).
  if (toolKind === "execute" && doesExecuteCommandTouchProtectedRoot(toolCall, input)) {
    return rejectResult();
  }

  const hasProtectedRoots =
    input.protectedRoots.some((root) => root.trim().length > 0) ||
    (input.readOnlyRoots ?? []).some((root) => root.trim().length > 0);
  // In `full_access`:
  // - Auto-approve read-only / network tools (`read`, `search`, `think`, `fetch`).
  // - Auto-approve inspectable `execute` commands ONLY when no protected roots are active:
  //   unlike Claude Code and Codex, `agy acp` has no OS-level filesystem sandbox, so
  //   arbitrary scripts (`node build.js`) could overwrite protected roots without naming
  //   them in the command text. When protected roots are active, non-protected `execute`
  //   commands fail closed to mediated one-shot user approval with an unsandboxed warning.
  // - Never auto-approve pathless writes or unclassified `"other"`/unknown tools.
  // Still cancels if only `allow_always` exists.
  const hasInspectableCommand =
    toolKind === "execute" && extractAcpExecuteCommandText(toolCall).length > 0;
  if (
    mode === "full_access" &&
    (isReadOnlyOrNetwork || (!hasProtectedRoots && hasInspectableCommand))
  ) {
    return allowResult();
  }

  // Reject persistent-only permission requests before prompting so a one-shot
  // "Allow once" button can never fail closed silently or mint an `allow_always` grant.
  if (pickAcpOptionId(acpOptions, "approved") === null) {
    return { outcome: { outcome: "cancelled" } };
  }

  const commandText = toolKind === "execute" ? extractAcpExecuteCommandText(toolCall) : "";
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
  });

  if (mediated.outcome === "approved") {
    return allowResult();
  }
  if (mediated.outcome === "denied") {
    return rejectResult();
  }
  return { outcome: { outcome: "cancelled" } };
};
