/**
 * The rules of withdrawal markers (what one is:
 * `macReleaseFiles.withdrawnMarker` in `@zeke/shared/desktopDownloads`),
 * as pure functions: which a release, a go-back and a mark write, and
 * which version a go-back may return to. `release-feed.ts` runs them;
 * `test/releaseMarkers.test.ts` tests them.
 */
import { macBucketKeyOf, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import semver from "semver";
import {
  type BucketVersions,
  checkFeedOfVersion,
  checkReleaseVersion,
  ReleaseRefused,
  type Upload,
  type UpdateFeed,
  uploadOf,
} from "./release-rules.ts";

/**
 * Refuses a withdrawal to version `version`, whose copy of the feed the
 * bucket holds as `copy` (when one exists: the header of
 * `release-upload.sh`), unless the copy is exactly that version's feed,
 * the version is lower than the one the public feed names now
 * (`current`), and `bucket` holds no withdrawal marker for it: a
 * withdrawal goes back, and only to a version that was never marked. The
 * withdrawal then checks that the public address serves each archive the
 * copy names (`checkServedResponse` and `checkServedAsListed` in `release-served.ts`) before it writes the markers
 * ({@link withdrawalMarkers}) and puts the copy back.
 */
export const checkWithdrawal = (
  version: string,
  copy: UpdateFeed,
  current: UpdateFeed,
  bucket: BucketVersions,
) => {
  checkFeedOfVersion(copy, version, `The bucket's ${macReleaseFiles.feedCopy(version)}`);
  if (!semver.lt(version, current.version)) {
    throw new ReleaseRefused(
      `Version ${version} is not lower than ${current.version}, the version the public feed names now: a withdrawal goes back to an earlier version.`,
    );
  }
  if (bucket.withdrawn.has(version)) {
    throw new ReleaseRefused(
      `Version ${version} was withdrawn, or skipped over by a withdrawal or a release, before (the bucket holds ${macBucketKeyOf(macReleaseFiles.withdrawnMarker(version))}), so it is never offered again. Go back to a version that was live and never withdrawn, or release a fix.`,
    );
  }
};

/**
 * The withdrawal markers (`macReleaseFiles.withdrawnMarker`), each to be
 * written from `markerFile` only if absent, of every version of
 * `candidates` that `marks` accepts and the bucket holds no marker for,
 * lowest first.
 */
const markerUploads = (
  candidates: Iterable<string>,
  marks: (version: string) => boolean,
  bucket: BucketVersions,
  markerFile: string,
): ReadonlyArray<Upload> =>
  [...new Set(candidates)]
    .filter((candidate) => marks(candidate) && !bucket.withdrawn.has(candidate))
    .toSorted(semver.compare)
    .map((candidate) =>
      uploadOf(
        { name: macReleaseFiles.withdrawnMarker(candidate), kind: "withdrawnMarker" },
        markerFile,
      ),
    );

/**
 * The markers a withdrawal from `current` back to version `version` writes
 * before it replaces the feed: one for every version above `version` up to
 * the live one that the bucket holds, the live version always included.
 * Each of them may have a copy of its feed, or get one (a release that
 * replaced it, or a run that stopped after saving the live feed's copy),
 * so without its marker a later withdrawal could offer it again
 * ({@link checkWithdrawal}).
 */
export const withdrawalMarkers = (
  version: string,
  current: UpdateFeed,
  bucket: BucketVersions,
  markerFile: string,
): ReadonlyArray<Upload> =>
  markerUploads(
    [...bucket.held, current.version],
    (candidate) => semver.gt(candidate, version) && semver.lte(candidate, current.version),
    bucket,
    markerFile,
  );

/**
 * The markers the release of version `version` writes before it replaces
 * `live`, the feed installed apps are served now (`undefined` when none
 * is): one for every version the bucket holds above the live one and
 * below `version`. Such a version's files were uploaded by a release run
 * that stopped before replacing the feed, so it never went live: the feed
 * moves forward only to a release, and back only by a withdrawal, which
 * marks every version above the one it goes back to. Without its marker,
 * someone who can write the feed could announce it to every Mac still on
 * an older version.
 *
 * With no feed published, it marks nothing. A missing feed need not mean
 * a first release: an operator may have removed the feed to pause
 * updates, and marking every held version then would leave no version a
 * withdrawal could go back to. Nothing is lost by leaving them: the
 * release is higher than every version the bucket holds
 * ({@link checkHigherThanBucket}), and an app takes only a version higher
 * than its own, so no app that runs this release or a later one can ever
 * be offered them. A version whose release a maintainer stopped on
 * purpose is marked at once instead ({@link markerOfOneVersion}); with no
 * feed published, that is the only way it is marked.
 */
export const leaptOverMarkers = (
  version: string,
  live: UpdateFeed | undefined,
  bucket: BucketVersions,
  markerFile: string,
): ReadonlyArray<Upload> =>
  live === undefined
    ? []
    : markerUploads(
        bucket.held,
        (candidate) => semver.gt(candidate, live.version) && semver.lt(candidate, version),
        bucket,
        markerFile,
      );

/**
 * The marker that withdraws version `version` on its own, without
 * touching the feed: for a release a maintainer stopped on purpose after
 * its files were uploaded, which would otherwise wait unmarked until a
 * later release leaps over it ({@link leaptOverMarkers}), and for an
 * emergency, a version the feed names that must stop at once (someone
 * with the upload token announced a stopped build). It never reads the
 * feed, which that same token can rewrite: installed apps ask for the
 * marker before every download and at Restart, so they refuse the version
 * whatever the feed says. Refuses a version the bucket holds no file of.
 * Empty when the version is marked already.
 */
export const markerOfOneVersion = (
  version: string,
  bucket: BucketVersions,
  markerFile: string,
): ReadonlyArray<Upload> => {
  checkReleaseVersion(version, "The version to mark");
  if (!bucket.held.has(version)) {
    throw new ReleaseRefused(
      `The releases bucket holds no file of version ${version}, so there is nothing to mark.`,
    );
  }
  return markerUploads([version], () => true, bucket, markerFile);
};

/**
 * What to tell the person who marked version `version` when `live`, the
 * feed the public address serves (`undefined` when none is), names it:
 * installed apps refuse it once it is marked, but the feed keeps naming
 * it until a go-back or a new release repairs it. `undefined` when the feed names
 * another version or none.
 */
export const markedLiveNotice = (
  version: string,
  live: UpdateFeed | undefined,
): string | undefined =>
  live?.version === version
    ? `The public feed names version ${version}. Once its marker is written, installed apps refuse it, but nobody is offered any update until the feed is repaired: go back to an earlier version with the go-back action, or release a fix.`
    : undefined;
