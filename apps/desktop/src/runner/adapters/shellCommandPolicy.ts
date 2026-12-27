import type { StudioPermissionMode } from "@zeke/shared/studioState";
import { lstatSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkProtectedStudioFolder,
  doesDirectoryGrantEncloseProtectedRoot,
  filterVerifiedExtraWritableRoots,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import {
  canonicalizePathWithMissingTail,
  collectAllowedAncestorSymlinks,
  foldPathSegment,
  isWithinDirectory,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
  walkPathResolvingSymlinks,
} from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { isRecord } from "./adapterUtils.ts";
import {
  expandShellBraces,
  expandShellPathVars,
  programName,
  shellPatternMatches,
  splitShellCommand,
  type ShellCommandPart,
} from "./shellCommandText.ts";

/**
 * Shared shell-command protected-root inspection and `full_access` policy
 * across Claude Code, Codex, Antigravity, OpenCode, and Pi.
 *
 * Security invariants:
 * - Hard-denies any command explicitly referencing or enclosing `protectedRoots`
 *   (`library/`, `imports/`, SQLite store dir, sibling chats, other scopes) in
 *   ALL permission modes, including `full_access`.
 * - Lets a plain `ls` name what is in a folder that holds one (`ls ~`), never what is in
 *   the protected root itself.
 * - In `full_access`, never asks: refuses a command that could reach a protected root
 *   without naming it (wildcards, braces, `cd`), and allows every other one,
 *   `readOnlyRoots` included.
 * - Fails closed on NUL bytes, truncated inputs, unreadable `workDir`, or
 *   dangling symlinks escaping `workDir`.
 */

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
  "workdir",
  "workingdirectory",
  "dir",
  "directory",
  "directorypath",
]);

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

