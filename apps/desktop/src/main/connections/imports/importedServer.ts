import { ConnectionServer, EnvironmentName } from "@zeke/shared";
import {
  programNameOf,
  readCommand,
  isRefusedEnvironmentName,
} from "@zeke/shared/localServerRules";
import { Option, Predicate, Schema } from "effect";
import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ConnectionImportBlocker,
  ConnectionImportLeftOut,
  ConnectionImportServer,
} from "../../../connectionImportsIpc.ts";
import {
  isCodeFile,
  isPlainEnvironmentName,
  isPlainHost,
  isPlainOption,
  isPlainPackage,
  isPlainSwitch,
  isPlainPath,
  isPlainProgram,
  isPort,
  isSecretName,
  isStartWord,
  knownHeader,
  plainAddressPath,
  referencedName,
  takesAddress,
  takesPath,
  takesSecret,
} from "./importSecrets.ts";

/**
 * Turns one MCP server, as an agent's file has it, into the parts that may be shown and kept.
 * What a `WrittenServer` holds may be secret; what a `DescribedServer` holds is not.
 */

/** A server in the words of no agent in particular, secrets included. Never leaves the reading. */
export type WrittenServer =
  | {
      readonly kind: "remote";
      readonly url: string;
      readonly headerNames: ReadonlyArray<string>;
      /** Our own words for sign-in settings that were there. */
      readonly signInSettings: ReadonlyArray<string>;
      readonly blockedBy: ReadonlyArray<ConnectionImportBlocker>;
    }
  | {
      readonly kind: "local";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly folder: string | undefined;
      /** `isWritten`: the value is in the file, not taken from the environment under that name. */
      readonly environment: ReadonlyArray<{ readonly name: string; readonly isWritten: boolean }>;
      readonly blockedBy: ReadonlyArray<ConnectionImportBlocker>;
    }
  | { readonly kind: "invalid" };

export interface DescribedServer {
  readonly server: ConnectionImportServer;
  readonly leftOut: ReadonlyArray<ConnectionImportLeftOut>;
  readonly blockedBy: ReadonlyArray<ConnectionImportBlocker>;
  /** What a connection would be made of; `null` while something is missing. */
  readonly complete: ConnectionServer | null;
  /**
   * The same for what would be saved as the same connection: as it is written, in the same folder
   * and with the same names of environment variables; `null` is like none. All that an import
   * decides goes by this. A digest, as it is made from what was left out too. Only a part of an
   * address with the name of a secret doesn't count, as that is the person's.
   */
  readonly setup: string | null;
  /** The same for the same tool, wherever it runs: only for telling people that there are two. */
  readonly identity: string | null;
  /** A digest of the folder that its agent was told to run it in, if that isn't the home folder. */
  readonly ownFolder: string | null;
  /** A digest of the address as it was written, all of its query too, without a sign-in in it. */
  readonly exactAddress: string | null;
}

const decodeServer = Schema.decodeUnknownOption(ConnectionServer);
const isEnvironmentName = Schema.is(EnvironmentName);

