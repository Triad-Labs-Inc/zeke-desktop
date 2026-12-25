import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { nonEmptyEnvValue } from "../providerEnv.ts";
import { isRecord } from "./adapterUtils.ts";
import { studioDocumentMcpServerName } from "./documentOpsTools.ts";

/**
 * A config folder for an OpenCode run without its own setup (`AdapterRunInput.withoutOwnSetup`)
 * or that may only read. Checked against OpenCode 1.16.2 and 1.17.0 (`readOnlyAgents.ts`).
 *
 * OpenCode has no switch against the person's own setup: whatever its permissions say, it
 * starts their MCP servers and runs their `tools` files, from `~/.config/opencode`,
 * `~/.opencode` and `OPENCODE_CONFIG_DIR`. So it is shown other folders instead, with nothing
 * in them but the providers and models the person set, which it may need to run at all. The
 * sign-ins (`auth.json`) and sessions are in its data folder, which stays.
 */

/** The SDKs that are part of OpenCode. It downloads and runs any other a provider names. */
const bundledProviderSdks: ReadonlySet<string> = new Set([
  "@ai-sdk/alibaba",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/amazon-bedrock/mantle",
  "@ai-sdk/anthropic",
  "@ai-sdk/azure",
  "@ai-sdk/cerebras",
  "@ai-sdk/cohere",
  "@ai-sdk/deepinfra",
  "@ai-sdk/gateway",
  "@ai-sdk/github-copilot",
  "@ai-sdk/google",
  "@ai-sdk/google-vertex",
  "@ai-sdk/google-vertex/anthropic",
  "@ai-sdk/groq",
  "@ai-sdk/mistral",
  "@ai-sdk/openai",
  "@ai-sdk/openai-compatible",
  "@ai-sdk/perplexity",
  "@ai-sdk/togetherai",
  "@ai-sdk/vercel",
  "@ai-sdk/xai",
  "@openrouter/ai-sdk-provider",
  "gitlab-ai-provider",
  "venice-ai-sdk-provider",
]);

const runsOwnCode = (provider: unknown): boolean => {
  if (!isRecord(provider)) return true;
  const models = isRecord(provider.models) ? Object.values(provider.models) : [];
  return [
    provider.npm,
    ...models.map((model) =>
      isRecord(model) && isRecord(model.provider) ? model.provider.npm : undefined,
    ),
  ].some((npm) => npm !== undefined && !(typeof npm === "string" && bundledProviderSdks.has(npm)));
};

const carriedKeys = [
  "provider",
  "model",
  "small_model",
  "enabled_providers",
  "disabled_providers",
] as const;

/** JSON with comments and trailing commas, as OpenCode reads it. */
const parseJsonc = (text: string): unknown =>
  JSON.parse(
    text
      .replace(/^\uFEFF/u, "")
      .replace(
        /("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
        (_all, string: string | undefined) => string ?? "",
      )
      .replace(
        /("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/gu,
        (_all, string: string | undefined) => string ?? "",
      ),
  );

/** OpenCode replaces `{file:./key}` by that file, from the folder of the config that says so. */
const withAbsoluteFiles = (value: unknown, folder: string): unknown => {
  if (typeof value === "string") {
    return value.replace(/\{file:([^}]+)\}/gu, (all, file: string) =>
      file.startsWith("~/") || path.isAbsolute(file) ? all : `{file:${path.resolve(folder, file)}}`,
    );
  }
  if (Array.isArray(value)) return value.map((item) => withAbsoluteFiles(item, folder));
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, withAbsoluteFiles(item, folder)]),
      )
    : value;
};

const merge = (base: unknown, over: unknown): unknown =>
  isRecord(base) && isRecord(over)
    ? {
        ...base,
        ...Object.fromEntries(
          Object.entries(over).map(([key, value]) => [key, merge(base[key], value)]),
        ),
      }
    : over;

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const readOwnConfig = async (files: ReadonlyArray<string>): Promise<Record<string, unknown>> => {
  let config: Record<string, unknown> = {};
  for (const file of files) {
    const text = await readFile(file, "utf8").catch((error: unknown) => {
      if (isMissing(error)) return "";
      throw error;
    });
    if (text.trim().length === 0) continue;
    const own = parseJsonc(text);
    if (!isRecord(own)) throw new Error("Not an object.");
    for (const key of carriedKeys) {
      if (own[key] === undefined) continue;
      config = {
        ...config,
        [key]: merge(config[key], withAbsoluteFiles(own[key], path.dirname(file))),
      };
    }
  }
  return config;
};

