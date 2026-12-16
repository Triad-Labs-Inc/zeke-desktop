import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstatIfExists } from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";

/**
 * Durable per-chat staged-attachment provenance manifest stored at
 * `chats/<chatId>/staged-manifest.json` (strictly outside agent-writable
 * `chats/<chatId>/work/`), bounded by both entry count and UTF-8 byte length.
 */

const stagedManifestFileName = "staged-manifest.json";
const maxStagedManifestBytes = 256 * 1024;
const maxStagedManifestEntries = 1_024;

export interface StagedAttachmentEntry {
  readonly fileId: string;
  readonly stagedWorkRelPath: string;
  readonly stagedSha256: string;
}

const isValidStagedEntry = (value: unknown): value is StagedAttachmentEntry =>
  typeof value === "object" &&
  value !== null &&
  "fileId" in value &&
  typeof value.fileId === "string" &&
  value.fileId.length > 0 &&
  "stagedWorkRelPath" in value &&
  typeof value.stagedWorkRelPath === "string" &&
  value.stagedWorkRelPath.length > 0 &&
  "stagedSha256" in value &&
  typeof value.stagedSha256 === "string" &&
  value.stagedSha256.length > 0;

/**
 * Reads durable staged-attachment provenance from `chats/<chatId>/staged-manifest.json`
 * (stored in `chatDir`, strictly outside agent-writable `chats/<chatId>/work/`).
 */
export const readStagedManifest = (
  chatDir: string,
): Effect.Effect<ReadonlyArray<StagedAttachmentEntry>> =>
  Effect.sync(() => {
    try {
      const chatStat = lstatIfExists(chatDir);
      if (chatStat === undefined || chatStat.isSymbolicLink() || !chatStat.isDirectory()) {
        return [];
      }
      const manifestPath = assertContainedPath(chatDir, stagedManifestFileName, {
        allowNonExistent: true,
        rejectSymlinks: true,
      });
      const stat = lstatIfExists(manifestPath);
      if (
        stat === undefined ||
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size > maxStagedManifestBytes
      ) {
        return [];
      }
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(isValidStagedEntry).slice(0, maxStagedManifestEntries);
    } catch {
      return [];
    }
  });

/**
 * Serializes staged-manifest entries while enforcing BOTH `maxEntries` and the
 * reader's `maxBytes` ceiling (`256 KiB`), dropping oldest entries first so
 * large batches with long relative paths are never silently discarded on restart.
 */
export const serializeBoundedStagedManifest = (
  entries: ReadonlyArray<StagedAttachmentEntry>,
  maxEntries: number = maxStagedManifestEntries,
  maxBytes: number = maxStagedManifestBytes,
): string => {
  if (maxEntries <= 0 || maxBytes < 2) {
    return "[]";
  }
  const sliced = entries.slice(-maxEntries);
  const full = JSON.stringify(sliced);
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  let lo = 1;
  let hi = sliced.length;
  let best = "[]";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = JSON.stringify(sliced.slice(mid));
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      best = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return best;
};

/**
 * Atomically records a batch of staged working-copy entries in
 * `chats/<chatId>/staged-manifest.json` in a single read-modify-rename pass so
 * large capture batches stay O(N) instead of rewriting the manifest per file.
 */
export const recordStagedManifestEntries = (
  chatDir: string,
  entries: ReadonlyArray<StagedAttachmentEntry>,
): Effect.Effect<void> =>
  entries.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const existing = yield* readStagedManifest(chatDir);
        yield* Effect.sync(() => {
          try {
            const chatStat = lstatIfExists(chatDir);
            if (chatStat === undefined || chatStat.isSymbolicLink() || !chatStat.isDirectory()) {
              return;
            }
            const manifestPath = assertContainedPath(chatDir, stagedManifestFileName, {
              allowNonExistent: true,
              rejectSymlinks: true,
            });
            const byRelPath = new Map<string, StagedAttachmentEntry>();
            for (const item of existing) {
              byRelPath.set(item.stagedWorkRelPath, item);
            }
            for (const entry of entries) {
              byRelPath.delete(entry.stagedWorkRelPath);
              byRelPath.set(entry.stagedWorkRelPath, entry);
            }
            const serialized = serializeBoundedStagedManifest(Array.from(byRelPath.values()));
            const tmpPath = assertContainedPath(chatDir, `.tmp-staged-${randomUUID()}`, {
              allowNonExistent: true,
              rejectSymlinks: true,
            });
            writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
            try {
              renameSync(tmpPath, manifestPath);
            } catch {
              rmSync(tmpPath, { force: true });
            }
          } catch {
            // Best-effort durable provenance write; in-memory tracker remains active.
          }
        });
      });

/**
 * Atomically records a staged working-copy entry in `chats/<chatId>/staged-manifest.json`
 * so app restarts and pre-delete drains never misclassify untouched or collision-renamed
 * staged attachments as new generated outputs.
 */
export const recordStagedManifestEntry = (
  chatDir: string,
  entry: StagedAttachmentEntry,
): Effect.Effect<void> => recordStagedManifestEntries(chatDir, [entry]);
