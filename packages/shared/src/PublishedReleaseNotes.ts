import { Schema } from "effect";
import { isReleaseVersion } from "./desktopDownloads.ts";
import { CalendarDate } from "./DesktopMembers.ts";
import {
  compareReleaseVersions,
  releaseBulletProblem,
  releaseBulletsMax,
  releaseHeadlineProblem,
} from "./releaseNotes.ts";

/**
 * `release-notes.json`, the release notes a release publishes beside the
 * update feed (`macReleaseNotesFile` in `desktopDownloads.ts`):
 * every version's notes up to the one released, newest first. The release
 * script writes it (`apps/desktop/scripts/release-notes.ts`), the server
 * shows it on the download pages, and the desktop app shows it in
 * Settings › Updates.
 *
 * It sits in the bucket, which is not trusted, so this Schema holds every
 * field to the limits the notes files are held to (`releaseNotes.ts`):
 * plain text of bounded length, at most 12 bullets per list and 200
 * releases, versions that are release versions, newest first, each once.
 * Whatever it holds is still shown only as text. Fields it does not name
 * are dropped, so a later release can add one without older readers
 * refusing the file.
 */

/** The most releases the published notes hold. */
export const publishedReleasesMax = 200;

const ReleaseVersion = Schema.String.check(
  Schema.makeFilter((value: string) =>
    isReleaseVersion(value) ? undefined : "Not a release version.",
  ),
);

const Headline = Schema.String.check(Schema.makeFilter(releaseHeadlineProblem));

const Bullet = Schema.String.check(Schema.makeFilter(releaseBulletProblem));

/** One version's notes, and the day it was released (`null` when not known). */
export const PublishedRelease = Schema.Struct({
  version: ReleaseVersion,
  date: Schema.NullOr(CalendarDate),
  headline: Headline,
  changes: Schema.Array(Bullet).check(Schema.isMinLength(1), Schema.isMaxLength(releaseBulletsMax)),
  fixed: Schema.Array(Bullet).check(Schema.isMaxLength(releaseBulletsMax)),
});

export type PublishedRelease = typeof PublishedRelease.Type;

/** Releases newest first, each version once, at most {@link publishedReleasesMax}. */
export const PublishedReleases = Schema.Array(PublishedRelease).check(
  Schema.isMaxLength(publishedReleasesMax),
  Schema.makeFilter((releases: ReadonlyArray<PublishedRelease>) =>
    releases.every(
      (release, index) =>
        index === 0 ||
        compareReleaseVersions(releases[index - 1]?.version ?? "", release.version) > 0,
    )
      ? undefined
      : "Releases must be newest first, each version once.",
  ),
);

/** The whole file: version 1 of its shape. */
export const PublishedReleaseNotes = Schema.Struct({
  version: Schema.Literal(1),
  releases: PublishedReleases,
});

export type PublishedReleaseNotes = typeof PublishedReleaseNotes.Type;

/** The file's text, as the server and the desktop app read it. */
export const PublishedReleaseNotesJson = Schema.fromJsonString(PublishedReleaseNotes);

/** Reads the file's text: the notes, or `None` for anything else. */
export const decodePublishedReleaseNotes = Schema.decodeUnknownOption(PublishedReleaseNotesJson);
