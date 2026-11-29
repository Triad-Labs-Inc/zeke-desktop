import { Effect } from "effect";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { type ArchiveDigest, UpdaterFailed } from "./updater.ts";
import {
  type ArchiveContents,
  executableEntry,
  infoPlistEntry,
  readArchiveListing,
} from "./updateRules.ts";

const run = promisify(execFile);

/**
 * Room for a listing of `maxArchiveEntries` entries whose names average up
 * to about 780 bytes; a longer listing fails the call, which refuses the
 * archive.
 */
const maxListingBytes = 16 * 1024 * 1024;

/** An `Info.plist` is a few kilobytes; anything near this is not one. */
const maxInfoPlistBytes = 1024 * 1024;

/**
 * Electron's main executable is a small launcher (tens of kilobytes; the
 * framework holds the rest); anything near this is not one.
 */
const maxExecutableBytes = 4 * 1024 * 1024;

/**
 * Lists a downloaded update archive's entries with the sizes they declare
 * (`unzip -Z -s -T`, read by `readArchiveListing`) and reads its app's
 * `Info.plist` and main executable, with macOS's own `unzip`, without a
 * shell. Nothing is
 * extracted: the rules in `updateRules.ts` judge what this reads. Any
 * failure, such as an archive without those entries, is an `UpdaterFailed`.
 */
export const readArchive = (
  file: string,
  appName: string,
): Effect.Effect<ArchiveContents, UpdaterFailed> =>
  Effect.tryPromise({
    try: async () => {
      const [listing, infoPlist] = await Promise.all([
        run("/usr/bin/unzip", ["-Z", "-s", "-T", file], {
          encoding: "utf8",
          maxBuffer: maxListingBytes,
        }),
        // The entry's name holds none of unzip's wildcards (`*`, `?`, `[`).
        run("/usr/bin/unzip", ["-p", file, infoPlistEntry(appName)], {
          encoding: "utf8",
          maxBuffer: maxInfoPlistBytes,
        }),
      ]);
      const entries = readArchiveListing(listing.stdout);
      if (entries === undefined) {
        throw new Error("The archive's listing does not read as one.");
      }
      // A plain file name, so no wildcard either.
      const executable = executableEntry(infoPlist.stdout, appName);
      if (executable === undefined) {
        throw new Error("The app's Info.plist names no plain executable.");
      }
      const executableBytes = await run("/usr/bin/unzip", ["-p", file, executable], {
        encoding: "buffer",
        maxBuffer: maxExecutableBytes,
      });
      return {
        entries,
        infoPlist: infoPlist.stdout,
        executable: executableBytes.stdout,
      };
    },
    catch: () => new UpdaterFailed(),
  });

/**
 * Reads a downloaded update archive through, a part at a time (it is over
 * 100 MB), and measures what it read: the SHA-512 in base64, as the feed
 * writes it (`release-feed.ts`), and the size. Any failure is an
 * `UpdaterFailed`.
 */
export const measureArchive = (file: string): Effect.Effect<ArchiveDigest, UpdaterFailed> =>
  Effect.tryPromise({
    try: async (signal) => {
      const hash = createHash("sha512");
      let size = 0;
      // A stream opened without an encoding reads Buffers.
      for await (const chunk of createReadStream(file, { signal }) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        size += chunk.byteLength;
      }
      return { sha512: hash.digest("base64"), size };
    },
    catch: () => new UpdaterFailed(),
  });
