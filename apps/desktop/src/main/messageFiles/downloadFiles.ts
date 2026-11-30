import { randomUUID } from "node:crypto";
import { link, lstat, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { bodyStallMillis, maxNumberedNames, numberedName } from "./messageFileLists.ts";

/**
 * Writing a download into the Downloads folder, with Node's file system
 * only, so tests run it on real folders. A download streams to a hidden
 * temporary name beside its final one (`.zeke-download-<random>`), never
 * held whole in memory, and takes its final name only once every byte is
 * written: a download that stops leaves nothing under a name a person
 * would open. The final name is never one that exists: it is linked into
 * place, which fails rather than replace a file, trying "name (1).ext"
 * and on. The file is never opened or run here.
 */

/** The start of a download's temporary name. */
export const temporaryDownloadPrefix = ".zeke-download-";

/** A temporary name exactly as {@link writeDownload} makes it, and nothing else. */
const temporaryDownloadName =
  /^\.zeke-download-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How old a temporary download must be before a later run takes it for one a crash left. */
export const staleDownloadAge = 24 * 60 * 60 * 1000;

/**
 * Deletes the temporary downloads a run that stopped (a crash, a power
 * cut) left in `folder`: only regular files of exactly the temporary name
 * (never a link or a folder), last written more than
 * {@link staleDownloadAge} before `now`, so a download of another copy of
 * Zeke running now is left alone. Never throws.
 */
export const removeStaleDownloads = async (folder: string, now: number): Promise<void> => {
  const names = await readdir(folder).catch((): ReadonlyArray<string> => []);
  for (const name of names) {
    if (!temporaryDownloadName.test(name)) {
      continue;
    }
    const full = path.join(folder, name);
    const found = await lstat(full).catch(() => undefined);
    if (found !== undefined && found.isFile() && now - found.mtimeMs > staleDownloadAge) {
      await rm(full, { force: true }).catch(() => {});
    }
  }
};

/** Why a download did not complete; never a name, a path or bytes. */
export type DownloadProblem = "read" | "write" | "length" | "name" | "mark" | "stopped";

export type DownloadOutcome =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly problem: DownloadProblem };

const isCode = (error: unknown, code: string) =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

/** The next chunk of `reader`, or a failure once `stallMillis` pass without one. */
export const nextChunk = (reader: ReadableStreamDefaultReader<Uint8Array>, stallMillis: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("stalled")), stallMillis);
  });
  return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
};

/**
 * Puts the complete file at `temporary` under `name` in `folder`, or the
 * first free numbered name, and returns its path. A hard link never
 * replaces a file; on a file system without them, a rename after a check
 * (a file that appears between the two would be replaced: accepted there).
 */
const placeUnderFreeName = async (folder: string, temporary: string, name: string) => {
  for (let n = 0; n < maxNumberedNames; n += 1) {
    const candidate = path.join(folder, numberedName(name, n));
    try {
      await link(temporary, candidate);
    } catch (error) {
      if (isCode(error, "EEXIST")) {
        continue;
      }
      if (!isCode(error, "EPERM") && !isCode(error, "ENOTSUP") && !isCode(error, "ENOSYS")) {
        throw error;
      }
      const taken = await stat(candidate).then(
        () => true,
        () => false,
      );
      if (!taken) {
        await rename(temporary, candidate);
        return candidate;
      }
      continue;
    }
    // The file has its name: the temporary one going is only tidying, and
    // a failure there (left for the next run's sweep) is no failed download.
    await rm(temporary, { force: true }).catch(() => {});
    return candidate;
  }
  return undefined;
};

/**
 * Streams `body` into `folder` as a new file named `name` (already made
 * safe by `safeDownloadName`), reporting the bytes written so far to
 * `progress`. Fails when the body breaks, stalls for `bodyStallMillis`,
 * or holds other than `size` bytes, and when the disk refuses; the
 * temporary file is deleted then. `beforePlacing` runs on the complete
 * temporary file before it takes its name (macOS's quarantine mark); when
 * it rejects, the download fails and the temporary file is deleted.
 */
export const writeDownload = async (options: {
  readonly folder: string;
  readonly name: string;
  readonly size: number;
  readonly body: ReadableStream<Uint8Array>;
  readonly progress: (received: number) => void;
  readonly beforePlacing: (temporary: string) => Promise<void>;
  /** Asked last, before the file takes its name: whether it is still wanted (not signed out). */
  readonly stillWanted?: () => Promise<boolean>;
  readonly stallMillis?: number;
}): Promise<DownloadOutcome> => {
  const temporary = path.join(options.folder, `${temporaryDownloadPrefix}${randomUUID()}`);
  const reader = options.body.getReader();
  const stopReading = () => reader.cancel().catch(() => {});
  let file;
  try {
    // `wx`: never through a file or link someone else put there.
    file = await open(temporary, "wx", 0o644);
  } catch {
    await stopReading();
    return { ok: false, problem: "write" };
  }
  let received = 0;
  let problem: DownloadProblem | undefined;
  try {
    while (problem === undefined) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await nextChunk(reader, options.stallMillis ?? bodyStallMillis);
      } catch {
        problem = "read";
        break;
      }
      if (chunk.done) {
        break;
      }
      received += chunk.value.length;
      if (received > options.size) {
        problem = "length";
        break;
      }
      try {
        await file.write(chunk.value);
      } catch {
        problem = "write";
        break;
      }
      options.progress(received);
    }
    if (problem === undefined && received !== options.size) {
      problem = "length";
    }
  } finally {
    await file.close().catch(() => {
      problem ??= "write";
    });
  }
  if (problem !== undefined) {
    await stopReading();
    await rm(temporary, { force: true }).catch(() => {});
    return { ok: false, problem };
  }
  try {
    await options.beforePlacing(temporary);
  } catch {
    // Not marked: never placed, so nothing unmarked takes a name.
    await rm(temporary, { force: true }).catch(() => {});
    return { ok: false, problem: "mark" };
  }
  if (options.stillWanted !== undefined && !(await options.stillWanted().catch(() => false))) {
    await rm(temporary, { force: true }).catch(() => {});
    return { ok: false, problem: "stopped" };
  }
  try {
    const placed = await placeUnderFreeName(options.folder, temporary, options.name);
    if (placed === undefined) {
      await rm(temporary, { force: true }).catch(() => {});
      return { ok: false, problem: "name" };
    }
    return { ok: true, path: placed };
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    return { ok: false, problem: "write" };
  }
};
