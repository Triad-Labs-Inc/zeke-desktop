import type { StudioProvider } from "@zeke/shared";
import { studioProviders } from "@zeke/shared";
import { createHmac } from "node:crypto";
import path from "node:path";
import {
  type ConnectionImportProblem,
  connectionImportLimits,
} from "../../../connectionImportsIpc.ts";
import { nonEmptyEnvValue, resolveConfigDir } from "../../../runner/providerEnv.ts";
import { type DescribedServer, describeServer, type WrittenServer } from "./importedServer.ts";
import { referencedName, safeLabel } from "./importSecrets.ts";
import { readSetupFile } from "./setupFile.ts";

/**
 * Finds the MCP servers in each agent's own settings files, as its makers document them:
 *
 * - Claude Code: https://code.claude.com/docs/en/mcp#mcp-installation-scopes
 * - Codex: https://developers.openai.com/codex/mcp and `/codex/config-reference`
 * - Antigravity: https://antigravity.google/docs/mcp
 * - OpenCode: https://opencode.ai/docs/mcp-servers (2.x) and https://opencode.ai/config.json (both)
 * - Pi: `packages/coding-agent/docs/mcp.md` in https://github.com/earendil-works/pi
 *
 * It only reads files, and never runs an agent to ask. So servers that come with a plugin, from
 * a company's managed settings or from an account on the web are not found. Everything read is
 * described (`importedServer.ts`) before it leaves here, and nothing is kept.
 */

/** Where to look. Never read from the process here, so that tests can't reach a real setup. */
export interface AgentSetupPlaces {
  readonly home: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** A folder the person linked, already checked to be where it was linked. */
export interface LinkedFolder {
  /** `null` for one linked to Personal. */
  readonly projectId: string | null;
  readonly codebaseId: string;
  /** Where the agent works: the linked folder, or a thread's own worktree of it. */
  readonly root: string;
  /** The linked folder itself. */
  readonly linkedRoot: string;
}

/** One that isn't where it was linked, or can't be read now: no agent's settings in it are known. */
export interface LostFolder {
  readonly projectId: string | null;
  readonly codebaseId: string;
  readonly rootPath: string;
}

export interface FoundServer {
  readonly provider: StudioProvider;
  readonly level: "user" | "project";
  readonly projectId: string | null;
  readonly codebaseId: string | null;
  readonly file: string;
  /** Safe to show; `null` when the name itself may be secret. */
  readonly name: string | null;
  /** `null` when this place says nothing about it. */
  readonly isOff: boolean | null;
  /** `null` when this only changes a server from another place, such as turning it off here. */
  readonly described: DescribedServer | null;
  /**
   * What was not read, though it takes its name's place: a server past the first ones of its file,
   * or a whole file, which may say anything about every name its agent has.
   */
  readonly unread: "server" | "file" | null;
  /** Another one after any change to the entry, its secret parts too, and it gives none away. */
  readonly mark: string;
  /** Tells two servers apart within an agent, as `name` may be missing. */
  readonly nameMark: string;
}

export interface AgentSetups {
  /** From the weakest place to the strongest: for one agent and name, the last one counts. */
  readonly servers: ReadonlyArray<FoundServer>;
  readonly problems: ReadonlyArray<ConnectionImportProblem>;
}

type Entry = Readonly<Record<string, unknown>>;

const isEntry = (value: unknown): value is Entry =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const entriesOf = (value: unknown): ReadonlyArray<[string, unknown]> =>
  isEntry(value) ? Object.entries(value) : [];
const keysOf = (value: unknown) => entriesOf(value).map(([key]) => key);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every(isText);

/** Settings that hold a sign-in or make one, whichever agent has them. */
const signInSettings = [
  "oauth",
  "auth",
  "authProviderType",
  "bearer_token",
  "bearer_token_env_var",
  "headersHelper",
  "http_headers_helper",
] as const;

/** `null` when the entry has no server of its own. */
type Reader = (entry: Entry) => WrittenServer | null;

const environmentOf = (variables: unknown) =>
  entriesOf(variables).map(([name, value]) => ({
    name,
    isWritten: !(
      isText(value) &&
      referencedName(value) === name &&
      /^(?:\$\{[^}]*\}|\{env:[^}]*\})$/u.test(value) &&
      !value.includes(":-")
    ),
  }));

