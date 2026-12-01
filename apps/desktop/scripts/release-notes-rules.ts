/**
 * The rules of a release's notes, as pure functions: which files the
 * `release-notes/` folder may hold, that the version released has notes,
 * the `release-notes.json` a release publishes beside the feed, and its
 * upload. The format of one file is `@zeke/shared/releaseNotes`, and the
 * published file's Schema `@zeke/shared/PublishedReleaseNotes`.
 * `release-notes.ts` reads the folder and git around them;
 * `test/releaseNotesRules.test.ts` tests them.
 */
import {
  isReleaseVersion,
  macReleaseNotesFile,
  macReleaseNotesMaxBytes,
} from "@zeke/shared/desktopDownloads";
import {
  type PublishedRelease,
  PublishedReleaseNotes,
  publishedReleasesMax,
} from "@zeke/shared/PublishedReleaseNotes";
import {
  compareReleaseVersions,
  parseReleaseNotes,
  type ReleaseNotes,
} from "@zeke/shared/releaseNotes";
import { Option, Schema } from "effect";
import { ReleaseRefused, type Upload, uploadOf } from "./release-rules.ts";

/** The folder at the repository root that holds one notes file per version. */
export const releaseNotesFolder = "release-notes";

/** A word that marks a line still to write: notes holding it never ship. */
export const placeholderWord = "PLACEHOLDER";

/** One file of the notes folder: its name and its text. */
export interface NotesFile {
  readonly name: string;
  readonly text: string;
}

/** The version a notes file's name gives (`<version>.md`), or `undefined` for any other name. */
export const versionOfNotesFile = (name: string): string | undefined => {
  if (!name.endsWith(".md")) {
    return undefined;
  }
  const version = name.slice(0, -".md".length);
  return isReleaseVersion(version) ? version : undefined;
};

/**
 * Reads every file of the notes folder, by version, refusing a file whose
 * name is not `<release version>.md`, whose text does not read, or that
 * still holds a {@link placeholderWord} line, with a sentence naming the
 * file and the line.
 */
export const readNotesFolder = (
  files: ReadonlyArray<NotesFile>,
): ReadonlyMap<string, ReleaseNotes> => {
  const notes = new Map<string, ReleaseNotes>();
  for (const { name, text } of files) {
    const version = versionOfNotesFile(name);
    if (version === undefined) {
      throw new ReleaseRefused(
        `${releaseNotesFolder}/${name} is not named <version>.md for a plain X.Y.Z version: the folder holds only release notes.`,
      );
    }
    const reading = parseReleaseNotes(text);
    if (!reading.ok) {
      throw new ReleaseRefused(
        `${releaseNotesFolder}/${name} does not read as release notes: ${reading.refusal} The format is described in packages/shared/src/releaseNotes.ts.`,
      );
    }
    if (text.includes(placeholderWord)) {
      throw new ReleaseRefused(
        `${releaseNotesFolder}/${name} still holds a ${placeholderWord} line: replace it with what the release says, or remove it.`,
      );
    }
    notes.set(version, reading.notes);
  }
  return notes;
};

/** Refuses unless `version` has notes in the folder that `notes` was read from. */
export const checkNotesFor = (version: string, notes: ReadonlyMap<string, ReleaseNotes>) => {
  if (!notes.has(version)) {
    throw new ReleaseRefused(
      `${releaseNotesFolder}/${version}.md is missing: every release needs its notes. Add them in a pull request, then tag again.`,
    );
  }
};

/** The day, `YYYY-MM-DD` in UTC, of a commit time in epoch seconds. */
export const dayOfCommitTime = (epochSeconds: number) =>
  new Date(epochSeconds * 1000).toISOString().slice(0, 10);

/** The size of the published notes' text, in bytes. */
const publishedSize = (published: PublishedReleaseNotes) =>
  new TextEncoder().encode(publishedNotesText(published)).length;

/**
 * The published notes of a release of `version`: the notes of every
 * version up to it, newest first, each with the day `dayOf` gives it
 * (`null` when its tag is not found). The oldest are left out until at
 * most {@link publishedReleasesMax} remain and the text fits within
 * `macReleaseNotesMaxBytes`, which every reader holds to; one release
 * always fits. Refuses a version without notes, and a result the Schema
 * would refuse.
 */
export const publishedNotesOf = (
  version: string,
  notes: ReadonlyMap<string, ReleaseNotes>,
  dayOf: (version: string) => string | null,
): PublishedReleaseNotes => {
  checkNotesFor(version, notes);
  let releases: ReadonlyArray<PublishedRelease> = [...notes.entries()]
    .filter(([candidate]) => compareReleaseVersions(candidate, version) <= 0)
    .toSorted(([a], [b]) => compareReleaseVersions(b, a))
    .slice(0, publishedReleasesMax)
    .map(([candidate, { headline, changes, fixed }]) => ({
      version: candidate,
      date: dayOf(candidate),
      headline,
      changes,
      fixed,
    }));
  while (releases.length > 1 && publishedSize({ version: 1, releases }) > macReleaseNotesMaxBytes) {
    releases = releases.slice(0, -1);
  }
  const published = { version: 1 as const, releases };
  if (Option.isNone(Schema.decodeOption(PublishedReleaseNotes)(published))) {
    throw new ReleaseRefused(
      `The release notes up to ${version} would not read as ${macReleaseNotesFile}.`,
    );
  }
  return published;
};

/** The text of the published notes, as the release uploads it. */
export const publishedNotesText = (published: PublishedReleaseNotes) =>
  `${JSON.stringify(published, null, 2)}\n`;

/** Reads a published notes file a release wrote, refusing anything the Schema refuses. */
export const readPublishedNotes = (text: string, source: string): PublishedReleaseNotes => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ReleaseRefused(`${source} is not JSON, so it is not ${macReleaseNotesFile}.`);
  }
  const published = Schema.decodeUnknownOption(PublishedReleaseNotes)(parsed);
  if (Option.isNone(published)) {
    throw new ReleaseRefused(`${source} does not read as ${macReleaseNotesFile}.`);
  }
  return published.value;
};

/**
 * The upload that replaces the published notes with `notesFile`, read as
 * `published`, after checking that they are the notes of a release of
 * `version`: its own notes come first.
 */
export const releaseNotesUpload = (
  version: string,
  published: PublishedReleaseNotes,
  notesFile: string,
): Upload => {
  if (published.releases[0]?.version !== version) {
    throw new ReleaseRefused(
      `${notesFile} does not start with the notes of version ${version}, so it is not this release's ${macReleaseNotesFile}.`,
    );
  }
  return uploadOf({ name: macReleaseNotesFile, kind: "releaseNotes" }, notesFile);
};
