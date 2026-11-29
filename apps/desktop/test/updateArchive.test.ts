import { assert, describe, it } from "@effect/vitest";
import { macChips, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { installedAppName } from "../src/main/appIdentity.ts";
import { readArchive } from "../src/main/updates/updateArchive.ts";
import { holdsOnlyTheApp } from "../src/main/updates/updateRules.ts";

/** The tools macOS ships, which the updater uses; a Linux runner may lack `zip`. */
const hasZipTools = existsSync("/usr/bin/zip") && existsSync("/usr/bin/unzip");

/** Zips the files named in `files` (path to text) as `archive.zip` in a new folder. */
const zipOf = (files: Record<string, string>) => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-update-archive-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
  execFileSync("/usr/bin/zip", ["-q", "-r", "archive.zip", ...Object.keys(files)], { cwd: folder });
  return { folder, archive: path.join(folder, "archive.zip") };
};

describe.skipIf(!hasZipTools)("readArchive", () => {
  it.effect("lists the archive and reads the app's Info.plist, without extracting", () =>
    Effect.gen(function* () {
      const { folder, archive } = zipOf({
        "Zeke.app/Contents/Info.plist": "<plist>the app</plist>",
        "Zeke.app/Contents/MacOS/Zeke": "binary",
      });
      try {
        const contents = yield* readArchive(archive, "Zeke");
        assert.includeMembers(
          [...contents.entries],
          ["Zeke.app/Contents/Info.plist", "Zeke.app/Contents/MacOS/Zeke"],
        );
        assert.strictEqual(contents.infoPlist, "<plist>the app</plist>");
        assert.isFalse(existsSync(path.join(folder, "Contents")));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  );

  it.effect("fails for an archive without the app's Info.plist, or no archive", () =>
    Effect.gen(function* () {
      const { folder, archive } = zipOf({ "Other.app/Contents/Info.plist": "<plist/>" });
      try {
        assert.isTrue(Result.isFailure(yield* Effect.result(readArchive(archive, "Zeke"))));
        const missing = path.join(folder, "missing.zip");
        assert.isTrue(Result.isFailure(yield* Effect.result(readArchive(missing, "Zeke"))));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  );
});

/** The update zips `pnpm --filter @zeke/desktop dist` built, when it was run here. */
const builtArchives = macChips
  .map((chip) =>
    path.join(
      import.meta.dirname,
      "..",
      "dist",
      macReleaseFiles.updateArchive(packageJson.version, chip),
    ),
  )
  .filter((file) => existsSync(file));

describe.skipIf(!hasZipTools || builtArchives.length === 0)("A built update zip", () => {
  it.effect("holds only the app, by the rules an installed app applies", () =>
    Effect.gen(function* () {
      for (const file of builtArchives) {
        const { entries } = yield* readArchive(file, installedAppName);
        assert.isTrue(holdsOnlyTheApp(entries, installedAppName), path.basename(file));
      }
    }),
  );
});