const digestOf = (...parts: ReadonlyArray<unknown>): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const describeAddress = (written: string) => {
  const leftOut: Array<ConnectionImportLeftOut> = [];
  const none = { url: null, setup: null, identity: null, exact: null, isWhole: false, leftOut };
  if (written.length > 2_048) return { ...none, blockedBy: ["invalid_entry" as const] };
  const variable = referencedName(written);
  if (variable !== undefined) {
    leftOut.push({ kind: "reference", name: variable });
    return { ...none, blockedBy: [] };
  }
  if (!URL.canParse(written)) return { ...none, blockedBy: ["invalid_entry" as const] };

  const url = new URL(written);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ...none, blockedBy: ["unsupported_transport" as const] };
  }
  if (url.username !== "" || url.password !== "") {
    leftOut.push({ kind: "address_sign_in", name: null });
  }
  if (!isPlainHost(url.hostname)) {
    leftOut.push({ kind: "address_part", name: null });
    return { ...none, blockedBy: [] };
  }
  // `URL` puts an address right, and one that needs that is not kept: see `isPlainPath`.
  const withoutSignIn = written.replace(/^(https?:\/\/)[^/?#\\]*@/iu, "$1");
  const address = withoutSignIn.replace(/[?#].*$/su, "");
  const usual = url.origin + url.pathname;
  const shownPath =
    usual === address || usual === `${address}/` ? plainAddressPath(url.pathname) : "/…";
  const query = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "");
  const isWhole = shownPath === url.pathname && address === withoutSignIn;
  if (!isWhole) leftOut.push({ kind: "address_part", name: null });
  const isThisComputer = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  return {
    url: isWhole ? address : url.origin + shownPath,
    // `URL` has already lowered the host's case and dropped the usual port. A sign-in is the
    // person's and not part of the app, and what comes after `#` is never sent.
    setup: digestOf(
      "remote",
      url.origin,
      url.pathname,
      query.filter((part) => !part.includes("=") || !isSecretName(part.split("=")[0] ?? "")),
    ),
    identity: digestOf(
      "remote",
      url.origin,
      url.pathname.replace(/\/+$/u, ""),
      query.filter((part) =>
        part.includes("=") ? !isSecretName(part.split("=")[0] ?? "") : isPlainOption(part),
      ),
    ),
    exact: digestOf(withoutSignIn),
    isWhole,
    leftOut,
    blockedBy:
      url.protocol === "http:" && !isThisComputer ? (["insecure_address"] as const) : ([] as const),
  };
};

const isPlainAddress = (text: string): boolean => {
  if (!/^https?:\/\/[\w.:/-]+$/iu.test(text)) return false;
  const { isWhole, leftOut } = describeAddress(text);
  return isWhole && leftOut.length === 0;
};

/** The words that make a package manager run a package. */
const runnerWords: Readonly<Record<string, ReadonlyArray<string>>> = {
  npm: ["exec", "x"],
  pnpm: ["dlx"],
  pn: ["dlx"],
  yarn: ["dlx"],
  yarnpkg: ["dlx"],
  bun: ["x", "run"],
  uv: ["tool", "run"],
  pipx: ["run"],
  docker: ["container", "run"],
  podman: ["container", "run"],
  nerdctl: ["container", "run"],
};
const containerRunners = new Set(["docker", "podman", "nerdctl"]);

/** Packages whose arguments without a switch are of one kind, as their makers document it. */
const takenByPackage: Readonly<Record<string, "path" | "address">> = {
  "@modelcontextprotocol/server-filesystem": "path",
  "mcp-remote": "address",
};

interface ShownArgument {
  readonly text: string;
  readonly isLeftOut: boolean;
}

/** `NAME=value` after `-e`, as Zeke's own rules want it: the name alone. */
const withoutValues = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.map((arg, index) =>
    /^(?:-e|--env)$/u.test(args[index - 1] ?? "")
      ? arg.replace(/=.*$/su, "")
      : arg.replace(/^(--env=[^=]*)=.*$/su, "$1"),
  );

/** The name in `NAME=value`. */
const assigned = (text: string): string | null => {
  const name = /^([^=]*)=/u.exec(text)?.[1];
  return name !== undefined && isPlainEnvironmentName(name) ? name : null;
};

const describeArguments = (
  program: string,
  args: ReadonlyArray<string>,
  reading: ReturnType<typeof readCommand>,
  folders: ReadonlyArray<string>,
) => {
  const leftOut: Array<ConnectionImportLeftOut> = [];
  const isContainer = containerRunners.has(program);
  const words = Object.hasOwn(runnerWords, program) ? (runnerWords[program] ?? []) : [];
  const packages = new Set<string>();
  const packageNames: Array<string> = [];
  if (reading.ok) {
    for (const { name, version } of reading.packages) {
      if (!isPlainPackage(`${name}@${version}`)) continue;
      packages.add(`${name}@${version}`).add(`${name}==${version}`);
      packageNames.push(name);
    }
  } else if (reading.refusal.reason === "unpinned_package") {
    const spec = reading.refusal.package;
    if (isPlainPackage(spec)) {
      packages.add(spec);
      packageNames.push(spec.replace(/(?!^)(?:@|==|:).*$/u, ""));
    }
  }
  // `uvx --from some-tools==1.0.0 some-tools`.
  for (const name of packageNames) packages.add(name.replace(/^.*\/|\[.*$/gu, ""));
  const scripts = new Set(reading.ok ? reading.scripts : []);
  const taken = packageNames.flatMap((name) =>
    Object.hasOwn(takenByPackage, name) ? [takenByPackage[name]] : [],
  );

  /**
   * A path or an address can be a secret in the form of one, so it is kept only where one belongs:
   * the script, after a switch that names a path, or what the package is known to take.
   */
  const isHarmless = (value: string, flag: string | undefined): boolean => {
    if (flag !== undefined) {
      if (takesSecret(flag)) return false;
      if (/^--(?:[a-z-]+-)?port$/u.test(flag)) return isPort(value);
      if (isContainer && /^(?:-p|--publish)$/u.test(flag)) {
        const ports = value.split(":");
        return ports.length <= 2 && ports.every(isPort);
      }
      if (isContainer && /^(?:-e|--env)$/u.test(flag)) return isPlainEnvironmentName(value);
    }
    if (packages.has(value)) return true;
    const isPath = flag === undefined ? taken.includes("path") : takesPath(flag);
    const isAddress = flag === undefined ? taken.includes("address") : takesAddress(flag);
    return (
      ((isPath || scripts.has(value)) && isPlainPath(value, folders)) ||
      (isAddress && isPlainAddress(value))
    );
  };
  const drop = (text: string, arg: string, name: string | null): ShownArgument => {
    const variable = referencedName(arg);
    leftOut.push(
      variable === undefined ? { kind: "argument", name } : { kind: "reference", name: variable },
    );
    return { text, isLeftOut: true };
  };

  /** Python's own `-u`, before its script, takes nothing. */
  const isUnbuffered = (index: number): boolean =>
    program === "python" &&
    reading.ok &&
    args[index] === "-u" &&
    args.slice(0, index).every((arg) => arg.startsWith("-"));

  const shown = args.map((arg, index): ShownArgument => {
    const kept = { text: arg, isLeftOut: false };
    const before = isUnbuffered(index - 1) ? undefined : args[index - 1];
    // Any switch, as one that isn't plain may take a secret too. Nothing belongs to a bare `--`.
    const flagBefore = before !== undefined && /^-(?!-$)/u.test(before) ? before : undefined;
    const nameBefore =
      flagBefore !== undefined && /^--./u.test(flagBefore) && isPlainSwitch(flagBefore)
        ? flagBefore
        : null;
    // Even if it looks like the next switch.
    if (before !== undefined && takesSecret(before)) return drop("", arg, nameBefore);
    if (
      isPlainSwitch(arg) ||
      (isContainer && /^-(?:it|ti)$/u.test(arg)) ||
      (program === "java" && arg === "-jar")
    ) {
      return kept;
    }
    const isLeading = index === 0 || (index === 1 && words.includes(args[0] ?? ""));
    if (isLeading && words.includes(arg)) return kept;

    const [, flag, value = ""] = /^(--[^=]*)=(.*)$/su.exec(arg) ?? [];
    if (flag !== undefined) {
      if (!isPlainSwitch(flag)) return drop("", arg, null);
      if (isHarmless(value, flag)) return kept;
      const name = flag === "--env" ? assigned(value) : null;
      return drop(name === null ? `${flag}=` : `${flag}=${name}=`, arg, name ?? flag);
    }
    if (isHarmless(arg, flagBefore) || isStartWord(arg, before)) return kept;
    const name = assigned(arg);
    return name === null ? drop("", arg, nameBefore) : drop(`${name}=`, arg, name);
  });
  return { args: shown, leftOut };
};

/** Means something else in another folder. */
const isRelativePath = (text: string): boolean => {
  const value = text.replace(/^--?[\w.-]+=/u, "");
  return (
    /^\.{1,2}(?:[\\/]|$)/u.test(value) ||
    (isCodeFile(value) && !path.isAbsolute(value) && !value.includes("://"))
  );
};

/** Only to compare, never to show or to run. `run` and `./run` are two programs. */
const normalPath = (text: string): string =>
  path.isAbsolute(text)
    ? path.resolve(text)
    : text.includes("/")
      ? `./${path.normalize(text)}`
      : text;

/** Paths count by where they lead, however they are written. */
const identityOf = (command: string, args: ReadonlyArray<string>, folder: string | null): string =>
  digestOf(
    "local",
    normalPath(command),
    args.map((arg) => {
      const [, flag = "", value = arg] = /^(--[^=]*=)(.*)$/su.exec(arg) ?? [];
      return flag + normalPath(value);
    }),
    folder,
  );

/** What a connection to a tool on this computer is made of; `folder` as written if it's nowhere. */
const localSetupOf = (
  command: string,
  args: ReadonlyArray<string>,
  folder: string | null,
  environmentNames: ReadonlyArray<string>,
): string =>
  digestOf(
    "local",
    command,
    args,
    // With a link in it, `a/../b` can be another folder than `b`.
    folder !== null && path.isAbsolute(folder) && !/[\\/]\.\.(?:[\\/]|$)/u.test(folder)
      ? path.resolve(folder)
      : folder,
    [...new Set(environmentNames)].toSorted(),
  );

/** What Zeke's own rules for tools on this computer say, without a look at any file. */
const commandBlockersOf = (
  reading: ReturnType<typeof readCommand>,
  environmentNames: ReadonlyArray<string>,
): ReadonlyArray<ConnectionImportBlocker> => {
  if (environmentNames.some(isRefusedEnvironmentName)) return ["command_not_allowed"];
  if (reading.ok) return [];
  switch (reading.refusal.reason) {
    case "unpinned_package":
      return ["unpinned_package"];
    case "shell":
    case "inline_code":
      return ["shell_command"];
    default:
      return ["command_not_allowed"];
  }
};

const invalidEntry: DescribedServer = {
  server: { _tag: "local", command: null, args: [], folder: null, environmentNames: [] },
  leftOut: [],
  blockedBy: ["invalid_entry"],
  complete: null,
  setup: null,
  identity: null,
  ownFolder: null,
  exactAddress: null,
};

const describeRemote = (
  written: Extract<WrittenServer, { readonly kind: "remote" }>,
): DescribedServer => {
  const address = describeAddress(written.url);
  const blockedBy = [...new Set([...written.blockedBy, ...address.blockedBy])];
  const complete = address.isWhole
    ? Option.getOrNull(decodeServer({ _tag: "remote", url: address.url }))
    : null;
  return {
    server: { _tag: "remote", url: address.url },
    leftOut: [
      ...address.leftOut,
      ...written.headerNames.map((name) => ({ kind: "header" as const, name: knownHeader(name) })),
      ...written.signInSettings.map((name) => ({ kind: "sign_in_setting" as const, name })),
    ],
    blockedBy:
      address.isWhole && complete === null && blockedBy.length === 0
        ? ["invalid_entry"]
        : blockedBy,
    complete,
    setup: address.setup,
    identity: address.identity,
    ownFolder: null,
    exactAddress: address.exact,
  };
};

const describeLocal = (
  written: Extract<WrittenServer, { readonly kind: "local" }>,
  /** The project's folder, or `null` for a server that counts in all of them. */
  root: string | null,
  home: string,
): DescribedServer => {
  if ([written.command, ...written.args].some((text) => text.length > 4_096)) return invalidEntry;
  const names = [...new Set(written.environment.map(({ name }) => name).filter(isEnvironmentName))];
  const environmentNames = names.filter(isPlainEnvironmentName);
  const leftOut: Array<ConnectionImportLeftOut> = written.environment
    .filter(({ name, isWritten }) => isWritten || !environmentNames.includes(name))
    .map(({ name }) => ({
      kind: "environment_value",
      name: isPlainEnvironmentName(name) ? name : null,
    }));

  const program = programNameOf(written.command);
  const reading = readCommand(written.command, withoutValues(written.args));
  const isShellCommand =
    /[|&;<>`$\n]/u.test(written.command) ||
    // A program's path may have a space in it.
    (/\s/u.test(written.command) && !path.isAbsolute(written.command)) ||
    /\s-/u.test(written.command) ||
    (!reading.ok && ["shell", "inline_code"].includes(reading.refusal.reason));
  if (isShellCommand) {
    return {
      ...invalidEntry,
      server: { _tag: "local", command: null, args: [], folder: null, environmentNames },
      leftOut: [{ kind: "command", name: null }, ...leftOut],
      blockedBy: [...new Set([...written.blockedBy, "shell_command" as const])],
    };
  }
  const blockedBy = [...new Set([...written.blockedBy, ...commandBlockersOf(reading, names)])];

  const isRelative =
    (written.command.includes("/") && !path.isAbsolute(written.command)) ||
    written.args.some(isRelativePath);
  const usualFolder = root ?? (isRelative ? null : home);
  const wantedFolder =
    written.folder === undefined
      ? usualFolder
      : path.isAbsolute(written.folder)
        ? written.folder
        : written.folder === "."
          ? root
          : root && root + path.sep + written.folder;
  const ownFolder = written.folder === undefined ? null : wantedFolder && normalPath(wantedFolder);
  const places = [...(root === null ? [] : [root]), home];
  const folder = wantedFolder !== null && isPlainPath(wantedFolder, places) ? wantedFolder : null;
  if (written.folder !== undefined && wantedFolder !== null && folder === null) {
    leftOut.push({ kind: "folder", name: null });
  }

  const folders = [...(folder === null ? [] : [folder]), ...places];
  const command = isPlainProgram(written.command, folders) ? written.command : null;
  if (command === null) leftOut.unshift({ kind: "command", name: null });
  const described = describeArguments(program, written.args, reading, folders);
  leftOut.push(...described.leftOut);

  const server = {
    _tag: "local" as const,
    command,
    args: described.args,
    folder,
    environmentNames,
  };
  const isComplete =
    command !== null &&
    folder !== null &&
    described.leftOut.length === 0 &&
    written.environment.every(({ name }) => environmentNames.includes(name));
  const complete = isComplete
    ? Option.getOrNull(decodeServer({ ...server, args: described.args.map(({ text }) => text) }))
    : null;
  return {
    server,
    leftOut,
    blockedBy: isComplete && complete === null ? [...blockedBy, "invalid_entry"] : blockedBy,
    complete,
    setup: localSetupOf(
      written.command,
      written.args,
      wantedFolder ?? written.folder ?? null,
      written.environment.map(({ name }) => name),
    ),
    identity: identityOf(
      written.command,
      written.args,
      isRelative ? wantedFolder && normalPath(wantedFolder) : null,
    ),
    ownFolder: ownFolder === null || ownFolder === home ? null : digestOf(ownFolder),
    exactAddress: null,
  };
};

export const describeServer = (
  written: WrittenServer,
  root: string | null,
  home: string,
): DescribedServer =>
  written.kind === "invalid"
    ? invalidEntry
    : written.kind === "remote"
      ? describeRemote(written)
      : describeLocal(written, root, home);

/** Written exactly as `address`, without more in its query. */
export const isExactlyAt = ({ exactAddress }: DescribedServer, address: string): boolean =>
  exactAddress === digestOf(address);

/** Whether an agent's server and a connection in Zeke are the same tool, for a notice. */
export const isSameServer = (
  { identity, ownFolder }: DescribedServer,
  connection: ConnectionServer,
): boolean => {
  if (identity === null) return false;
  if (Predicate.isTagged(connection, "remote")) {
    return describeAddress(connection.url).identity === identity;
  }
  const { command, args, folder } = connection;
  const isRelative =
    (command.includes("/") && !path.isAbsolute(command)) || args.some(isRelativePath);
  return (
    identityOf(command, args, isRelative ? normalPath(folder) : null) === identity &&
    (ownFolder === null || ownFolder === digestOf(normalPath(folder)))
  );
};

/** Whether a connection is what this server would be saved as. */
export const isSameSetup = ({ setup }: DescribedServer, connection: ConnectionServer): boolean =>
  setup !== null &&
  setup ===
    (Predicate.isTagged(connection, "remote")
      ? describeAddress(connection.url).setup
      : localSetupOf(
          connection.command,
          connection.args,
          connection.folder,
          connection.environmentNames,
        ));