/** Returns `true` if a glob/find pattern traverses upward (`..`), is absolute, or cannot be boundedly expanded. */
export const isTraversalOrAbsoluteGlobPattern = (pattern: string): boolean => {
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

const normalizeKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const hasExecuteCommandInput = (rawInput: unknown): boolean => {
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

/** Extracts human-readable command text from a shell/execute tool call's `rawInput`. */
export const extractShellCommandText = (toolCall: Record<string, unknown>): string => {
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

/** Longer runs of `=` are code, and checking each tail of one would take seconds. */
const maxNestedValues = 8;

/**
 * Every piece of a command that might be a path, mapped to whether it is only a
 * fragment of longer quoted text, such as a commit message or inline code.
 */
const extractCandidatePathTokens = (command: string): ReadonlyMap<string, boolean> => {
  const tokens = new Map<string, boolean>();
  const addToken = (token: string, isFragment: boolean) =>
    tokens.set(token, isFragment && (tokens.get(token) ?? true));
  const addCandidate = (raw: string, isFragment: boolean) => {
    const trimmed = raw.trim().replace(/^["'`]+|["'`,;]+$/g, "");
    if (trimmed.length === 0) {
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      if (trimmed.toLowerCase().startsWith("file://")) {
        const filePath = parseFileUriPath(trimmed);
        if (filePath.length > 0) {
          addToken(filePath, isFragment);
        }
      }
      return;
    }
    // `--flag=NAME=path`: each value could be the path.
    let value = trimmed;
    for (let depth = 0; depth <= maxNestedValues && value.length > 0; depth += 1) {
      addToken(value, isFragment);
      // Short flag glued to a path (e.g. `-C/path/to/library`, `-t../library`); skip separator flags like `-F/`.
      const flagPath = /^-[A-Za-z]+(?=[/~$.])(.+)$/.exec(value)?.[1];
      if (flagPath !== undefined && flagPath !== "/") {
        addToken(flagPath, isFragment);
      }
      const nameEnd = /^[^\s=]+=/.exec(value)?.[0].length;
      if (nameEnd === undefined) {
        break;
      }
      value = value.slice(nameEnd).replace(/^["'`]+|["'`]+$/g, "");
    }
  };

  const addQuotedPayload = (payload: string, isFragment: boolean) => {
    addCandidate(payload, isFragment);
    if (/[\s;|&<>()`]/.test(payload)) {
      for (const part of payload.split(/[\s;|&<>()`]+/)) {
        if (part.length > 0) {
          addCandidate(part, true);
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
        addQuotedPayload(current, false);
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
          addCandidate(current, false);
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
        addCandidate(current, false);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    addQuotedPayload(current, false);
  }

  // 2. Also scan for embedded quoted paths inside inline scripts (e.g. python3 -c "open('/path/to/library')").
  for (const pattern of [/"([^"\n]{2,512})"/g, /'([^'\n]{2,512})'/g]) {
    for (const match of command.matchAll(pattern)) {
      const inner = match[1];
      if (inner !== undefined) {
        addQuotedPayload(inner, true);
      }
    }
  }

  return tokens;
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

/** Only slashes and stars: a separator or code comment as often as the whole disk. */
const isSlashesOnly = (token: string): boolean => /^\/[/*]*$/.test(token);

const fileChangers = "rm|rmdir|unlink|mv|chmod|chown|chgrp";
const fileChangingCalls = "\\b(?:rmtree|rmSync|rmdirSync|unlinkSync)\\b";
const fileChangerWord = new RegExp(`^(?:\\S*/)?(?:${fileChangers}|-delete)$`);
const fileChangingCode = new RegExp(`${fileChangingCalls}|\\brm\\s+-`);

/**
 * Whether a part removes, moves, or re-permissions files. For code and other
 * quoted text this only looks for telling words, so a message can match too.
 */
const changesFiles = (part: ShellCommandPart): boolean =>
  part.kind !== "file" &&
  // The program counts even in quotes, and `{rm,-rf,folder}` runs `rm`.
  (fileChangerWord.test(programName(part.words)) ||
    part.words.some(
      ({ value, quoted }) =>
        !quoted && value.split(/[{},]/).some((word) => fileChangerWord.test(word)),
    ) ||
    fileChangingCode.test(part.text));

const deepReaders = /^(?:[efz]?grep|rg|ag|ack|find|fd|tree|du|tar|zip|rsync|cp|ditto)$/;

/** Whether a part goes through every folder below the one it is given or run in. */
const readsDeeply = (part: ShellCommandPart): boolean => {
  const program = programName(part.words);
  return (
    deepReaders.test(program) ||
    (program === "ls" && part.words.some(({ value }) => /^(?:-\w*R|--recursive$)/.test(value)))
  );
};

/** The whole disk as an argument of its own. `//` counts only where a comment can't be meant. */
const diskRootWords = (part: ShellCommandPart): ReadonlyArray<string> => {
  const pattern = changesFiles(part) || readsDeeply(part) ? /^\/+\*?$/ : /^\/\*?$/;
  return part.words.flatMap(({ value, quoted }) => (!quoted && pattern.test(value) ? [value] : []));
};

const isListingStep = (step: string, isPiped: boolean): boolean => {
  const [name, ...args] = step.replace(/["']/g, "").trim().split(/\s+/);
  switch (name) {
    // After a last `;` or on an empty line.
    case "":
      return !isPiped;
    case "ls":
      return args.every(
        (arg) => !arg.startsWith("-") || /^(?:-[A-QS-Za-z0-9@]+|--color\S*|--)$/.test(arg),
      );
    case "cd":
      return args.length <= 1 && !args.some((arg) => /[*?[]/.test(arg));
    case "pwd":
    case "echo":
      return true;
    case "head":
    case "tail":
    case "wc":
    case "sort":
      return isPiped && args.every((arg) => /^(?:-[nclwrhu]?\d*|\d+)$/.test(arg));
    case "grep":
      return (
        isPiped &&
        // One pattern, and no other flag: `-re<pattern>` searches the folder instead.
        args.filter((arg) => !arg.startsWith("-")).length === 1 &&
        args.every((arg) => !arg.startsWith("-") || /^-[ivEFwnc]+$/.test(arg))
      );
    default:
      return false;
  }
};

/**
 * Whether a command only names what is in folders, without going into the ones below them.
 * Anything this doesn't know, such as `-R` or another program, makes it `false`, and so does a
 * wildcard unless `allowWildcards`.
 */
const isPlainListing = (command: string, allowWildcards = false): boolean => {
  const text = command
    .replace(/\s2>\s?(?:\/dev\/null|&1)(?=$|[\s;|&])/g, " ")
    .replace(/\$(?:HOME|\{HOME\})(?=$|[\s/"])/g, "~");
  if (/[`$(){}<>\\#!]/.test(text) || (!allowWildcards && /[*?[\]]/.test(text))) {
    return false;
  }
  const pieces = text.split(/(&&|\|\||[;|&\n])/);
  return pieces.every((piece, index) =>
    index % 2 === 1 ? piece !== "&" : isListingStep(piece, pieces[index - 1] === "|"),
  );
};

/** The request's texts, with a command and its separate arguments also read as one. */
const executeTexts = (
  toolCall: Record<string, unknown>,
  strings: ReadonlyArray<string>,
): ReadonlyArray<string> => Array.from(new Set([...strings, extractShellCommandText(toolCall)]));

/** Whether a command part mutates or redirects output into `rawToken`. */
const writesToToken = (part: ShellCommandPart, rawToken: string): boolean => {
  if (changesFiles(part)) {
    return true;
  }
  if (part.kind === "file") {
    return false;
  }
  const words = part.words;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (!word.quoted && /^(?:\d*>>?|\d*>\|?|&>>?|<>)$/.test(word.value)) {
      const next = words[i + 1]?.value;
      if (next !== undefined && (next === rawToken || next.includes(rawToken))) {
        return true;
      }
    }
    const inlineTarget = !word.quoted
      ? /^(?:\d*>>?|\d*>\|?|&>>?|<>)(.+)$/.exec(word.value)?.[1]
      : undefined;
    if (
      inlineTarget !== undefined &&
      (inlineTarget === rawToken || inlineTarget.includes(rawToken))
    ) {
      return true;
    }
  }
  const program = words.find(({ value, quoted }) => !quoted && !/^\w+=/.test(value))?.value ?? "";
  const progBase = path.basename(program);
  if (/^(?:touch|truncate|tee|dd|install|mkdir)$/.test(progBase)) {
    return true;
  }
  if (
    /^(?:sed|perl|ruby)$/.test(progBase) &&
    words.some(({ value, quoted }) => !quoted && /^-\w*i/.test(value))
  ) {
    return true;
  }
  if (progBase === "cp") {
    const nonFlagArgs = words
      .slice(1)
      .filter(({ value, quoted }) => quoted || !value.startsWith("-"))
      .map(({ value }) => value);
    const dest = nonFlagArgs.at(-1);
    if (dest !== undefined && (dest === rawToken || dest.includes(rawToken))) {
      return true;
    }
  }
  return false;
};

const doesExecuteCommandTouchRoots = (
  toolCall: Record<string, unknown>,
  input: Pick<AdapterRunInput, "workDir" | "protectedRoots"> &
    Partial<Pick<AdapterRunInput, "extraWritableRoots" | "readOnlyRoots" | "inputsDir">> & {
      readonly sandboxEnforcesReadOnlyInputs?: boolean;
    },
  rootsToCheck: ReadonlyArray<string>,
  checkKind: "protected" | "readOnly",
): boolean => {
  const nonEmptyRoots = rootsToCheck.map((root) => root.trim()).filter((root) => root.length > 0);
  const canonicalWorkDir = resolveExistingDirectory(input.workDir);
  if (canonicalWorkDir === null) {
    return true;
  }
  const verifiedExtraRoots = filterVerifiedExtraWritableRoots(
    canonicalWorkDir,
    writeRootsOf(input),
  );
  const canonicalTargetRoots: Array<string> = [];
  const nonAncestorRoots: Array<string> = [];
  const targetBasenames = new Set<string>();

  for (const rawRoot of nonEmptyRoots) {
    if (rawRoot.includes("\0")) {
      return true;
    }
    const canonical = canonicalizePathWithMissingTail(rawRoot);
    if (canonical === null) {
      return true;
    }
    canonicalTargetRoots.push(canonical);
  }

  // Allow read-only access to an `inputsDir` nested inside a protected root ONLY
  // when the caller's OS sandbox independently enforces read-only there (e.g. Claude
  // Code Seatbelt in `supervised`/`allow_edits`). Unsandboxed runs never exempt any
  // path inside `protectedRoots` (attached-codebase runs stage a disposable per-run
  // copy outside `protectedRoots` via `studioRunInputs.ts`).
  const rawCanonicalInputsDir =
    checkKind === "protected" &&
    input.sandboxEnforcesReadOnlyInputs === true &&
    input.inputsDir !== undefined &&
    input.inputsDir !== null
      ? resolveExistingDirectory(input.inputsDir)
      : null;
  const safeInputsDir =
    rawCanonicalInputsDir !== null &&
    path.dirname(rawCanonicalInputsDir) !== rawCanonicalInputsDir &&
    !canonicalTargetRoots.some((root) => root === rawCanonicalInputsDir)
      ? rawCanonicalInputsDir
      : null;
  const protectedRootsNotEnclosingInputs =
    safeInputsDir === null
      ? canonicalTargetRoots
      : canonicalTargetRoots.filter(
          (root) => !(isWithinDirectory(root, safeInputsDir) && root !== safeInputsDir),
        );

  for (let i = 0; i < nonEmptyRoots.length; i += 1) {
    const rawRoot = nonEmptyRoots[i]!;
    const canonical = canonicalTargetRoots[i]!;
    const enclosesWorkDir =
      isWithinDirectory(canonical, canonicalWorkDir) && canonical !== canonicalWorkDir;
    const enclosesInputsDir =
      safeInputsDir !== null &&
      isWithinDirectory(canonical, safeInputsDir) &&
      canonical !== safeInputsDir;
    // In `readOnly` mode, skip raw substring matching when the read-only root encloses a
    // verified `extraWritableRoot` (e.g. a linked worktree's `/repo/.git` inside `/repo`);
    // token-level path resolution below still catches any access outside `verifiedExtraRoots`.
    const enclosesVerifiedExtra =
      checkKind === "readOnly" &&
      verifiedExtraRoots.some((extra) => isWithinDirectoryCaseInsensitive(canonical, extra));
    if (!enclosesWorkDir && !enclosesInputsDir && !enclosesVerifiedExtra) {
      nonAncestorRoots.push(rawRoot);
      if (canonical !== rawRoot) {
        nonAncestorRoots.push(canonical);
      }
      const base = foldPathSegment(path.basename(canonical));
      if (base.length > 0 && (base.endsWith(".sqlite") || base.endsWith(".db"))) {
        targetBasenames.add(base);
      }
    }
  }

  const allowedAncestors = collectAllowedAncestorSymlinks(input.workDir, canonicalWorkDir);
  const checkResolvedPath = (
    walkBaseDir: string,
    targetCandidate: string,
    ignoreParents = false,
    mayChangeFiles = true,
    isListing = false,
  ): boolean => {
    const walked = walkPathResolvingSymlinks(walkBaseDir, targetCandidate, allowedAncestors);
    if (!walked.ok) {
      return (
        walked.reason === "symlink_loop_or_unreadable" || walked.reason === "work_dir_unavailable"
      );
    }
    if (
      checkKind === "readOnly" &&
      verifiedExtraRoots.some((extra) => isWithinDirectory(extra, walked.resolvedPath))
    ) {
      return false;
    }
    // Allow non-mutating reads strictly inside `inputsDir` ONLY when the caller's OS
    // sandbox enforces read-only there (`safeInputsDir !== null`). Never allow a
    // dangling symlink or any other protected root such as `library/`.
    if (
      checkKind === "protected" &&
      !mayChangeFiles &&
      !walked.danglingSymlink &&
      safeInputsDir !== null &&
      isWithinDirectory(safeInputsDir, walked.resolvedPath) &&
      !protectedRootsNotEnclosingInputs.some((root) =>
        isWithinDirectoryCaseInsensitive(root, walked.resolvedPath),
      )
    ) {
      return false;
    }
    // `"/users"` as an argument is a web address far more often than a misspelt `/Users`.
    const isOtherCase =
      walked.resolvedPath !== targetCandidate &&
      walked.resolvedPath.toLowerCase() === targetCandidate;
    if (
      (ignoreParents || (isOtherCase && !mayChangeFiles)) &&
      (isWithinDirectory(walked.resolvedPath, canonicalWorkDir) ||
        canonicalTargetRoots.some(
          (root) => root !== walked.resolvedPath && isWithinDirectory(walked.resolvedPath, root),
        ))
    ) {
      return false;
    }
    if (
      checkProtectedStudioFolder(
        walked.resolvedPath,
        canonicalWorkDir,
        canonicalTargetRoots,
        verifiedExtraRoots,
      ) !== null
    ) {
      return true;
    }
    if (
      walked.danglingSymlink &&
      !isWithinDirectory(canonicalWorkDir, walked.resolvedPath) &&
      !verifiedExtraRoots.some((root) => isWithinDirectory(root, walked.resolvedPath))
    ) {
      return true;
    }
    return (
      !isListing &&
      canonicalTargetRoots.some((root) =>
        isWithinDirectoryCaseInsensitive(walked.resolvedPath, root),
      )
    );
  };

  const commandText = extractShellCommandText(toolCall);
  const listsOnly = checkKind === "protected" && isPlainListing(commandText);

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
      checkResolvedPath(canonicalWorkDir, expandedCwd, false, true, listsOnly) ||
      (!listsOnly &&
        doesDirectoryGrantEncloseProtectedRoot(resolvedCwd, input.workDir, nonEmptyRoots))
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

  for (const cmdText of executeTexts(toolCall, collected.strings)) {
    if (cmdText.includes("\0")) {
      return true;
    }
    // Text that says something else than the command itself is still judged on its own.
    const isListing =
      listsOnly &&
      (commandText.includes(cmdText) || cmdText === rawCwd || cmdText === toolCall.title);
    // 1. Direct reference check against every non-ancestor target root (e.g. library/, imports/, studio.sqlite).
    for (const rootRef of nonAncestorRoots) {
      if (containsProtectedRootReference(cmdText, rootRef)) {
        return true;
      }
    }
    // 2. Token-level symlink/VFS path resolution against target roots & directory enclosure.
    const parts = splitShellCommand(cmdText, logicalBaseDir) ?? [
      { text: cmdText, words: [], baseDirs: [logicalBaseDir], kind: "command" as const },
    ];
    for (const part of parts) {
      const removesFiles = changesFiles(part);
      if (removesFiles && diskRootWords(part).length > 0) {
        return true;
      }
      const tokens = extractCandidatePathTokens(part.text);
      for (const baseDir of part.baseDirs) {
        const existingBase =
          baseDir === logicalBaseDir ? effectiveBaseDir : resolveExistingDirectory(baseDir);
        const partBase = existingBase ?? effectiveBaseDir;
        const partLogicalBase =
          existingBase !== null && baseDir !== logicalBaseDir ? existingBase : baseDir;
        for (const [rawToken, isFragment] of tokens) {
          const expanded = expandShellPathVars(rawToken, partLogicalBase);
          const isRelative = !path.isAbsolute(expanded);
          if (
            isSlashesOnly(rawToken) ||
            (part.kind === "file" && isRelative) ||
            (!isListing &&
              !looksLikePathCandidate(expanded, targetBasenames) &&
              !isBareSymlinkInDir(partBase, rawToken))
          ) {
            continue;
          }
          const candidateTarget =
            partLogicalBase !== partBase && isRelative
              ? path.resolve(partLogicalBase, expanded)
              : expanded;
          // `../..`, `~`, or `/users` inside a message or code is not a request to use
          // that folder. Only the exact folders inside it are refused there.
          const mutatesToken = writesToToken(part, rawToken);
          const ignoreParents = !removesFiles && (isFragment || part.kind !== "command");
          if (
            checkResolvedPath(partBase, candidateTarget, ignoreParents, mutatesToken, isListing)
          ) {
            return true;
          }
        }
      }
    }
  }

  return false;
};

/**
 * Inspects a shell/execute tool call's command string and arguments for any
 * explicit reference to or enclosure of Studio's protected roots (`library/`,
 * `imports/`, SQLite store dir, other account scopes).
 */
export const doesExecuteCommandTouchProtectedRoot = (
  toolCall: Record<string, unknown>,
  input: Pick<AdapterRunInput, "workDir" | "protectedRoots"> &
    Partial<Pick<AdapterRunInput, "extraWritableRoots" | "readOnlyRoots" | "inputsDir">> & {
      readonly sandboxEnforcesReadOnlyInputs?: boolean;
    },
): boolean => doesExecuteCommandTouchRoots(toolCall, input, input.protectedRoots, "protected");

/** Blanks the wildcards a shell leaves alone, which are mostly search patterns. */
const withoutQuotedWildcards = (text: string): string =>
  text.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./gs, (quoted) => quoted.replace(/[*?[{]/g, "_"));

/**
 * Whether a shell command could reach one of `roots` through text the exact
 * checks above cannot resolve: a wildcard, a brace list, a path joined to a
 * short flag (`-C/folder`), the whole disk, or a `cd` to a folder that holds a
 * root. Below Full access these only ask, because such text is often a harmless pattern.
 *
 * `inFullAccess`, where nobody is asked, leaves out such harmless patterns: a command that
 * removes, moves, or re-permissions nothing counts only for wildcards the shell itself fills
 * in, or a search through the whole disk. A plain listing counts only where a wildcard can
 * match a root itself, not a folder that holds one. It looks at the whole command, since
 * `ls ~/x* | xargs rm` names the files in another part.
 */
export const couldExecuteCommandReachRoot = (
  toolCall: Record<string, unknown>,
  workDir: string,
  roots: ReadonlyArray<string>,
  inFullAccess = false,
): boolean => {
  const cwd = extractExecuteCwd(toolCall);
  const canonicalWorkDir = resolveExistingDirectory(workDir) ?? workDir;
  const guarded = roots
    .filter((root) => root.trim().length > 0)
    .flatMap((root) => {
      const canonical = canonicalizePathWithMissingTail(root) ?? root;
      const holdsWorkDir = isWithinDirectory(canonical, canonicalWorkDir);
      return [root, canonical].map((dir) => ({ dir, holdsWorkDir }));
    });
  if (guarded.length === 0) {
    return false;
  }
  const baseDir =
    cwd === null
      ? canonicalWorkDir
      : path.resolve(canonicalWorkDir, expandShellPathVars(cwd, canonicalWorkDir));

  const canMatchRoot = (pattern: string, patternDir: string, ignoreParents: boolean): boolean => {
    const absolute = path.resolve(patternDir, expandShellPathVars(pattern, patternDir));
    // Resolve links in the part before the first wildcard, as the shell would.
    const wildcardAt = absolute.search(/[*?[]/);
    const fixedEnd = wildcardAt === -1 ? absolute.length : absolute.lastIndexOf("/", wildcardAt);
    const fixed = absolute.slice(0, fixedEnd);
    const resolvedFixed = canonicalizePathWithMissingTail(fixed) ?? fixed;
    const resolved = `${resolvedFixed}${absolute.slice(fixedEnd)}`;
    const isInWorkDir = isWithinDirectory(canonicalWorkDir, resolvedFixed);
    return [absolute, resolved].some((candidate) => {
      const wanted = foldPathSegment(candidate).split("/").filter(Boolean);
      return guarded.some(({ dir, holdsWorkDir }) => {
        const actual = foldPathSegment(dir).split("/").filter(Boolean);
        // The working folder is the run's own, even below a root that holds it.
        if (
          (isInWorkDir && holdsWorkDir) ||
          (ignoreParents && wanted.length < actual.length && !wanted.includes("**"))
        ) {
          return false;
        }
        for (let index = 0; index < Math.min(wanted.length, actual.length); index += 1) {
          if (wanted[index] === "**") {
            return true;
          }
          if (!shellPatternMatches(wanted[index]!, actual[index]!)) {
            return false;
          }
        }
        return true;
      });
    });
  };

  const commandText = extractShellCommandText(toolCall);
  const commandLists = inFullAccess && isPlainListing(commandText, true);
  // Beside a command, a title only shows it, and can cut it short in the middle of a quote.
  const { strings } = collectInspectableExecuteStrings(
    inFullAccess && commandText.length > 0 ? { rawInput: toolCall.rawInput } : toolCall,
  );
  return executeTexts(toolCall, strings).some((text) => {
    const parts = splitShellCommand(text, baseDir);
    if (parts === null) {
      return true;
    }
    const onlyReads = inFullAccess && !parts.some(changesFiles);
    // Separate arguments are judged as the command they belong to.
    const onlyLists =
      onlyReads && (isPlainListing(text, true) || (commandLists && commandText.includes(text)));
    return parts.some((part) => {
      if (onlyReads && part.kind !== "command") {
        return false;
      }
      const movedDirs = part.baseDirs.filter((dir) => dir !== baseDir);
      if (
        (!onlyReads || (!onlyLists && readsDeeply(part))) &&
        (diskRootWords(part).length > 0 ||
          movedDirs.some((moved) => guarded.some(({ dir }) => isWithinDirectory(moved, dir))))
      ) {
        return true;
      }
      const removesFiles = changesFiles(part);
      // `eval` hands its quoted text to the shell, wildcards and all.
      const partText =
        onlyReads && programName(part.words) !== "eval"
          ? withoutQuotedWildcards(part.text)
          : part.text;
      return Array.from(extractCandidatePathTokens(partText)).some(([token, isFragment]) => {
        if (isSlashesOnly(token)) {
          return removesFiles && /^\/\*?$/.test(token);
        }
        if (part.kind === "file" && !/^[/~$]/.test(token)) {
          return false;
        }
        const flagPath = /^-[A-Za-z]+(?=[/~$.])(.+)$/.exec(token)?.[1];
        // `-F/` and `-d/` pass a separator.
        if (flagPath === "/" || (flagPath === undefined && !/[*?[{]/.test(token))) {
          return false;
        }
        // Naming what is in a folder that holds a root is fine, but not in the root itself.
        const ignoreParents =
          onlyLists || (!removesFiles && (isFragment || part.kind !== "command"));
        const patterns = expandShellBraces(flagPath ?? token);
        return (
          patterns === null ||
          patterns.some((pattern) =>
            part.baseDirs.some((dir) => canMatchRoot(pattern, dir, ignoreParents)),
          )
        );
      });
    });
  });
};

const isShellCommandParseable = (toolCall: Record<string, unknown>, workDir: string): boolean => {
  const cwd = extractExecuteCwd(toolCall);
  const canonicalWorkDir = resolveExistingDirectory(workDir) ?? workDir;
  const baseDir =
    cwd === null
      ? canonicalWorkDir
      : path.resolve(canonicalWorkDir, expandShellPathVars(cwd, canonicalWorkDir));
  const { strings, truncated } = collectInspectableExecuteStrings(toolCall);
  if (truncated) {
    return false;
  }
  return executeTexts(toolCall, strings).every((text) => splitShellCommand(text, baseDir) !== null);
};

export interface EvaluateShellCommandPolicyOptions {
  readonly toolCall: Record<string, unknown>;
  readonly mode: StudioPermissionMode;
  readonly workDir: string;
  readonly inputsDir?: string | null;
  /**
   * True ONLY when the caller's execution environment independently enforces
   * OS-level read-only access to `inputsDir` (e.g. Claude Code's sandbox in
   * `supervised` / `allow_edits` when `dangerouslyDisableSandbox` is not set).
   */
  readonly sandboxEnforcesReadOnlyInputs?: boolean;
  readonly protectedRoots: ReadonlyArray<string>;
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly extraWritableRoots?: ReadonlyArray<string>;
}

export type ShellCommandPolicyResult =
  | {
      readonly decision: "deny";
      readonly reason: "protected_root" | "may_reach_protected_root";
      readonly commandText: string;
    }
  | {
      readonly decision: "allow";
      readonly commandText: string;
    }
  | {
      readonly decision: "prompt";
      readonly reason:
        | "mode_requires_approval"
        | "uninspectable_command"
        | "read_only_root"
        | "may_reach_guarded_root";
      readonly commandText: string;
    };

/**
 * Unified shell-command permission evaluator shared by Claude Code, Codex, Antigravity,
 * OpenCode, and Pi:
 * - Hard-denies commands explicitly referencing or enclosing `protectedRoots` in ALL modes.
 * - Flags empty/unparseable commands (`uninspectable_command`), commands referencing
 *   `readOnlyRoots` (`read_only_root`), and wildcard/brace/`cd` evasions
 *   (`may_reach_guarded_root`) as requiring approval.
 * - Never prompts in `full_access`: denies what could reach `protectedRoots` without
 *   naming them (`may_reach_protected_root`) and allows the rest.
 */
export const evaluateShellCommandPolicy = (
  options: EvaluateShellCommandPolicyOptions,
): ShellCommandPolicyResult => {
  const commandText = extractShellCommandText(options.toolCall);

  if (
    doesExecuteCommandTouchProtectedRoot(options.toolCall, {
      workDir: options.workDir,
      protectedRoots: options.protectedRoots,
      ...(options.inputsDir !== undefined ? { inputsDir: options.inputsDir } : {}),
      ...(options.sandboxEnforcesReadOnlyInputs === true
        ? { sandboxEnforcesReadOnlyInputs: true }
        : {}),
      ...(options.extraWritableRoots !== undefined
        ? { extraWritableRoots: options.extraWritableRoots }
        : {}),
      ...(options.readOnlyRoots !== undefined ? { readOnlyRoots: options.readOnlyRoots } : {}),
    })
  ) {
    return { decision: "deny", reason: "protected_root", commandText };
  }

  if (options.mode === "full_access") {
    return couldExecuteCommandReachRoot(
      options.toolCall,
      options.workDir,
      options.protectedRoots,
      true,
    )
      ? { decision: "deny", reason: "may_reach_protected_root", commandText }
      : { decision: "allow", commandText };
  }

  if (commandText.length === 0 || !isShellCommandParseable(options.toolCall, options.workDir)) {
    return { decision: "prompt", reason: "uninspectable_command", commandText };
  }

  const readOnlyRoots = (options.readOnlyRoots ?? []).filter((root) => root.trim().length > 0);
  const trimmedInputsDir =
    options.sandboxEnforcesReadOnlyInputs === true &&
    options.inputsDir !== undefined &&
    options.inputsDir !== null
      ? options.inputsDir.trim()
      : "";
  const effectiveReadOnlyRoots =
    trimmedInputsDir.length > 0 ? [...readOnlyRoots, trimmedInputsDir] : readOnlyRoots;
  if (
    effectiveReadOnlyRoots.length > 0 &&
    doesExecuteCommandTouchRoots(
      options.toolCall,
      {
        workDir: options.workDir,
        protectedRoots: options.protectedRoots,
        ...(options.extraWritableRoots !== undefined
          ? { extraWritableRoots: options.extraWritableRoots }
          : {}),
        readOnlyRoots: effectiveReadOnlyRoots,
      },
      effectiveReadOnlyRoots,
      "readOnly",
    )
  ) {
    return { decision: "prompt", reason: "read_only_root", commandText };
  }

  if (
    couldExecuteCommandReachRoot(options.toolCall, options.workDir, [
      ...options.protectedRoots,
      ...effectiveReadOnlyRoots,
    ])
  ) {
    return { decision: "prompt", reason: "may_reach_guarded_root", commandText };
  }

  return { decision: "prompt", reason: "mode_requires_approval", commandText };
};