const remote = (
  entry: Entry,
  url: unknown,
  isSupported: boolean,
  runsElsewhere = false,
): WrittenServer =>
  isText(url)
    ? {
        kind: "remote",
        url,
        headerNames: [
          ...keysOf(entry.headers),
          ...keysOf(entry.http_headers),
          ...keysOf(entry.env_http_headers),
        ],
        signInSettings: signInSettings.filter(
          (name) => entry[name] !== undefined && entry[name] !== false,
        ),
        blockedBy: [
          ...(isSupported ? [] : (["unsupported_transport"] as const)),
          ...(runsElsewhere ? (["runs_elsewhere"] as const) : []),
        ],
      }
    : { kind: "invalid" };

const local = (
  parts: {
    readonly command: unknown;
    readonly args: unknown;
    readonly folder: unknown;
    readonly environment: ReturnType<typeof environmentOf>;
  },
  runsElsewhere = false,
): WrittenServer =>
  isText(parts.command) &&
  parts.command.trim() !== "" &&
  (parts.args === undefined || isTextList(parts.args)) &&
  (parts.folder === undefined || isText(parts.folder))
    ? {
        kind: "local",
        command: parts.command,
        args: parts.args ?? [],
        folder: parts.folder,
        environment: parts.environment,
        blockedBy: runsElsewhere ? ["runs_elsewhere"] : [],
      }
    : { kind: "invalid" };

const readClaude: Reader = (entry) => {
  const { type, url, command } = entry;
  if (type === "sdk") return null;
  // Without a type it is a local one, and Claude Code skips an address that doesn't say.
  if (url !== undefined && command === undefined) {
    return remote(entry, url, type === "http" || type === "streamable-http");
  }
  return local({
    command,
    args: entry.args,
    folder: undefined,
    environment: environmentOf(entry.env),
  });
};

const readCodex: Reader = (entry) => {
  const { url, command, environment_id: environmentId } = entry;
  if (url === undefined && command === undefined) return null;
  // Codex takes no entry with both, as a project's and the person's own can make together.
  if (url !== undefined && command !== undefined) return { kind: "invalid" };
  const runsElsewhere = environmentId !== undefined && environmentId !== "local";
  if (command === undefined) return remote(entry, url, true, runsElsewhere);
  const passedOn = Array.isArray(entry.env_vars) ? entry.env_vars : [];
  return local(
    {
      command,
      args: entry.args,
      folder: entry.cwd,
      environment: [
        // Codex fills in no references.
        ...keysOf(entry.env).map((name) => ({ name, isWritten: true })),
        ...passedOn
          .map((item: unknown) => (isEntry(item) ? item.name : item))
          .filter(isText)
          .map((name) => ({ name, isWritten: false })),
      ],
    },
    runsElsewhere,
  );
};

const readAntigravity: Reader = (entry) => {
  const { command } = entry;
  if (command !== undefined) {
    return local({
      command,
      args: entry.args,
      folder: entry.cwd,
      environment: environmentOf(entry.env),
    });
  }
  const current = entry.serverUrl ?? entry.url;
  const old = entry.httpUrl ?? entry.sseUrl;
  return current === undefined && old === undefined
    ? null
    : remote(entry, current ?? old, current !== undefined);
};

const readOpenCode: Reader = (entry) => {
  const { type, url, command } = entry;
  if (type === "remote" || (type === undefined && url !== undefined)) {
    return remote(entry, url, true);
  }
  if (type === undefined && command === undefined) return null;
  const [program, ...args] = isTextList(command) ? command : [];
  return local({
    command: program,
    args,
    folder: entry.cwd,
    environment: environmentOf(entry.environment),
  });
};

