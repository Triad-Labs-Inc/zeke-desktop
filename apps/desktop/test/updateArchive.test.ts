import { assert, describe, it } from "@effect/vitest";
import { macChips, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import plist from "plist";
import packageJson from "../package.json" with { type: "json" };
import { appId, installedAppName } from "../src/main/appIdentity.ts";
import { measureArchive, readArchive } from "../src/main/updates/updateArchive.ts";
import {
  expandsWithinLimits,
  holdsOnlyTheApp,
  isAnnouncedApp,
  machOChip,
} from "../src/main/updates/updateRules.ts";
import { machOHeaders } from "./updatesFakes.ts";

/** The tools macOS ships, which the updater uses; a Linux runner may lack `zip`. */
const hasZipTools = existsSync("/usr/bin/zip") && existsSync("/usr/bin/unzip");

/** An app's `Info.plist` naming its main executable `executable`. */
const infoPlistNaming = (executable: string) => plist.build({ CFBundleExecutable: executable });

/** Zips the files named in `files` (path to contents) as `archive.zip` in a new folder. */
const zipOf = (files: Record<string, string | Uint8Array>) => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-update-archive-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
  execFileSync("/usr/bin/zip", ["-q", "-r", "archive.zip", ...Object.keys(files)], { cwd: folder });
  return { folder, archive: path.join(folder, "archive.zip") };
};

describe.skipIf(!hasZipTools)("readArchive", () => {
  it.effect(
    "lists the archive and reads the app's Info.plist and executable, without extracting",
    () =>
      Effect.gen(function* () {
        const { folder, archive } = zipOf({
          "Zeke.app/Contents/Info.plist": infoPlistNaming("Launcher"),
          "Zeke.app/Contents/MacOS/Launcher": machOHeaders.x64,
          "Zeke.app/Contents/Resources/  spaced name": "four",
        });
        try {
          const contents = yield* readArchive(archive, "Zeke");
          assert.includeDeepMembers(
            [...contents.entries],
            [
              {
                name: "Zeke.app/Contents/Info.plist",
                size: Buffer.byteLength(infoPlistNaming("Launcher")),
              },
              { name: "Zeke.app/Contents/MacOS/Launcher", size: machOHeaders.x64.byteLength },
              { name: "Zeke.app/Contents/Resources/  spaced name", size: 4 },
            ],
          );
          assert.strictEqual(contents.infoPlist, infoPlistNaming("Launcher"));
          assert.deepStrictEqual([...contents.executable], [...machOHeaders.x64]);
          assert.isFalse(existsSync(path.join(folder, "Contents")));
        } finally {
          rmSync(folder, { recursive: true, force: true });
        }
      }),
  );

  it.effect("fails without the app's Info.plist, its executable, or a plain executable name", () =>
    Effect.gen(function* () {
      const { folder, archive } = zipOf({
        "Other.app/Contents/Info.plist": infoPlistNaming("Zeke"),
        "Other.app/Contents/MacOS/Zeke": machOHeaders.arm64,
        "Missing.app/Contents/Info.plist": infoPlistNaming("Zeke"),
        "Wildcard.app/Contents/Info.plist": infoPlistNaming("*"),
        "Wildcard.app/Contents/MacOS/Zeke": machOHeaders.arm64,
      });
      try {
        for (const appName of ["Zeke", "Missing", "Wildcard"]) {
          const read = yield* Effect.result(readArchive(archive, appName));
          assert.isTrue(Result.isFailure(read), appName);
        }
        const missing = path.join(folder, "missing.zip");
        assert.isTrue(Result.isFailure(yield* Effect.result(readArchive(missing, "Zeke"))));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  );
});

describe("measureArchive", () => {
  it.effect("measures the SHA-512, in base64 as the feed writes it, and the size", () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(path.join(tmpdir(), "zeke-update-measure-"));
      try {
        // Larger than a read stream's 64 KiB parts, so several are hashed.
        const contents = Buffer.alloc(200_000, 7);
        const file = path.join(folder, "archive.zip");
        writeFileSync(file, contents);
        assert.deepStrictEqual(yield* measureArchive(file), {
          sha512: createHash("sha512").update(contents).digest("base64"),
          size: contents.byteLength,
        });
        const missing = path.join(folder, "missing.zip");
        assert.isTrue(Result.isFailure(yield* Effect.result(measureArchive(missing))));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  );
});

/** The update zips `pnpm --filter @zeke/desktop dist` built, when it was run here. */
const builtArchives = macChips
  .map((chip) => ({
    chip,
    file: path.join(
      import.meta.dirname,
      "..",
      "dist",
      macReleaseFiles.updateArchive(packageJson.version, chip),
    ),
  }))
  .filter(({ file }) => existsSync(file));

describe.skipIf(!hasZipTools || builtArchives.length === 0)("A built update zip", () => {
  it.effect("is the app for its chip, by the rules an installed app applies", () =>
    Effect.gen(function* () {
      for (const { chip, file } of builtArchives) {
        const { entries, infoPlist, executable } = yield* readArchive(file, installedAppName);
        const name = path.basename(file);
        assert.isTrue(expandsWithinLimits(entries), name);
        assert.isTrue(
          holdsOnlyTheApp(
            entries.map((entry) => entry.name),
            installedAppName,
          ),
          name,
        );
        assert.isTrue(isAnnouncedApp(infoPlist, packageJson.version, appId), name);
        assert.strictEqual(machOChip(executable), chip, name);
      }
    }),
  );
});
