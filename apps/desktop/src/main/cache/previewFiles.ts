import { type PreviewKind, previewKinds } from "@zeke/shared/messageFileRules";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { cacheFileName, previewsFolderName } from "./cacheFiles.ts";

/**
 * The image previews kept on this computer, one folder per account beside
 * its cache file (`<hash>.previews`, see the table at the top of
 * `cacheFiles.ts`), readable by this user only like the cache files. Only
 * the small previews the uploader's app made (`GET …/files/<id>/preview`,
 * at most 256 KiB each) are kept, never a whole file: a whole image or a
 * download is never written here.
 *
 * A preview belongs to a message of a channel's cached run, as the
 * message's row does: `<hash>.previews/<runId>/<messageId>/<fileId>.<kind>`,
 * ids only, never a file's name. So it goes when its row goes: `Cache.ts`
 * removes a deleted message's folder when the delete is read
 * ({@link PreviewStore.removeMessages}), and, once a dropped run's rows are
 * deleted, every run folder no channel names any more
 * ({@link PreviewStore.keepOnlyRuns}): a channel left or gone, a workspace
 * gone, a run replaced or emptied. The whole folder goes with the
 * account's server copies (signing out, Remove, a token dropped, start-up
 * for an account not saved), moved to deletion with the account's files.
 *
 * At most {@link previewCacheMaxBytes} per account. Which preview was used
 * last is kept in memory, read at the account's first use in a run from
 * the files' modification times (one walk of the folder, in the
 * background), and written back to a file's time at most once every
 * {@link touchInterval}, so a read costs no write. Past the limit, the
 * least recently used go, down to {@link evictDownTo} of it.
 *
 * A preview is written to a temporary name at the folder's root and
 * renamed into place, so a half-written file never passes for one; the
 * rename is the caller's guarded, synchronous step (`Cache.savePreview`),
 * taken only while the account may have files and the run still holds the
 * message. Nothing here throws: a failure is a preview not kept, or not
 * found, and the file is asked of the server again. Nothing here logs.
 */

/** The most bytes of previews one account keeps: 200 MiB, about 4,000 photos' previews. */
export const previewCacheMaxBytes = 200 * 1024 * 1024;

/** What eviction keeps, as a share of the limit, so it does not run at every write. */
const evictDownTo = 0.9;

/** How often, at most, a preview's file time is moved forward when it is read. */
const touchInterval = 60 * 60 * 1000;

/** The start of a preview's name while it is written. */
const writingPrefix = ".writing-";

/** A run's or a message's id as a folder name: the cache's run ids and the server's UUIDs. */
const idPattern = /^[0-9A-Fa-f-]{1,64}$/;

/** A preview's file name: its file's id and its kind. */
const previewNamePattern = /^([0-9A-Fa-f-]{1,64})\.(png|jpeg|webp)$/;

/** Max concurrent directory/stat operations during the background preview folder walk. */
const walkConcurrency = 16;

interface Entry {
  readonly kind: PreviewKind;
  readonly size: number;
  /** When it was last read or written, in milliseconds. */
  usedAt: number;
  /** When its file's time was last set to `usedAt`. */
  touchedAt: number;
}

interface AccountPreviews {
  /** Settles once the folder has been walked; never rejects. */
  readonly ready: Promise<void>;
  /** Whether the initial folder walk has finished. */
  walked: boolean;
  /** By `runId/messageId/fileId`. */
  readonly entries: Map<string, Entry>;
  total: number;
  /** The temporary files being written now, which a sweep leaves alone. */
  readonly writing: Set<string>;
  /** Keys explicitly forgotten before `walk()` finishes, so `walk()` never re-adds them. */
  readonly droppedDuringWalk: Set<string>;
}

/** A preview found on the disk. */
export interface StoredPreview {
  readonly path: string;
  readonly kind: PreviewKind;
}

const keyOf = (runId: string, messageId: string, fileId: string) =>
  `${runId}/${messageId}/${fileId}`;

const ignore = () => {};

/** The names in `folder`; none when it cannot be read. */
const namesIn = (folder: string) => readdir(folder).catch((): ReadonlyArray<string> => []);

