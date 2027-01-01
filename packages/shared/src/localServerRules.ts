import type { LocalConnectionServer } from "./StudioConnections.ts";
import { canonicalJsonStringify } from "./studioState.ts";

/**
 * Pure, Effect-free rules for MCP servers that run on the person's own computer:
 * which commands Zeke starts at all, and what a person says yes to before the first start.
 *
 * A yes is worth something only for a command that can be read. So a command line is taken
 * apart here by the options of each known tool, and anything else in its place refuses it:
 * a missed option could load other code than what the person saw.
 */

export const localServerLimits = {
  /** One MCP message, either way, in bytes. The largest tool result fits, with its envelope. */
  maxMessageBytes: 8 * 1024 * 1024 + 64 * 1024,
  maxFailureDetailLength: 300,
  maxEnvironmentValueLength: 32_768,
  /** Of one file whose contents are part of the yes. */
  maxFileBytes: 512 * 1024 * 1024,
} as const;

export type LocalServerRefusal =
  /** A shell given its script as text, or reading it from what Zeke writes. */
  | { readonly reason: "shell"; readonly program: string }
  /** Code in the command line, such as `node -e`. */
  | { readonly reason: "inline_code"; readonly program: string }
  /** A program that only starts another one, such as `env`. */
  | { readonly reason: "wrapper"; readonly program: string }
  /** What runs could change without anyone here changing it. */
  | { readonly reason: "unpinned_package"; readonly program: string; readonly package: string }
  /** Zeke can't tell for certain what it would run. `argument` is where it stopped. */
  | { readonly reason: "unreadable"; readonly program: string; readonly argument: string | null }
  /** It changes which code is loaded, holds a sign-in Zeke never passes on, or is Zeke's to set. */
  | { readonly reason: "environment_name"; readonly name: string }
  /** The value of a variable stands in the command line. */
  | { readonly reason: "environment_value"; readonly name: string }
  | { readonly reason: "folder_not_absolute" }
  | { readonly reason: "folder_missing" }
  | { readonly reason: "command_missing"; readonly program: string }
  /** The script is not there, or isn't a file that can be read. */
  | { readonly reason: "file_unreadable"; readonly path: string };

export interface LocalServerPackage {
  readonly name: string;
  /** An exact version, or for a container image its digest. */
  readonly version: string;
}

/** What a command line runs, as far as it alone can tell. */
export interface LocalServerReading {
  /** Files of code it names, as written. */
  readonly scripts: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<LocalServerPackage>;
  /** `false` for a program Zeke knows nothing about. */
  readonly isKnownProgram: boolean;
}

type ReadCommand =
  | ({ readonly ok: true } & LocalServerReading)
  | { readonly ok: false; readonly refusal: LocalServerRefusal };

const packageRunners = new Set(
  "npx npm pnx pnpx pn pnpm yarn yarnpkg bunx bun uvx uv pipx docker podman nerdctl corepack".split(
    " ",
  ),
);

/** Whether a program of this name runs packages, for one that is started as a script. */
export const isPackageRunner = (program: string): boolean => packageRunners.has(program);

/** Those that are JavaScript themselves: a server may well have a `docker.js` of its own. */
const scriptedRunners = new Set("npx npm pnx pnpx pn pnpm yarn yarnpkg corepack".split(" "));

/**
 * `/usr/bin/Python3.12` and `python.exe` are `python`, and `npx-cli.js` is `npx`. macOS finds
 * files whatever their case.
 */
