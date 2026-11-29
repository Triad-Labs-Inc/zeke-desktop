import { Effect } from "effect";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ArchiveContents, UpdaterFailed } from "./Updates.ts";
import { infoPlistEntry } from "./updateRules.ts";

const run = promisify(execFile);

/** Room for the listing of an app of tens of thousands of files. */
const maxListingBytes = 16 * 1024 * 1024;

/** An `Info.plist` is a few kilobytes; anything near this is not one. */
const maxInfoPlistBytes = 1024 * 1024;

/**
 * Lists a downloaded update archive and reads its app's `Info.plist`, with
 * macOS's own `unzip`, without a shell. Nothing is extracted: the rules in
 * `updateRules.ts` judge what this reads. Any failure, such as an archive
 * without that entry, is an `UpdaterFailed`.
 */
export const readArchive = (
  file: string,
  appName: string,
): Effect.Effect<ArchiveContents, UpdaterFailed> =>
  Effect.tryPromise({
    try: async () => {
      const [listing, infoPlist] = await Promise.all([
        run("/usr/bin/unzip", ["-Z1", file], { encoding: "utf8", maxBuffer: maxListingBytes }),
        // The entry's name holds none of unzip's wildcards (`*`, `?`, `[`).
        run("/usr/bin/unzip", ["-p", file, infoPlistEntry(appName)], {
          encoding: "utf8",
          maxBuffer: maxInfoPlistBytes,
        }),
      ]);
      return {
        entries: listing.stdout.split("\n").filter((entry) => entry !== ""),
        infoPlist: infoPlist.stdout,
      };
    },
    catch: () => new UpdaterFailed(),
  });