const readPi = (home: string): Reader => {
  // Never put right on the way: see `isPlainPath`.
  const atHome = (value: unknown): unknown =>
    isText(value) && value.startsWith("~/") ? home + path.sep + value.slice(2) : value;
  return (entry) => {
    const { type, url, command } = entry;
    if (command !== undefined) {
      return local({
        command: atHome(command),
        args: Array.isArray(entry.args) ? entry.args.map(atHome) : entry.args,
        folder: atHome(entry.cwd),
        environment: environmentOf(entry.env),
      });
    }
    if (url === undefined && type === undefined) return null;
    return remote(entry, url, type === undefined || type === "http" || type === "streamable-http");
  };
};

const isOffIn = (entry: Entry): boolean | null =>
  typeof entry.enabled === "boolean"
    ? !entry.enabled
    : typeof entry.disabled === "boolean"
      ? entry.disabled
      : null;

const isOnlySwitch = (entry: Entry): boolean => keysOf(entry).every((key) => key === "enabled");

/** Codex merges a project's table into the person's own, key by key, and doesn't replace it. */
const merged = (base: Entry, over: Entry): Entry => ({
  ...base,
  ...Object.fromEntries(
    Object.entries(over).map(([key, value]) => {
      const before = Object.hasOwn(base, key) ? base[key] : undefined;
      return [key, isEntry(before) && isEntry(value) ? merged(before, value) : value];
    }),
  ),
});

interface SetupFile {
  readonly provider: StudioProvider;
  readonly file: string;
  readonly format: "json" | "toml";
  /** The project's folder, for a file that is in it. */
  readonly folder: LinkedFolder | null;
  /** Where the file counts, when that is not only in `folder`. */
  readonly countsIn?: ReadonlyArray<LinkedFolder>;
  readonly read: Reader;
  readonly parts: (settings: Entry) => ReadonlyArray<{
    readonly servers: unknown;
    /** Where they count. */
    readonly folder: LinkedFolder | null;
    /** Names turned off there, wherever they are from. */
    readonly turnedOff?: ReadonlyArray<string>;
  }>;
}

const openCodeServers = (settings: Entry): ReadonlyArray<unknown> => {
  if (!isEntry(settings.mcp)) return [];
  const { servers, ...older } = settings.mcp;
  // 2.x has them under `mcp.servers`; before, and still read, they were in `mcp` itself.
  return isEntry(servers) && servers.type === undefined ? [older, servers] : [settings.mcp];
};