export const programNameOf = (command: string): string => {
  const base = command.slice(Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\")) + 1);
  const name = base.toLowerCase().replace(/\.(exe|com|cmd|bat|ps1)$/u, "");
  const runner = name.replace(/(-cli)?\.[cm]?js$/u, "");
  if (scriptedRunners.has(runner)) return runner;
  const versioned =
    /^(python|pypy|node|ruby|perl|php|luajit|lua|bash|zsh|ksh|pwsh|java)w?(?:-?\d[\d.-]*[a-z]{0,3})?$/u.exec(
      name,
    );
  return versioned?.[1] ?? name;
};

const shells = new Set(
  "sh bash zsh dash ash ksh mksh rbash rksh rzsh fish csh tcsh nu elvish xonsh cmd powershell pwsh osascript".split(
    " ",
  ),
);
/** Those that take `-eux` and then a file, all alike. */
const plainShells = new Set("sh bash zsh dash ash ksh mksh".split(" "));

/** Programs that start whatever else they are told to, by a name, a recipe or an address. */
const wrappers = new Set(
  (
    "env sudo doas su nohup nice ionice time timeout gtimeout stdbuf setsid script unbuffer expect " +
    "xargs parallel watch command busybox toybox arch caffeinate open chroot unshare " +
    "nsenter coreutils systemd-run launchctl ssh find awk gawk mawk nawk sed vim make gmake just task rake " +
    "gradle mvn go cargo dotnet nix nix-shell nix-build direnv mise asdf volta fnm nvm corepack " +
    "dotenv dotenvx poetry pdm hatch rye pixi conda mamba deno kubectl docker-compose flatpak snap " +
    "wsl rundll32 wscript cscript mshta npm-run-all concurrently nodemon"
  ).split(" "),
);

interface OptionRules {
  readonly flags?: ReadonlyArray<string>;
  /** Options whose value is the next argument, or follows an `=`. */
  readonly values?: ReadonlyArray<string>;
}

interface Options {
  readonly taken: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly rest: ReadonlyArray<string>;
}

/** The options before the first other argument, or the one that isn't known. */
const readOptions = (
  args: ReadonlyArray<string>,
  { flags = [], values = [] }: OptionRules,
): Options | { readonly unknown: string } => {
  const taken: Array<{ readonly name: string; readonly value: string }> = [];
  let index = 0;
  for (let arg = args[index]; arg?.startsWith("-") === true; arg = args[index]) {
    if (arg === "--") return { taken, rest: args.slice(index + 1) };
    index += 1;
    if (flags.includes(arg)) continue;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const value = equals > 0 ? arg.slice(equals + 1) : args[index];
    if (!values.includes(name) || value === undefined) return { unknown: arg };
    if (equals <= 0) index += 1;
    taken.push({ name, value });
  }
  return { taken, rest: args.slice(index) };
};

const refuse = (refusal: LocalServerRefusal): ReadCommand => ({ ok: false, refusal });
const unreadable = (program: string, argument: string | null = null): ReadCommand =>
  refuse({ reason: "unreadable", program, argument });
const runs = (
  scripts: ReadonlyArray<string>,
  packages: ReadonlyArray<LocalServerPackage> = [],
): ReadCommand => ({ ok: true, scripts, packages, isKnownProgram: true });

interface InterpreterRules extends OptionRules {
  /** Options that take code. A short one may have the code right behind it. */
  readonly inline: ReadonlyArray<string>;
}

const interpreters: Readonly<Record<string, InterpreterRules>> = {
  node: {
    flags: [
      "--no-warnings",
      "--no-deprecation",
      "--enable-source-maps",
      "--experimental-strip-types",
      "--use-system-ca",
    ],
    inline: ["-e", "--eval", "-p", "--print", "-pe"],
  },
  python: {
    flags: ["-u", "-B", "-E", "-s", "-I", "-O", "-OO"],
    inline: ["-c"],
  },
  ruby: { inline: ["-e"] },
  perl: { inline: ["-e", "-E"] },
  php: { inline: ["-r", "--run"] },
  lua: { inline: ["-e"] },
  tsx: { inline: ["-e", "--eval", "-p", "--print"] },
  "ts-node": { inline: ["-e", "--eval", "-p", "--print"] },
};
/** Other names of the same program, which take the same options. */
const aliases = new Map([
  ["nodejs", "node"],
  ["pypy", "python"],
  ["luajit", "lua"],
  ["pn", "pnpm"],
  ["pnx", "pnpx"],
  ["yarnpkg", "yarn"],
  ["bunx", "bun"],
  ["podman", "docker"],
  ["nerdctl", "docker"],
]);
/** `-` would be what Zeke writes to it, and Java reads more options from `@file`. */
const isScriptName = (argument: string | undefined): argument is string =>
  argument !== undefined && /^[^-+@]/u.test(argument);

const isInline = (argument: string, options: ReadonlyArray<string>) =>
  options.some((option) =>
    option.startsWith("--")
      ? argument === option || argument.startsWith(`${option}=`)
      : argument.startsWith(option),
  );

const readInterpreter = (
  program: string,
  rules: InterpreterRules,
  args: ReadonlyArray<string>,
): ReadCommand => {
  const options = readOptions(args, rules);
  if ("unknown" in options) {
    return isInline(options.unknown, rules.inline)
      ? refuse({ reason: "inline_code", program })
      : unreadable(program, options.unknown);
  }
  const [script] = options.rest;
  // Without a script it would run what Zeke writes to it.
  return isScriptName(script) ? runs([script]) : unreadable(program, script ?? null);
};

const readShell = (program: string, args: ReadonlyArray<string>): ReadCommand => {
  const options = plainShells.has(program)
    ? readOptions(args, { flags: ["-e", "-u", "-x", "-eu", "-ex", "-ux", "-eux"] })
    : { unknown: "" };
  if ("unknown" in options) {
    return plainShells.has(program) && !/^-[a-z]*[cs]/iu.test(options.unknown)
      ? unreadable(program, options.unknown)
      : refuse({ reason: "shell", program });
  }
  const [script] = options.rest;
  return isScriptName(script) ? runs([script]) : refuse({ reason: "shell", program });
};

const readJava = (args: ReadonlyArray<string>): ReadCommand => {
  const [option, jar] = args;
  return option === "-jar" && isScriptName(jar) ? runs([jar]) : unreadable("java", option ?? null);
};

const npmPackage = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)@(.+)$/iu;
const npmVersion = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/iu;
const pythonPackage = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\[[a-z0-9._,-]+\])?)(?:==|@)(.+)$/iu;
const pythonVersion = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/iu;
const image = /^([a-z0-9][a-z0-9._/:-]*)@(sha256:[0-9a-f]{64})$/u;

