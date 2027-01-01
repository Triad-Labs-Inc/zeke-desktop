import type { LocalConnectionServer } from "@zeke/shared";
import {
  isPackageRunner,
  isSameProgram,
  type LocalServerFacts,
  type LocalServerFile,
  localServerIdentity,
  localServerLimits,
  type LocalServerRefusal,
  programNameOf,
  readCommand,
  readLocalServer,
} from "@zeke/shared/localServerRules";
import { createHash } from "node:crypto";
import { accessSync, type BigIntStats, constants, realpathSync, statSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Looks at the files a local server would run, and starts nothing. Main does it for what the
 * person reads and before each start; the runner does it again right before it spawns, with
 * the same code, so that a file swapped in between is not run.
 */

export interface LocalServerInspection {
  readonly facts: LocalServerFacts;
  readonly fingerprint: string;
  /** The program, by the path it was found at: some act by the name they are started under. */
  readonly command: string;
  /**
   * Whether no file was touched since, by its links, its place on the disk and its times. It
   * reads no contents and waits for nothing, so it can be asked right before a start.
   */
  readonly isStillTrue: () => boolean;
}

export type LocalServerInspected =
  | { readonly ok: true; readonly inspection: LocalServerInspection }
  | { readonly ok: false; readonly refusal: LocalServerRefusal };

export const fingerprintOfLocalServer = (facts: LocalServerFacts): string =>
  createHash("sha256").update(localServerIdentity(facts)).digest("hex");

const isProgram = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Whether a `..` comes after a name. When that name is a link, the system goes on from where it
 * leads, but Node from where it stands, so which file would be opened depends on who opens it.
 */
const isAmbiguousPath = (written: string): boolean => {
  const steps = written.split(/[/\\]/u).filter((step) => step !== "" && step !== ".");
  return steps.lastIndexOf("..") > steps.findIndex((step) => step !== "..");
};

/** The folders programs are looked for in. A server gets no others: `env` would look there too. */
export const searchFoldersOf = (searchPath: string): ReadonlyArray<string> =>
  searchPath
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry) && !isAmbiguousPath(entry));

const findProgram = (command: string, folder: string, searchPath: string): string | undefined => {
  const isPath = command.includes("/") || (process.platform === "win32" && command.includes("\\"));
  const places = isPath
    ? [path.resolve(folder, command)]
    : searchFoldersOf(searchPath).map((entry) => path.join(entry, command));
  // Without a shell Windows starts nothing else.
  const endings = process.platform === "win32" ? ["", ".exe", ".com"] : [""];
  return places.flatMap((place) => endings.map((ending) => place + ending)).find(isProgram);
};

interface ReadFile {
  readonly file: LocalServerFile;
  readonly stamp: string;
  /** The first bytes, where a script names its interpreter. */
  readonly head: string;
}

const stampOf = (stats: BigIntStats) =>
  [stats.dev, stats.ino, stats.size, stats.mode, stats.mtimeNs, stats.ctimeNs].join(":");

const readCode = async (
  role: LocalServerFile["role"],
  filePath: string,
): Promise<ReadFile | undefined> => {
  try {
    const realPath = await realpath(filePath);
    // First, as opening a pipe would wait for good.
    if (!(await stat(realPath)).isFile()) return undefined;
    const handle = await open(realPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size > BigInt(localServerLimits.maxFileBytes)) {
        return undefined;
      }
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let head: string | undefined;
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        head ??= chunk.toString("utf8", 0, 512);
        total += bytesRead;
        // One that grows while it is read would never end.
        if (total > localServerLimits.maxFileBytes) return undefined;
        hash.update(chunk);
      }
      const stamp = stampOf(await handle.stat({ bigint: true }));
      return stamp === stampOf(before)
        ? {
            file: { role, path: filePath, realPath, sha256: hash.digest("hex") },
            stamp,
            head: head ?? "",
          }
        : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
};

/** `env` would go on to a program nobody looked at. So would, for all that is known, no file. */
const isEnvOrMissing = (file: string): boolean => {
  try {
    return [file, realpathSync.native(file)].some((name) => programNameOf(name) === "env");
  } catch {
    return true;
  }
};

/**
 * The programs that the first line of a script starts: its interpreter, or `env` and the one it
 * finds. Empty for no script, `undefined` for a line that can't be read for certain.
 */
const interpretersOf = (head: string, searchPath: string): ReadonlyArray<string> | undefined => {
  if (!head.startsWith("#!")) return [];
  const [program = "", ...words] = (head.slice(2).split(/[\r\n]/u)[0] ?? "").trim().split(/\s+/u);
  // The system would look for a relative one in the folder it happens to be in.
  if (!path.isAbsolute(program) || isAmbiguousPath(program)) return undefined;
  if (programNameOf(program) !== "env") {
    return isEnvOrMissing(program) ? undefined : [program];
  }
  const named = words[0] === "-S" ? words[1] : words[0];
  if (
    named === undefined ||
    !/^(?:\/|[\w.+-]+$)/u.test(named) ||
    named.startsWith("-") ||
    isAmbiguousPath(named)
  ) {
    return undefined;
  }
  const found = findProgram(named, "/", searchPath);
  return found === undefined || isEnvOrMissing(found) ? undefined : [program, found];
};

