/**
 * The release notes of a release, for the release workflow. Run from the
 * repository root:
 *
 *   node apps/desktop/scripts/release-notes.ts check <version>
 *   node apps/desktop/scripts/release-notes.ts build <version> <out file>
 *
 * `check` refuses, before anything is built, a release whose notes file
 * `release-notes/<version>.md` is missing or does not read, and a notes
 * folder holding any file that does not read or is not named
 * `<release version>.md` (the format: `packages/shared/src/releaseNotes.ts`;
 * hidden files are ignored).
 * The Release workflow's `check` job runs it, with no secrets.
 *
 * `build` writes `release-notes.json`, the notes of every version up to
 * `<version>` that the release publishes beside the feed
 * (`release-upload.sh` says when). A version's day is the day, in UTC, of
 * the commit its tag `v<version>` points to, read with git; `null` when
 * the tag is not found, so the checkout needs the tags.
 *
 * Exits 1 with a sentence when a rule refuses, and 2 on wrong arguments.
 * The rules are in `release-notes-rules.ts`.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  checkNotesFor,
  dayOfCommitTime,
  type NotesFile,
  publishedNotesOf,
  publishedNotesText,
  readNotesFolder,
  releaseNotesFolder,
} from "./release-notes-rules.ts";
import { checkReleaseVersion, ReleaseRefused } from "./release-rules.ts";

/** The notes folder, at the repository root. */
const folder = path.join(import.meta.dirname, "../../..", releaseNotesFolder);

/** The text of the file `name` of the folder, refusing anything that is not a readable regular file. */
const readNotesFile = (name: string) => {
  const file = path.join(folder, name);
  try {
    if (statSync(file).isFile()) {
      return readFileSync(file, "utf8");
    }
  } catch {
    // Refused below, with the same sentence.
  }
  throw new ReleaseRefused(
    `${releaseNotesFolder}/${name} is not a file that can be read: the folder holds only release notes.`,
  );
};

const readFolder = () => {
  let names: ReadonlyArray<string>;
  try {
    names = readdirSync(folder);
  } catch {
    throw new ReleaseRefused(`The folder ${releaseNotesFolder} cannot be read.`);
  }
  // A hidden file is not notes: Finder writes .DS_Store into any folder it opens.
  const files: ReadonlyArray<NotesFile> = names
    .filter((name) => !name.startsWith("."))
    .map((name) => ({ name, text: readNotesFile(name) }));
  return readNotesFolder(files);
};

/** The day of the commit the tag `v<version>` points to, or `null` when git does not find the tag. */
const dayOfTag = (version: string): string | null => {
  const result = spawnSync("git", ["log", "-1", "--format=%ct", `refs/tags/v${version}^{commit}`], {
    encoding: "utf8",
  });
  const seconds = Number(result.stdout.trim());
  return result.status === 0 && Number.isSafeInteger(seconds) && seconds > 0
    ? dayOfCommitTime(seconds)
    : null;
};

const usage = `Usage:
  node release-notes.ts check <version>
      Refuses a missing or unreadable notes file, or any other file of ${releaseNotesFolder}/ that does not read.
  node release-notes.ts build <version> <out file>
      Writes the release-notes.json the release publishes.`;

const run = (args: ReadonlyArray<string>) => {
  const [command = "", version = "", outFile = ""] = args;
  if (command === "check" && args.length === 2 && version !== "") {
    checkReleaseVersion(version, "The version to release");
    const notes = readFolder();
    checkNotesFor(version, notes);
    console.log(`ok: ${releaseNotesFolder}/${version}.md and the ${notes.size} notes files read`);
    return;
  }
  if (command === "build" && args.length === 3 && version !== "" && outFile !== "") {
    checkReleaseVersion(version, "The version to release");
    const published = publishedNotesOf(version, readFolder(), dayOfTag);
    writeFileSync(outFile, publishedNotesText(published));
    const days = published.releases.map(
      (release) => `${release.version} (${release.date ?? "no tag"})`,
    );
    console.log(`Wrote the release notes of ${days.join(", ")} to ${outFile}`);
    return;
  }
  console.error(usage);
  process.exit(2);
};

try {
  run(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ReleaseRefused)) throw error;
  console.error(`::error::${error.message}`);
  process.exit(1);
}