type Registry = "npm" | "python";

const pinned = (registry: Registry, spec: string): LocalServerPackage | undefined => {
  const [, name, version] = (registry === "npm" ? npmPackage : pythonPackage).exec(spec) ?? [];
  return name !== undefined &&
    version !== undefined &&
    (registry === "npm" ? npmVersion : pythonVersion).test(version)
    ? { name, version }
    : undefined;
};

/**
 * A package runner: packages by option, then the program, which is itself a package unless one
 * was given by option.
 */
const readRunner = (
  program: string,
  args: ReadonlyArray<string>,
  rules: OptionRules & {
    readonly registry: Registry;
    /** The options that name a package the program is in. */
    readonly from: ReadonlyArray<string>;
    /** The options that name one more package to have beside it. */
    readonly beside?: ReadonlyArray<string>;
    /** The options that give a shell its script. */
    readonly shell?: ReadonlyArray<string>;
    /** It takes options for itself after the program too, up to a `--`. */
    readonly readsOptionsToTheEnd?: boolean;
  },
): ReadCommand => {
  const { registry, from, beside = [], shell = [] } = rules;
  const options = readOptions(args, rules);
  if ("unknown" in options) {
    return isInline(options.unknown, shell)
      ? refuse({ reason: "shell", program })
      : unreadable(program, options.unknown);
  }
  const { taken, rest } = options;
  const isSplit = args[args.length - rest.length - 1] === "--";
  const [first, ...others] = rest;
  if (first === undefined || first.startsWith("-")) return unreadable(program, first ?? null);
  // Any other value may be the path of an interpreter.
  const python = taken.find(({ name, value }) => name === "--python" && !/^[\d.]+$/u.test(value));
  if (python !== undefined) return unreadable(program, python.value);
  const isInPackage = taken.some(({ name }) => from.includes(name));
  // A path would be run as it is, and `uvx` takes a version of its own here.
  if (isInPackage && !/^[\w.-]+$/u.test(first)) return unreadable(program, first);
  const specs = taken
    .filter(({ name }) => from.includes(name) || beside.includes(name))
    .map(({ value }) => value);
  const packages: Array<LocalServerPackage> = [];
  for (const spec of isInPackage ? specs : [...specs, first]) {
    const found = pinned(registry, spec);
    if (found === undefined) return refuse({ reason: "unpinned_package", program, package: spec });
    packages.push(found);
  }
  let passedOn = others;
  if (rules.readsOptionsToTheEnd === true && !isSplit) {
    const split = others.indexOf("--");
    const own = split < 0 ? others : others.slice(0, split);
    const option = own.find((arg) => arg.startsWith("-"));
    if (option !== undefined) return unreadable(program, option);
    passedOn = split < 0 ? others : [...own, ...others.slice(split + 1)];
  }
  // `npx tsx@4.0.0 -e "…"` is inline code all the same, and `npx tsx@4.0.0 server.ts` a script.
  const name = isInPackage ? first : (packages.at(-1)?.name ?? "").replace(/\[.*$/u, "");
  const inner = name.startsWith("@") ? runs([]) : readCommand(name, passedOn);
  return inner.ok ? runs(inner.scripts, [...packages, ...inner.packages]) : inner;
};

const npmExecRules = {
  registry: "npm",
  flags: ["-y", "--yes", "-q", "--quiet", "-s", "--silent"],
  values: ["-p", "--package"],
  from: ["-p", "--package"],
  shell: ["-c", "--call"],
} as const;

const pnpmDlxRules = {
  registry: "npm",
  flags: ["-s", "--silent"],
  values: ["--package"],
  from: ["--package"],
  shell: ["-c", "--shell-mode"],
} as const;

const bunxRules = {
  registry: "npm",
  flags: ["--bun", "--silent"],
  values: ["-p", "--package"],
  from: ["-p", "--package"],
} as const;

const uvxRules = {
  registry: "python",
  flags: ["-q", "--quiet", "--isolated", "--no-config", "--offline", "-n", "--no-cache"],
  values: ["--from", "--with", "--python"],
  from: ["--from"],
  beside: ["--with"],
} as const;

const dockerFlags = ["-i", "--interactive", "--rm", "--init", "--read-only", "-t", "--tty"];
const dockerValues = (
  "-e --env --name -v --volume --mount -w --workdir --network --net -p --publish -u --user " +
  "--platform -m --memory --cpus --add-host -l --label --pull -h --hostname --cap-drop"
).split(" ");

const readDocker = (program: string, args: ReadonlyArray<string>): ReadCommand => {
  const options = readOptions(args, {
    flags: [...dockerFlags, "-it", "-ti"],
    values: dockerValues,
  });
  if ("unknown" in options) return unreadable(program, options.unknown);
  for (const { name, value } of options.taken) {
    const equals = name === "-e" || name === "--env" ? value.indexOf("=") : -1;
    if (equals >= 0) {
      return refuse({ reason: "environment_value", name: value.slice(0, equals) });
    }
  }
  const [spec, inside, ...others] = options.rest;
  if (spec === undefined) return unreadable(program);
  const [, name, version] = image.exec(spec) ?? [];
  if (name === undefined || version === undefined) {
    return refuse({ reason: "unpinned_package", program, package: spec });
  }
  // Its files are the image's own, so only what the command itself says matters.
  const inner =
    inside === undefined || inside.startsWith("-") ? runs([]) : readCommand(inside, others);
  return inner.ok ? runs([], [{ name, version }]) : inner;
};

/** Package managers, by the words that make them run a package. Their other uses are refused. */
const readPackageManager = (
  program: string,
  args: ReadonlyArray<string>,
): ReadCommand | undefined => {
  const [first, second] = args;
  switch (program) {
    case "npx":
      return readRunner(program, args, npmExecRules);
    case "npm":
      return first === "exec" || first === "x"
        ? readRunner(program, args.slice(1), { ...npmExecRules, readsOptionsToTheEnd: true })
        : unreadable(program, first);
    case "pnpx":
    case "pnx":
      return readRunner(program, args, pnpmDlxRules);
    case "pnpm":
    case "pn":
      return first === "dlx"
        ? readRunner(program, args.slice(1), pnpmDlxRules)
        : unreadable(program, first);
    case "yarn":
    case "yarnpkg":
      return first === "dlx"
        ? readRunner(program, args.slice(1), { ...npmExecRules, flags: ["-q", "--quiet"] })
        : unreadable(program, first);
    case "bunx":
      return readRunner(program, args, bunxRules);
    case "bun": {
      if (first === "x") return readRunner(program, args.slice(1), bunxRules);
      const script = first === "run" ? second : first;
      // Without a slash it may be the name of a script in package.json, which a shell runs.
      return script !== undefined && /^\.{0,2}\//u.test(script)
        ? runs([script])
        : isInline(script ?? "", ["-e", "--eval", "-p", "--print"])
          ? refuse({ reason: "inline_code", program })
          : unreadable(program, script);
    }
    case "uvx":
      return readRunner(program, args, uvxRules);
    case "uv":
      return first === "tool" && second === "run"
        ? readRunner(program, args.slice(2), uvxRules)
        : unreadable(program, first);
    case "pipx":
      return first === "run"
        ? readRunner(program, args.slice(1), {
            registry: "python",
            flags: ["-q", "--quiet", "--no-cache"],
            values: ["--spec", "--python"],
            from: ["--spec"],
          })
        : unreadable(program, first);
    case "docker":
    case "podman":
    case "nerdctl":
      return first === "run"
        ? readDocker(program, args.slice(1))
        : first === "container" && second === "run"
          ? readDocker(program, args.slice(2))
          : unreadable(program, first);
    default:
      return undefined;
  }
};

/** Reads a command without its folder and variables. Main asks again for what a link leads to. */
export const readCommand = (command: string, args: ReadonlyArray<string>): ReadCommand => {
  const program = programNameOf(command);
  if (program === "" || [command, ...args].some((text) => text.includes("\0"))) {
    return unreadable(program);
  }
  if (wrappers.has(program)) return refuse({ reason: "wrapper", program });
  if (shells.has(program)) return readShell(program, args);
  const interpreter = aliases.get(program) ?? program;
  const rules = Object.hasOwn(interpreters, interpreter) ? interpreters[interpreter] : undefined;
  if (rules !== undefined) return readInterpreter(program, rules, args);
  if (program === "java") return readJava(args);
  return (
    readPackageManager(program, args) ?? {
      ok: true,
      scripts: [],
      packages: [],
      isKnownProgram: false,
    }
  );
};

const isKnownProgram = (program: string): boolean => {
  const reading = readCommand(program, []);
  return !reading.ok || reading.isKnownProgram;
};
const familyOf = (program: string) =>
  plainShells.has(program) ? "sh" : (aliases.get(program) ?? program);
/** What links of other names lead to, to run the tool of that name in the wanted version. */
const versionManagers = new Set(["mise", "rye", "snap"]);

/**
 * Whether a command read by one name may lead to a file of another, as `sh` does to `dash`. A
 * `python` that is really `env` was read by the wrong rules. A file whose name says nothing,
 * such as Volta's `volta-shim` or the `cli.mjs` of `tsx`, is no more than any other program.
 */
export const isSameProgram = (written: string, real: string): boolean =>
  !isKnownProgram(real) || familyOf(written) === familyOf(real) || versionManagers.has(real);

/** Set by Zeke for every server, from this computer's own. */
export const basicEnvironmentNames = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
] as const;

