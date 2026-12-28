import path from "node:path";
import { isRecord } from "./adapterUtils.ts";

/** What an agent's tool call says: its command, and whether a search stays where it starts. */

const executeCommandKeys: ReadonlySet<string> = new Set([
  "command",
  "cmd",
  "commandline",
  "script",
  "args",
  "argv",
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