/** An interpreter may be a script too, as those of `pyenv` are. No system follows more. */
const maxInterpreters = 8;

const folderStampOf = (stats: BigIntStats) => [stats.dev, stats.ino].join(":");

const isTrueStill = (
  files: ReadonlyArray<ReadFile & { readonly interpreters?: ReadonlyArray<string> }>,
  folder: { readonly path: string; readonly realPath: string; readonly stamp: string },
  searchPath: string,
) => {
  try {
    return (
      realpathSync.native(folder.path) === folder.realPath &&
      folderStampOf(statSync(folder.realPath, { bigint: true })) === folder.stamp &&
      files.every(
        ({ file, stamp, head, interpreters }) =>
          // `env` looks for its program only once it runs.
          (interpreters === undefined ||
            interpretersOf(head, searchPath)?.join("\0") === interpreters.join("\0")) &&
          realpathSync.native(file.path) === file.realPath &&
          stampOf(statSync(file.realPath, { bigint: true })) === stamp,
      )
    );
  } catch {
    return false;
  }
};

const refused = (refusal: LocalServerRefusal): LocalServerInspected => ({ ok: false, refusal });

export const inspectLocalServer = async (
  server: LocalConnectionServer,
  searchPath: string,
): Promise<LocalServerInspected> => {
  const written = readLocalServer(server);
  if (!written.ok) return refused(written.refusal);

  const folder = await realpath(server.folder).catch(() => undefined);
  const folderStats =
    folder === undefined ? undefined : await stat(folder, { bigint: true }).catch(() => undefined);
  if (folder === undefined || folderStats?.isDirectory() !== true) {
    return refused({ reason: "folder_missing" });
  }
  const writtenName = programNameOf(server.command);
  if (isAmbiguousPath(server.command)) {
    return refused({ reason: "unreadable", program: writtenName, argument: server.command });
  }
  const command = findProgram(server.command, folder, searchPath);
  const program = command === undefined ? undefined : await readCode("program", command);
  if (command === undefined || program === undefined) {
    return refused({ reason: "command_missing", program: writtenName });
  }

  const { realPath } = program.file;
  // Read by its own name, or by that of the file it leads to when its own says nothing.
  const reading = written.isKnownProgram ? written : readCommand(realPath, server.args);
  if (!reading.ok) return refused(reading.refusal);
  const realName = programNameOf(realPath);
  if (written.isKnownProgram && !isSameProgram(writtenName, realName)) {
    return refused({ reason: "unreadable", program: writtenName, argument: realPath });
  }

  const files: Array<ReadFile & { interpreters?: ReadonlyArray<string> }> = [program];
  // It grows as it is read: an interpreter that is a script has one of its own.
  for (const one of files) {
    const { file, head } = one;
    const interpreters = interpretersOf(head, searchPath);
    if (interpreters === undefined || files.length > maxInterpreters) {
      return refused({ reason: "file_unreadable", path: file.path });
    }
    one.interpreters = interpreters;
    for (const interpreter of interpreters) {
      if (files.some((known) => known.file.path === interpreter)) continue;
      const read = await readCode("interpreter", interpreter);
      if (read === undefined) return refused({ reason: "file_unreadable", path: interpreter });
      files.push(read);
    }
  }
  for (const script of reading.scripts) {
    if (isAmbiguousPath(script)) {
      return refused({ reason: "unreadable", program: writtenName, argument: script });
    }
    const filePath = path.resolve(folder, script);
    const read = await readCode("script", filePath);
    if (read === undefined) return refused({ reason: "file_unreadable", path: filePath });
    // `node /usr/bin/npx some-package` is `npx` all the same.
    const name = programNameOf(read.file.realPath);
    if (isPackageRunner(name)) return refused({ reason: "wrapper", program: name });
    files.push(read);
  }

  const facts: LocalServerFacts = {
    files: files.map(({ file }) => file),
    args: server.args,
    folder,
    environmentNames: Array.from(new Set(server.environmentNames)),
    packages: reading.packages,
  };
  return {
    ok: true,
    inspection: {
      facts,
      fingerprint: fingerprintOfLocalServer(facts),
      command,
      isStillTrue: () =>
        isTrueStill(
          files,
          { path: server.folder, realPath: folder, stamp: folderStampOf(folderStats) },
          searchPath,
        ),
    },
  };
};