const refusedNames = new Set([
  ...basicEnvironmentNames,
  ..."SHELL ENV BASH_ENV ZDOTDIR SHELLOPTS BASHOPTS PS4 PROMPT_COMMAND IFS CDPATH FPATH __PROTO__".split(
    " ",
  ),
  ..."NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE TSX_TSCONFIG_PATH".split(" "),
  ..."PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONUSERBASE PYTHONPLATLIBDIR PYTHONEXECUTABLE".split(
    " ",
  ),
  ..."PYTHONBREAKPOINT PYTHONWARNINGS PYTHONPYCACHEPREFIX PYTHONINSPECT VIRTUAL_ENV".split(" "),
  ..."RUBYOPT RUBYLIB GEM_HOME GEM_PATH BUNDLE_GEMFILE PERL5OPT PERL5LIB PERLLIB PERL5DB".split(
    " ",
  ),
  ..."PHPRC PHP_INI_SCAN_DIR CLASSPATH JAVA_HOME JAVA_OPTS".split(" "),
  ..."JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS GCONV_PATH OPENSSL_CONF".split(" "),
  ..."OPENSSL_MODULES OPENSSL_ENGINES PAGER EDITOR VISUAL BROWSER SSH_ASKPASS".split(" "),
  // Sign-ins of agents and GitHub's own tool, which stay with them.
  ..."CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_OAUTH_TOKEN COPILOT_GITHUB_TOKEN GITHUB_TOKEN".split(" "),
  ..."GH_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN CODEX_API_KEY".split(" "),
]);
const refusedPrefixes = (
  "LD_ DYLD_ TS_NODE_ LUA_ ELECTRON_ BUN_ DENO_ NPM_ PNPM_ YARN_ COREPACK_ UV_ PIP_ PIPX_ GIT_ DOTNET_ " +
  "CORECLR_ COR_ BASH_FUNC_ ZEKE_"
).split(" ");

