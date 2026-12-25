import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Whether the person told an agent's own CLI to let some things through without
 * asking, which Zeke then never hears of. Codex even runs a command its rules
 * allow outside its sandbox, a read-only one included. Plain Node, for main and
 * the runner. What can't be read counts as a yes.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A file or folder that isn't there says nothing. */
const readOr = <A>(read: () => A, missing: A): A | null => {
  try {
    return read();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? missing : null;
  }
};

/** What a rules file may be made of; a string is one token, whatever it says. */
const ruleToken =
  /[ \t\n]+|#[^\r\n]*|(?<text>"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')|(?<word>[A-Za-z_]\w*)|(?<mark>[()[\],=])/uy;
const ruleArguments: ReadonlySet<string> = new Set([
  "pattern",
  "decision",
  "justification",
  "match",
  "not_match",
]);

/**
 * Whether a Codex rules file surely allows nothing: every statement is a plain
 * `prefix_rule(...)` of literals that says `prompt` or `forbidden` itself. A rule allows
 * unless it says otherwise, and the files are programs (Starlark), so anything else counts
 * as allowing. `codex execpolicy check` can't tell instead: it answers for one command.
 */
export const allowsNoCommand = (rules: string): boolean => {
  // Codex and this may not agree on where a line with a lone `\r` ends.
  const source = rules.replaceAll("\r\n", "\n");
  if (/"""|'''/u.test(source)) return false;
  const tokens: Array<string> = [];
  for (let at = 0; at < source.length; at = ruleToken.lastIndex) {
    ruleToken.lastIndex = at;
    const groups = ruleToken.exec(source)?.groups;
    if (groups === undefined) return false;
    const token = groups.text ?? groups.word ?? groups.mark;
    if (token !== undefined) tokens.push(token);
  }
  for (let at = 0; at < tokens.length; at += 1) {
    if (tokens[at] !== "prefix_rule" || tokens[at + 1] !== "(") return false;
    let lists = 0;
    let decision: string | undefined;
    for (at += 2; tokens[at] !== ")"; at += 1) {
      const token = tokens[at];
      if (token === undefined || token === "(") return false;
      if (token === "[") lists += 1;
      if (token === "]") lists -= 1;
      if (/^\w/u.test(token)) {
        if (lists !== 0 || !ruleArguments.has(token) || tokens[at + 1] !== "=") return false;
        if (token === "decision") {
          if (decision !== undefined || !/^[,)]$/u.test(tokens[at + 3] ?? "")) return false;
          decision = tokens[at + 2]?.slice(1, -1);
        }
      }
    }
    if (lists !== 0 || (decision !== "prompt" && decision !== "forbidden")) return false;
  }
  return true;
};

/** Whether the `rules` folder in a Codex config folder may allow any command. */
export const hasCodexAllowRules = (codexFolder: string): boolean => {
  const folder = path.join(codexFolder, "rules");
  const names = readOr(() => readdirSync(folder), []);
  return (
    names === null ||
    names
      .filter((name) => name.toLowerCase().endsWith(".rules"))
      .some((name) => {
        const rules = readOr(() => readFileSync(path.join(folder, name), "utf8"), "");
        return rules === null || !allowsNoCommand(rules);
      })
  );
};

/** The person's and this computer's Codex config folders, which every Codex thread reads. */
export const codexHomeFolders = (codexHome: string | null): ReadonlyArray<string> => [
  codexHome ?? path.join(homedir(), ".codex"),
  "/etc/codex",
];

/** `folder` and every folder above it. */
export const foldersUpFrom = (folder: string): ReadonlyArray<string> => {
  const folders = [path.resolve(folder)];
  for (let at = folders[0]!; path.dirname(at) !== at; at = path.dirname(at)) {
    folders.push(path.dirname(at));
  }
  return folders;
};

/** `agy`'s settings: any allow rule, or a tool permission that asks less than its usual one. */
export const antigravityLetsThrough = (
  antigravityHome: string | null,
  home = homedir(),
): boolean => {
  const folders = [
    path.join(home, ".gemini", "antigravity-cli"),
    ...(antigravityHome === null
      ? []
      : [antigravityHome, path.join(antigravityHome, "antigravity-cli")]),
  ];
  return folders.some((folder) => {
    const text = readOr(() => readFileSync(path.join(folder, "settings.json"), "utf8"), "{}");
    try {
      const settings: unknown = text === null ? null : JSON.parse(text);
      if (!isRecord(settings)) return true;
      const { permissions, toolPermission } = settings;
      const allow = isRecord(permissions) ? permissions.allow : undefined;
      return (
        (allow !== undefined && !(Array.isArray(allow) && allow.length === 0)) ||
        ![undefined, "request-review", "strict"].some((usual) => usual === toolPermission)
      );
    } catch {
      return true;
    }
  });
};