const setupFiles = (
  { home, environment }: AgentSetupPlaces,
  folders: ReadonlyArray<LinkedFolder>,
): Readonly<Record<StudioProvider, ReadonlyArray<SetupFile>>> => {
  const folderOf = (variable: string, usual: string): string => {
    const own = resolveConfigDir(null, environment[variable]);
    return own === null ? usual : path.resolve(home, own);
  };

  const plain =
    (provider: StudioProvider, format: "json" | "toml", key: string, read: Reader) =>
    (file: string, folder: LinkedFolder | null): SetupFile => ({
      provider,
      file,
      format,
      folder,
      read,
      parts: (settings) => [{ servers: settings[key], folder }],
    });
  const claude = plain("claude-code", "json", "mcpServers", readClaude);
  const codex = plain("codex", "toml", "mcp_servers", readCodex);
  const antigravity = plain("antigravity", "json", "mcpServers", readAntigravity);
  const pi = plain("pi", "json", "mcpServers", readPi(home));

  const openCode = (
    directory: string,
    folder: LinkedFolder | null,
    names: ReadonlyArray<string> = ["opencode.json", "opencode.jsonc"],
  ): ReadonlyArray<SetupFile> =>
    names.map((name) => ({
      provider: "opencode",
      file: path.join(directory, name),
      format: "json",
      folder,
      read: readOpenCode,
      parts: (settings) => openCodeServers(settings).map((servers) => ({ servers, folder })),
    }));
  const openCodeOwn = resolveConfigDir(null, environment.OPENCODE_CONFIG_DIR);

  const claudeOwnFile = path.join(folderOf("CLAUDE_CONFIG_DIR", home), ".claude.json");
  const claudeOwn = claude(claudeOwnFile, null);
  return {
    "claude-code": [
      claudeOwn,
      ...folders.map((folder) => claude(path.join(folder.root, ".mcp.json"), folder)),
      {
        // Its servers for one project are in the person's own file too, by the project's path.
        ...claudeOwn,
        countsIn: folders,
        // A worktree may be under its own path, or share the repository's.
        parts: (settings) =>
          folders.flatMap((folder) =>
            [...new Set([folder.linkedRoot, folder.root])].flatMap((place) => {
              const project = entriesOf(settings.projects).find(([root]) => root === place)?.[1];
              if (!isEntry(project)) return [];
              const turnedOff = isTextList(project.disabledMcpServers)
                ? project.disabledMcpServers
                : [];
              return [{ servers: project.mcpServers, folder, turnedOff }];
            }),
          ),
      },
    ],
    codex: [
      codex(path.join(folderOf("CODEX_HOME", path.join(home, ".codex")), "config.toml"), null),
      ...folders.map((folder) => codex(path.join(folder.root, ".codex", "config.toml"), folder)),
    ],
    antigravity: [
      antigravity(path.join(home, ".gemini", "config", "mcp_config.json"), null),
      ...folders.map((folder) =>
        antigravity(path.join(folder.root, ".agents", "mcp_config.json"), folder),
      ),
    ],
    opencode: [
      ...openCode(
        path.join(
          nonEmptyEnvValue(environment.XDG_CONFIG_HOME) ?? path.join(home, ".config"),
          "opencode",
        ),
        null,
        ["config.json", "opencode.json", "opencode.jsonc"],
      ),
      // A file in an `.opencode` folder counts for more than any outside of one.
      ...folders.flatMap((folder) => openCode(folder.root, folder)),
      ...openCode(path.join(home, ".opencode"), null),
      ...folders.flatMap((folder) => openCode(path.join(folder.root, ".opencode"), folder)),
      ...(openCodeOwn === null ? [] : openCode(path.resolve(home, openCodeOwn), null)),
    ],
    pi: [
      pi(
        path.join(folderOf("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent")), "mcp.json"),
        null,
      ),
      ...folders.map((folder) => pi(path.join(folder.root, ".pi", "mcp.json"), folder)),
    ],
  };
};

/**
 * `markKey` makes the marks: with a key nobody else has, a short secret can't be guessed from the
 * mark of its entry.
 */