/** Whether a variable may reach a server at all. Windows takes any case, so none is told apart. */
export const isRefusedEnvironmentName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return refusedNames.has(upper) || refusedPrefixes.some((prefix) => upper.startsWith(prefix));
};

const isAbsoluteFolder = (folder: string) =>
  folder.startsWith("/") || /^[a-z]:[\\/]/iu.test(folder);

/** What can be said before looking at any file; the window uses it while someone types. */
export const readLocalServer = (server: LocalConnectionServer): ReadCommand => {
  const name = server.environmentNames.find(isRefusedEnvironmentName);
  if (name !== undefined) return refuse({ reason: "environment_name", name });
  if (!isAbsoluteFolder(server.folder) || server.folder.includes("\0")) {
    return refuse({ reason: "folder_not_absolute" });
  }
  return readCommand(server.command, server.args);
};

/**
 * Whether Zeke may keep a variable's value with the connection, encrypted. Never a sign-in of
 * GitHub or an agent's provider: those can only come from the variables Zeke was started with.
 */
export const mayKeepEnvironmentValue = (name: string): boolean =>
  !isRefusedEnvironmentName(name) &&
  !/^(GITHUB|GH|ANTHROPIC|CLAUDE|CODEX|OPENAI|ANTIGRAVITY|OPENCODE)_/iu.test(name);