/** A preview's file in the account's folder `root`, by its key and kind. */
const fileOf = (root: string, key: string, kind: PreviewKind) => {
  const [runId = "", messageId = "", fileId = ""] = key.split("/");
  return path.join(root, runId, messageId, `${fileId}.${kind}`);
};

/** Runs `work` over `items` with at most `walkConcurrency` in flight at once. */
const runConcurrent = async <T>(
  items: ReadonlyArray<T>,
  work: (item: T) => Promise<void>,
): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const current = items[next];
      next += 1;
      if (current !== undefined) {
        await work(current);
      }
    }
  };
  const count = Math.min(walkConcurrency, items.length);
  await Promise.all(Array.from({ length: count }, worker));
};

export const makePreviewStore = (options: {
  /** The cache folder. */
  readonly folder: string;
  readonly maxBytes: number;
  /** The wall clock; `Date.now` unless a test gives its own. */
  readonly now?: () => number;
}) => {
  const accounts = new Map<string, AccountPreviews>();
  const clock = options.now ?? Date.now;
  /** A time that never repeats, so the previews' use orders strictly. */
  let lastUse = 0;
  const now = () => {
    lastUse = Math.max(lastUse + 1, clock());
    return lastUse;
  };

  const rootOf = (accountId: string) =>
    path.join(options.folder, previewsFolderName(cacheFileName(accountId)));

  /** Walks the account's folder into its index; anything it cannot read is left out. */
  const walk = async (accountId: string, root: string, previews: AccountPreviews) => {
    try {
      const messageFolders: Array<{ readonly runId: string; readonly messageId: string }> = [];
      for (const runId of await namesIn(root)) {
        if (accounts.get(accountId) !== previews) {
          return;
        }
        if (runId.startsWith(writingPrefix)) {
          // A write a run that stopped left halfway; skip ones active in this run.
          const full = path.join(root, runId);
          if (!previews.writing.has(full)) {
            await rm(full, { force: true }).catch(ignore);
          }
          continue;
        }
        if (!idPattern.test(runId)) {
          continue;
        }
        for (const messageId of await namesIn(path.join(root, runId))) {
          if (idPattern.test(messageId)) {
            messageFolders.push({ runId, messageId });
          }
        }
      }
      await runConcurrent(messageFolders, async ({ runId, messageId }) => {
        if (accounts.get(accountId) !== previews) {
          return;
        }
        const folder = path.join(root, runId, messageId);
        for (const name of await namesIn(folder)) {
          const match = previewNamePattern.exec(name);
          const kind = previewKinds.find((candidate) => candidate === match?.[2]);
          if (match === null || kind === undefined) {
            continue;
          }
          const found = await stat(path.join(folder, name)).catch(() => undefined);
          if (found === undefined || !found.isFile()) {
            continue;
          }
          if (accounts.get(accountId) !== previews) {
            return;
          }
          const key = keyOf(runId, messageId, match[1] ?? "");
          if (previews.entries.has(key) || previews.droppedDuringWalk.has(key)) {
            continue;
          }
          previews.entries.set(key, {
            kind,
            size: found.size,
            usedAt: found.mtimeMs,
            touchedAt: found.mtimeMs,
          });
          previews.total += found.size;
        }
      });
    } finally {
      previews.walked = true;
      previews.droppedDuringWalk.clear();
      if (accounts.get(accountId) === previews) {
        evict(accountId, previews);
      }
    }
  };

  const previewsOf = (accountId: string): AccountPreviews => {
    const held = accounts.get(accountId);
    if (held !== undefined) {
      return held;
    }
    const entries = new Map<string, Entry>();
    const previews: AccountPreviews = {
      walked: false,
      entries,
      total: 0,
      writing: new Set(),
      droppedDuringWalk: new Set(),
      ready: Promise.resolve().then(() =>
        walk(accountId, rootOf(accountId), previews).catch(ignore),
      ),
    };
    accounts.set(accountId, previews);
    return previews;
  };

  const forgetEntry = (previews: AccountPreviews, key: string) => {
    const entry = previews.entries.get(key);
    if (entry !== undefined) {
      previews.entries.delete(key);
      previews.total -= entry.size;
    }
  };

  /** Forgets the entry of `key`, then deletes its file, in the background. */
  const dropEntry = (accountId: string, previews: AccountPreviews, key: string) => {
    const entry = previews.entries.get(key);
    forgetEntry(previews, key);
    if (entry !== undefined) {
      void rm(fileOf(rootOf(accountId), key, entry.kind), { force: true }).catch(ignore);
    }
  };

  /** Drops the least recently used previews while the account holds more than the limit. */
  const evict = (accountId: string, previews: AccountPreviews) => {
    if (previews.total <= options.maxBytes) {
      return;
    }
    const oldestFirst = [...previews.entries].toSorted(
      ([, left], [, right]) => left.usedAt - right.usedAt,
    );
    for (const [key] of oldestFirst) {
      if (previews.total <= options.maxBytes * evictDownTo) {
        break;
      }
      dropEntry(accountId, previews, key);
    }
  };

  /** Marks `entry` used now and lazily refreshes its file mtime. */
  const touchEntry = (accountId: string, key: string, entry: Entry): StoredPreview => {
    const usedAt = now();
    entry.usedAt = usedAt;
    const filePath = fileOf(rootOf(accountId), key, entry.kind);
    if (usedAt - entry.touchedAt >= touchInterval) {
      entry.touchedAt = usedAt;
      const time = new Date(usedAt);
      void utimes(filePath, time, time).catch(ignore);
    }
    return { path: filePath, kind: entry.kind };
  };

  return {
    /** Settles once the account's folder has been read (at its first use this run). */
    ready: (accountId: string) => previewsOf(accountId).ready,

    /**
     * The preview of `fileId` of the message, if kept, marked used now.
     * Only after `ready`.
     */
    lookup: (
      accountId: string,
      runId: string,
      messageId: string,
      fileId: string,
    ): StoredPreview | undefined => {
      const previews = previewsOf(accountId);
      const key = keyOf(runId, messageId, fileId);
      const entry = previews.entries.get(key);
      return entry === undefined ? undefined : touchEntry(accountId, key, entry);
    },

    /**
     * Looks up a preview without waiting for the cold-start folder walk:
     * returns immediately from the in-memory index once walked (or if already
     * indexed), and before the walk finishes probes just this message's folder
     * directly on disk.
     */
    lookupDirect: async (
      accountId: string,
      runId: string,
      messageId: string,
      fileId: string,
    ): Promise<StoredPreview | undefined> => {
      const previews = previewsOf(accountId);
      const key = keyOf(runId, messageId, fileId);
      const indexed = previews.entries.get(key);
      if (indexed !== undefined) {
        return touchEntry(accountId, key, indexed);
      }
      if (previews.walked || ![runId, messageId, fileId].every((id) => idPattern.test(id))) {
        return undefined;
      }
      const root = rootOf(accountId);
      const folder = path.join(root, runId, messageId);
      for (const name of await namesIn(folder)) {
        const match = previewNamePattern.exec(name);
        if (match === null || match[1] !== fileId) {
          continue;
        }
        const kind = previewKinds.find((candidate) => candidate === match[2]);
        if (kind === undefined) {
          continue;
        }
        const found = await stat(path.join(folder, name)).catch(() => undefined);
        if (found === undefined || !found.isFile()) {
          return undefined;
        }
        if (accounts.get(accountId) !== previews) {
          return undefined;
        }
        const held = previews.entries.get(key);
        if (held !== undefined) {
          return touchEntry(accountId, key, held);
        }
        // If `walk()` finished while `stat` was in flight, the in-memory map is
        // now authoritative (a concurrent removal/sweep may have dropped this key).
        if (previews.walked) {
          return undefined;
        }
        const entry: Entry = {
          kind,
          size: found.size,
          usedAt: found.mtimeMs,
          touchedAt: found.mtimeMs,
        };
        previews.entries.set(key, entry);
        previews.total += found.size;
        return touchEntry(accountId, key, entry);
      }
      return undefined;
    },

    /** Forgets a preview whose file could not be read: it is asked of the server again. */
    forgetMissing: (accountId: string, runId: string, messageId: string, fileId: string) => {
      const previews = previewsOf(accountId);
      const key = keyOf(runId, messageId, fileId);
      if (!previews.walked) {
        previews.droppedDuringWalk.add(key);
      }
      dropEntry(accountId, previews, key);
    },

    /**
     * Synchronous, for the caller's guarded step: makes the account's
     * folder (0700) and names a temporary file in it; `undefined` when the
     * folder cannot be made.
     */
    prepareWrite: (accountId: string): string | undefined => {
      const root = rootOf(accountId);
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        chmodSync(root, 0o700);
      } catch {
        return undefined;
      }
      const temporary = path.join(root, `${writingPrefix}${randomUUID()}`);
      previewsOf(accountId).writing.add(temporary);
      return temporary;
    },

    /** Writes the bytes to the temporary file, readable by this user only; whether it worked. */
    writeTemporary: (temporary: string, bytes: Uint8Array): Promise<boolean> =>
      // `wx`: never through a file or link someone else put there.
      writeFile(temporary, bytes, { mode: 0o600, flag: "wx" }).then(
        () => true,
        () => false,
      ),

    /**
     * Synchronous, for the caller's guarded step: renames the temporary file
     * into its place and counts it, evicting past the limit; whether it
     * worked (when not, the caller discards the temporary file).
     */
    finishWrite: (
      accountId: string,
      temporary: string,
      place: { readonly runId: string; readonly messageId: string; readonly fileId: string },
      kind: PreviewKind,
      size: number,
    ): boolean => {
      if (![place.runId, place.messageId, place.fileId].every((id) => idPattern.test(id))) {
        return false;
      }
      const previews = previewsOf(accountId);
      const root = rootOf(accountId);
      const key = keyOf(place.runId, place.messageId, place.fileId);
      const before = previews.entries.get(key);
      try {
        mkdirSync(path.join(root, place.runId, place.messageId), { recursive: true, mode: 0o700 });
        if (before !== undefined && before.kind !== kind) {
          rmSync(fileOf(root, key, before.kind), { force: true });
        }
        renameSync(temporary, fileOf(root, key, kind));
      } catch {
        return false;
      }
      previews.writing.delete(temporary);
      previews.droppedDuringWalk.delete(key);
      forgetEntry(previews, key);
      const writtenAt = now();
      previews.entries.set(key, { kind, size, usedAt: writtenAt, touchedAt: writtenAt });
      previews.total += size;
      evict(accountId, previews);
      return true;
    },

    /** Deletes a temporary file that will not be renamed into place. */
    discard: (accountId: string, temporary: string) => {
      accounts.get(accountId)?.writing.delete(temporary);
      void rm(temporary, { force: true }).catch(ignore);
    },

    /**
     * Deletes the previews of these messages, in any run: they were
     * deleted. Synchronous, so they are gone when the delete is saved.
     * Only after `ready`.
     */
    removeMessages: (accountId: string, messageIds: ReadonlySet<string>) => {
      const previews = previewsOf(accountId);
      const folders = new Set<string>();
      for (const key of previews.entries.keys()) {
        const [runId = "", messageId = ""] = key.split("/");
        if (messageIds.has(messageId)) {
          forgetEntry(previews, key);
          folders.add(path.join(rootOf(accountId), runId, messageId));
        }
      }
      for (const folder of folders) {
        try {
          rmSync(folder, { recursive: true, force: true });
        } catch {
          // Gone at the next sweep of its run, or with the account's files.
        }
      }
    },

    /**
     * Deletes every run folder of the account but those of `runIds` (the
     * runs its channels name now), with what a write that stopped left
     * behind. Only after `ready`.
     */
    keepOnlyRuns: async (accountId: string, runIds: ReadonlySet<string>) => {
      const previews = previewsOf(accountId);
      for (const key of previews.entries.keys()) {
        if (!runIds.has(key.split("/")[0] ?? "")) {
          forgetEntry(previews, key);
        }
      }
      const root = rootOf(accountId);
      const names = await readdir(root).catch((): ReadonlyArray<string> => []);
      for (const name of names) {
        const full = path.join(root, name);
        if (name.startsWith(writingPrefix) ? !previews.writing.has(full) : !runIds.has(name)) {
          await rm(full, { recursive: true, force: true }).catch(ignore);
        }
      }
    },

    /** Forgets the account's index: its folder goes with its files (`Cache.forgetAccount`). */
    forget: (accountId: string) => {
      accounts.delete(accountId);
    },
  };
};

export type PreviewStore = ReturnType<typeof makePreviewStore>;