export const readAgentSetups = async (
  places: AgentSetupPlaces,
  folders: ReadonlyArray<LinkedFolder>,
  markKey: Uint8Array,
  providers: ReadonlyArray<StudioProvider> = studioProviders,
  lost: ReadonlyArray<LostFolder> = [],
): Promise<AgentSetups> => {
  const servers: Array<FoundServer> = [];
  const problems: Array<ConnectionImportProblem> = [];
  const markOf = (...parts: ReadonlyArray<unknown>) =>
    createHmac("sha256", markKey).update(JSON.stringify(parts)).digest("hex");

  const placeOf = (
    { provider, file }: Pick<SetupFile, "provider" | "file">,
    folder: Pick<LinkedFolder, "projectId" | "codebaseId"> | null,
  ) => ({
    provider,
    level: folder === null ? ("user" as const) : ("project" as const),
    projectId: folder?.projectId ?? null,
    codebaseId: folder?.codebaseId ?? null,
    file,
  });

  /** The person's own entries in Codex, by name. */
  const ownInCodex = new Map<string, Entry>();

  const readServers = (setup: SetupFile, settings: Entry) => {
    const { maxServersPerFile, maxSwitchesPerFile } = connectionImportLimits;
    const found: Array<FoundServer> = [];
    // Counted apart: without one of these, a server that is off would seem to be on.
    let described = 0;
    let switches = 0;
    for (const { servers: written, folder, turnedOff } of setup.parts(settings)) {
      const place = placeOf(setup, folder);
      const add = (
        name: string,
        entry: unknown,
        isOff: boolean | null,
        own: WrittenServer | null,
      ) => {
        if (own !== null) described += 1;
        const isPastLimit = own !== null && described > maxServersPerFile;
        const taken = isPastLimit ? null : own;
        if (taken === null) switches += 1;
        if (taken === null && switches > maxSwitchesPerFile) return;
        found.push({
          ...place,
          name: safeLabel(name),
          isOff,
          described: taken && describeServer(taken, folder?.root ?? null, places.home),
          unread: isPastLimit ? "server" : null,
          mark: markOf(place, name, entry),
          nameMark: markOf(name),
        });
      };
      for (const [name, entry] of entriesOf(written)) {
        if (isEntry(entry)) {
          const base = ownInCodex.get(name);
          if (setup.provider === "codex" && folder === null) ownInCodex.set(name, entry);
          const whole =
            base === undefined || setup.provider !== "codex" || isOnlySwitch(entry)
              ? entry
              : merged(base, entry);
          const own = setup.read(whole);
          const isOff = isOffIn(whole);
          if (own !== null || isOff !== null) add(name, whole, isOff, own);
        }
      }
      for (const name of turnedOff ?? []) add(name, null, true, null);
    }
    const lacksSwitches = switches > maxSwitchesPerFile;
    return { found, lacksSwitches, isCut: lacksSwitches || described > maxServersPerFile };
  };

  const readOnce = new Map<string, ReturnType<typeof readSetupFile>>();
  const files = setupFiles(places, folders);
  for (const provider of providers) {
    type ForName = (nameMark: string) => FoundServer;
    const inOrder: Array<FoundServer | ForName> = [];
    /** Any name may be in it, which is only known once all the files are read. */
    const passOverAt = (
      place: ReturnType<typeof placeOf>,
      problem: ConnectionImportProblem["problem"],
    ) => {
      const mark = markOf(place, problem);
      inOrder.push((nameMark) => ({
        ...place,
        name: null,
        isOff: null,
        described: null,
        unread: "file",
        mark,
        nameMark,
      }));
    };
    for (const setup of files[provider]) {
      const passOver = (problem: ConnectionImportProblem["problem"]) => {
        for (const folder of setup.countsIn ?? [setup.folder]) {
          passOverAt(placeOf(setup, folder), problem);
        }
      };
      const report = (problem: ConnectionImportProblem["problem"]) => {
        if (!problems.some((one) => one.file === setup.file && one.problem === problem)) {
          problems.push({ provider, file: setup.file, problem });
        }
      };
      const reading =
        readOnce.get(setup.file) ??
        readSetupFile(setup.file, setup.format, setup.folder?.root ?? null);
      readOnce.set(setup.file, reading);
      const result = await reading;
      if (result.kind === "problem") {
        report(result.problem);
        passOver(result.problem);
      }
      if (result.kind !== "read") continue;
      try {
        if (!isEntry(result.value)) throw new Error("Not an object.");
        const { found, isCut, lacksSwitches } = readServers(setup, result.value);
        inOrder.push(...found);
        if (isCut) report("too_many_servers");
        if (lacksSwitches) passOver("too_many_servers");
      } catch {
        report("broken");
        passOver("broken");
      }
    }
    for (const folder of lost) {
      passOverAt(placeOf({ provider, file: folder.rootPath }, folder), "folder_moved");
    }
    // Nothing comes of a name that no file describes a server for.
    const names = new Set(
      inOrder.flatMap((one) =>
        typeof one === "function" || one.described === null ? [] : [one.nameMark],
      ),
    );
    for (const one of inOrder) {
      if (typeof one !== "function") servers.push(one);
      else for (const nameMark of names) servers.push(one(nameMark));
    }
  }
  return { servers, problems };
};
