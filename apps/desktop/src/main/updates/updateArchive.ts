import { Effect } from "effect";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ArchiveContents, UpdaterFailed } from "./Updates.ts";
import { executableEntry, infoPlistEntry } from "./updateRules.ts";

const run = promisify(execFile);

/** Room for the listing of an app of tens of thousands of files. */
const maxListingBytes = 16 * 1024 * 1024;

/** An `Info.plist` is a few kilobytes; anything near this is not one. */
const maxInfoPlistBytes = 1024 * 1024;

/**
 * Electron's main executable is a small launcher (tens of kilobytes; the
 * framework holds the rest); anything near this is not one.
 */
const maxExecutableBytes = 4 * 1024 * 1024;

/**
 * Lists a downloaded update archive and reads its app's `Info.plist` and
 * main executable, with macOS's own `unzip`, without a shell. Nothing is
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
        run("/usr/bin/unzip", ["-Z1", file], { encoding: "utf8", maxBuffer: maxListingBytes }),
        // The entry's name holds none of unzip's wildcards (`*`, `?`, `[`).
        run("/usr/bin/unzip", ["-p", file, infoPlistEntry(appName)], {
          encoding: "utf8",
          maxBuffer: maxInfoPlistBytes,
        }),
      ]);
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
        entries: listing.stdout.split("\n").filter((entry) => entry !== ""),
        infoPlist: infoPlist.stdout,
        executable: executableBytes.stdout,
      };
    },
    catch: () => new UpdaterFailed(),
  });
