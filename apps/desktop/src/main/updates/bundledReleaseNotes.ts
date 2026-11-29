/// <reference types="vite/types/importMeta.d.ts" />
import { isReleaseVersion } from "@zeke/shared/desktopDownloads";
import type { PublishedRelease } from "@zeke/shared/PublishedReleaseNotes";
import { compareReleaseVersions, parseReleaseNotes } from "@zeke/shared/releaseNotes";

/**
 * The release notes bundled with this build: every `release-notes/*.md`
 * at the repository root, read into the main process's bundle at build
 * time by Vite's `import.meta.glob` (as text, `?raw`), so the installed
 * app needs neither the repository nor the network to show the notes of
 * the version it runs. Vitest reads them the same way.
 */
const notesFiles = import.meta.glob<true, "?raw", string>("../../../../../release-notes/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

/**
 * The releases that `files` (by path, as `import.meta.glob` names them)
 * hold, up to `runningVersion`, newest first, without a day. A file whose
 * name is not `<release version>.md` or whose text does not read is left
 * out: the release scripts refuse a release with such a file.
 */
export const releasesFromNotesFiles = (
  files: Readonly<Record<string, string>>,
  runningVersion: string,
): ReadonlyArray<PublishedRelease> => {
  if (!isReleaseVersion(runningVersion)) {
    return [];
  }
  return Object.entries(files)
    .flatMap(([filePath, text]): ReadonlyArray<PublishedRelease> => {
      const version = /([^/]+)\.md$/.exec(filePath)?.[1] ?? "";
      const reading = parseReleaseNotes(text);
      if (
        !isReleaseVersion(version) ||
        compareReleaseVersions(version, runningVersion) > 0 ||
        !reading.ok
      ) {
        return [];
      }
      return [{ version, date: null, ...reading.notes }];
    })
    .toSorted((a, b) => compareReleaseVersions(b.version, a.version));
};

/** The releases bundled with this build, up to `runningVersion`, newest first. */
export const bundledReleasesUpTo = (runningVersion: string) =>
  releasesFromNotesFiles(notesFiles, runningVersion);
