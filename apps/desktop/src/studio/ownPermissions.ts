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

const hasAllowRule = (rules: string): boolean => {
  const code = rules.replace(/^\s*#.*$/gmu, "");
  // A rule allows unless it says otherwise.
  const others = code.match(/\bdecision\s*=\s*["'](?:prompt|forbidden)["']/gu)?.length ?? 0;
  return (code.match(/\bprefix_rule\s*\(/gu)?.length ?? 0) > others;
};

/** Whether the `rules` folder in a Codex config folder allows any command. */
export const hasCodexAllowRules = (codexFolder: string): boolean => {
  const folder = path.join(codexFolder, "rules");
  const names = readOr(() => readdirSync(folder), []);
  return (
    names === null ||
    names
      .filter((name) => name.endsWith(".rules"))
      .some((name) => {
        const rules = readOr(() => readFileSync(path.join(folder, name), "utf8"), "");
        return rules === null || hasAllowRule(rules);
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

const codexLetsThrough = (codexHome: string | null, workDir: string | null): boolean =>
  [
    ...codexHomeFolders(codexHome),
    ...(workDir === null
      ? []
      : foldersUpFrom(workDir).map((folder) => path.join(folder, ".codex"))),
  ].some((folder) => {
    const config = readOr(() => readFileSync(path.join(folder, "config.toml"), "utf8"), "");
    return (
      config === null ||
      /approval_mode\s*=\s*["']approve["']/u.test(config) ||
      hasCodexAllowRules(folder)
    );
  });

/** `agy`'s settings: any allow rule, or a tool permission that asks less than its usual one. */
const antigravityLetsThrough = (antigravityHome: string | null, home: string): boolean => {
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

/**
 * Whether a thread on this agent could do things unasked in a mode that says
 * the person is asked. Claude Code, OpenCode and Pi are run without the
 * person's own rules, or with Zeke's after them.
 */
export const letsThingsThrough = (
  agent: { readonly provider: string; readonly configDir: string | null },
  workDir: string | null,
  home = homedir(),
): boolean =>
  agent.provider === "codex"
    ? codexLetsThrough(agent.configDir, workDir)
    : agent.provider === "antigravity" && antigravityLetsThrough(agent.configDir, home);