/** The providers and models of the person's own config, without what would run code of theirs. */
const carriedConfig = (own: Readonly<Record<string, unknown>>) => {
  const providers = Object.entries(isRecord(own.provider) ? own.provider : {});
  const leftOut = providers.filter(([, provider]) => runsOwnCode(provider)).map(([id]) => id);
  const disabled: ReadonlyArray<unknown> = Array.isArray(own.disabled_providers)
    ? own.disabled_providers
    : [];
  return {
    leftOut,
    config: {
      // OpenCode adds it to a file that has none.
      $schema: "https://opencode.ai/config.json",
      ...own,
      provider: Object.fromEntries(providers.filter(([id]) => !leftOut.includes(id))),
      // Else OpenCode's own provider of that name would get what was meant for the person's.
      disabled_providers: [...disabled, ...leftOut],
    },
  };
};

export interface OpenCodeWithoutOwnSetup {
  /** What replaces the person's config folders for OpenCode; `OPENCODE_CONFIG_DIR` must not be set. */
  readonly env: Readonly<Record<string, string>>;
  /** Providers the person set up that this run goes without, as they run code of their own. */
  readonly providersLeftOut: ReadonlyArray<string>;
  readonly cleanup: () => Promise<void>;
}

const inFolder = (folder: string, ...names: ReadonlyArray<string>): ReadonlyArray<string> =>
  names.map((name) => path.join(folder, name));

export const materializeOpenCodeWithoutOwnSetup = async (options: {
  readonly configDir: string | null;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<OpenCodeWithoutOwnSetup> => {
  const baseEnv = options.baseEnv ?? process.env;
  const home = nonEmptyEnvValue(baseEnv.HOME) ?? homedir();
  const ownConfigHome = nonEmptyEnvValue(baseEnv.XDG_CONFIG_HOME) ?? path.join(home, ".config");
  const own = await readOwnConfig([
    // In the order OpenCode reads them; the last one wins.
    ...inFolder(
      path.join(ownConfigHome, "opencode"),
      "config.json",
      "opencode.json",
      "opencode.jsonc",
    ),
    ...inFolder(path.join(home, ".opencode"), "opencode.json", "opencode.jsonc"),
    ...(options.configDir === null
      ? []
      : inFolder(options.configDir, "opencode.json", "opencode.jsonc")),
  ]).catch(() => {
    throw new Error(
      "Zeke can't read OpenCode's own settings, so it can't tell which providers this thread needs.",
    );
  });

  const { config, leftOut } = carriedConfig(own);
  const root = await mkdtemp(path.join(tmpdir(), "zeke-opencode-"));
  const configHome = path.join(root, "config");
  const folder = path.join(configHome, "opencode");
  const emptyHome = path.join(root, "home");
  const cleanup = async () => {
    await chmod(folder, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await mkdir(emptyHome, { mode: 0o700 });
    await writeFile(path.join(folder, "opencode.json"), JSON.stringify(config), {
      mode: 0o600,
    });
    // OpenCode installs a package in every config folder it may write in.
    await chmod(folder, 0o500);
    // Commands of the thread get this folder too, and `git` and `gh` keep their settings there.
    for (const name of await readdir(ownConfigHome).catch(() => [])) {
      if (name === "opencode") continue;
      await symlink(path.join(ownConfigHome, name), path.join(configHome, name));
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return {
    env: {
      XDG_CONFIG_HOME: configHome,
      // Where OpenCode looks for `.opencode`, and only OpenCode; `HOME` stays for all else.
      OPENCODE_TEST_HOME: emptyHome,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_PURE: "1",
    },
    providersLeftOut: leftOut,
    cleanup,
  };
};

/**
 * What OpenCode would still start by itself, from the config it says it uses: a company's, which
 * comes with a sign-in or this computer and which nothing turns off. It starts them with the
 * first prompt, not before.
 */
export const startedByOpenCode = (config: unknown): ReadonlyArray<string> | null => {
  if (!isRecord(config)) return null;
  const servers = Object.entries(isRecord(config.mcp) ? config.mcp : {}).filter(
    ([name, server]) =>
      name !== studioDocumentMcpServerName && !(isRecord(server) && server.enabled === false),
  );
  return [
    ...servers.map(([name]) => name),
    ...["lsp", "formatter"].filter((name) => Boolean(config[name])),
  ];
};
