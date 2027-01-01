import { Result } from "effect";
import { parse as parseToml } from "effect/encoding/Toml";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import type { ConnectionImportProblem } from "../../../connectionImportsIpc.ts";

/** Opens an agent's settings file to read it, and nothing else. No error says what is in it. */

export type SetupFileResult =
  | { readonly kind: "read"; readonly value: unknown }
  | { readonly kind: "missing" }
  | { readonly kind: "problem"; readonly problem: ConnectionImportProblem["problem"] };

export const maxSetupFileBytes = 1024 * 1024;
/** Claude Code keeps a history of every project beside its servers, so that one gets large. */
const maxClaudeFileBytes = 8 * 1024 * 1024;

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

/** JSON as agents read it: with comments and trailing commas. In one pass, as files may be huge. */
export const parseJsonc = (text: string): unknown => {
  const kept: Array<string> = [];
  /** Where in `kept` a comma waits that is dropped if the list ends after it. */
  let comma = -1;
  let index = text.startsWith("\uFEFF") ? 1 : 0;
  while (index < text.length) {
    const character = text.charAt(index);
    const pair = text.slice(index, index + 2);
    if (pair === "//") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (pair === "/*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) throw new SyntaxError();
      index = end + 2;
      continue;
    }
    const start = index;
    index += 1;
    if (character === '"') {
      while (index < text.length && text.charAt(index) !== '"') {
        index += text.charAt(index) === "\\" ? 2 : 1;
      }
      index += 1;
    }
    if (character === ",") {
      comma = kept.length;
    } else if (!/\s/u.test(character)) {
      if ((character === "}" || character === "]") && comma !== -1) kept[comma] = "";
      comma = -1;
    }
    kept.push(text.slice(start, index));
  }
  return JSON.parse(kept.join(""));
};

const parsers = {
  json: (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return parseJsonc(text);
    }
  },
  // @effect-diagnostics-next-line unstableApiUsage:off
  toml: (text: string): unknown => Result.getOrThrow(parseToml(text)),
};

/** A repository can hold a link to any file of the person's. */
const hasLinkBelow = async (root: string, file: string): Promise<boolean> => {
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) return true;
  }
  return false;
};

/** With `root`, no link below it is followed. People do link their own settings files elsewhere. */
export const readSetupFile = async (
  file: string,
  format: keyof typeof parsers,
  root: string | null,
): Promise<SetupFileResult> => {
  let text: string;
  try {
    if (root !== null && (await hasLinkBelow(root, file))) {
      return { kind: "problem", problem: "outside_project" };
    }
    const handle = await open(
      file,
      // Not blocking: a pipe in its place would never answer.
      constants.O_RDONLY | constants.O_NONBLOCK | (root === null ? 0 : constants.O_NOFOLLOW),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { kind: "problem", problem: "unreadable" };
      const isClaudeFile = path.basename(file) === ".claude.json";
      if (stat.size > (isClaudeFile ? maxClaudeFileBytes : maxSetupFileBytes))
        return { kind: "problem", problem: "too_large" };
      // One more than it holds, so one that grows meanwhile is noticed and never read whole.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > stat.size) return { kind: "problem", problem: "unreadable" };
      text = buffer.toString("utf8", 0, length);
    } finally {
      await handle.close();
    }
  } catch (error) {
    return isMissing(error) ? { kind: "missing" } : { kind: "problem", problem: "unreadable" };
  }
  if (text.trim() === "") return { kind: "read", value: {} };
  try {
    return { kind: "read", value: parsers[format](text) };
  } catch {
    // The parsers' own messages quote the file.
    return { kind: "problem", problem: "broken" };
  }
};