/** A file whose contents the person says yes to. */
export interface LocalServerFile {
  readonly role: "program" | "interpreter" | "script";
  /** As it is found. */
  readonly path: string;
  /** Where that leads when every link is followed. */
  readonly realPath: string;
  readonly sha256: string;
}

/** Exactly what a yes is for. Never a value of a variable, only its name. */
export interface LocalServerFacts {
  /** The program comes first. */
  readonly files: ReadonlyArray<LocalServerFile>;
  readonly args: ReadonlyArray<string>;
  readonly folder: string;
  readonly environmentNames: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<LocalServerPackage>;
}

/** What the fingerprint of a yes is made from. */
export const localServerIdentity = ({
  files,
  args,
  folder,
  environmentNames,
}: LocalServerFacts): string =>
  canonicalJsonStringify([
    "local-server-1",
    files,
    args,
    folder,
    Array.from(new Set(environmentNames)).sort(),
  ]);

/** Characters that could make a command look like another one on the screen. */
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/gu;

const shown = (text: string): string =>
  text.replace(hidden, (found) => `\\u{${found.codePointAt(0)?.toString(16) ?? ""}}`);

const shownArgument = (argument: string): string => {
  const text = shown(argument);
  return /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", String.raw`'\''`)}'`;
};

export interface LocalServerDescription {
  /** The whole command, to read. Never to run: Zeke starts the program without a shell. */
  readonly commandLine: string;
  readonly program: string;
  readonly folder: string;
  /** Code on this computer it runs, the program aside. */
  readonly scripts: ReadonlyArray<string>;
  /** Packages it downloads and runs. What those need in turn is not pinned by this. */
  readonly packages: ReadonlyArray<LocalServerPackage>;
  readonly environmentNames: ReadonlyArray<string>;
}

/** What the person reads before they say yes. */
export const describeLocalServer = (facts: LocalServerFacts): LocalServerDescription => {
  const program = facts.files.find(({ role }) => role === "program")?.path ?? "";
  return {
    commandLine: [program, ...facts.args].map(shownArgument).join(" "),
    program: shown(program),
    folder: shown(facts.folder),
    scripts: facts.files.filter(({ role }) => role === "script").map(({ path }) => shown(path)),
    packages: facts.packages,
    environmentNames: facts.environmentNames,
  };
};
