/**
 * The rules of a desktop release, as pure functions: which tag and version
 * may be released, what the public server's answers say is published,
 * which files a release uploads, the update feed it publishes, and whether
 * installed apps would install its update archives from that feed. The
 * withdrawal markers' rules are in `release-markers.ts`, and what the
 * server must serve in `release-served.ts`. The files and their kinds are
 * the catalogue in `@zeke/shared/desktopDownloads`. The release workflows'
 * scripts (`release-check.ts`, `release-feed.ts`, `release-public.ts`) do
 * the reading and writing around them; `test/releaseRules.test.ts` tests
 * them. See `.github/workflows/release.yml`.
 *
 * Every refusal is a `ReleaseRefused` whose message is a sentence for the
 * person who started the release.
 */
import {
  downloadPagePath,
  isReleaseVersion,
  macBucketKeyOf,
  macChips,
  type MacChip,
  type MacFile,
  macFileKinds,
  macFileUrlOf,
  macReleaseFiles,
  macUpdateFeedFile,
  macVersionFileOf,
  macVersionFiles,
  releaseFileNamePrefix,
} from "@zeke/shared/desktopDownloads";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";
import { Option, Schema } from "effect";
import semver from "semver";
import { parse, stringify } from "yaml";
import { appId, installedAppName } from "../src/main/appIdentity.ts";
import type { ArchiveDigest } from "../src/main/updates/updater.ts";
import {
  isAcceptable,
  isArchiveToHandOver,
  isNewerVersion,
  type MeasuredArchiveFacts,
  readAnnouncement,
} from "../src/main/updates/updateRules.ts";

export class ReleaseRefused extends Error {}

/** Refuses a version that is not plain `X.Y.Z` (`isReleaseVersion`); `source` says where it came from. */
export const checkReleaseVersion = (version: string, source: string) => {
  if (!isReleaseVersion(version)) {
    throw new ReleaseRefused(
      `${source}, ${version}, is not a plain X.Y.Z version: a release has no pre-release or build suffix.`,
    );
  }
};

/** The version a tag releases, or a refusal: the tag must be `v` + `version` in `package.json`. */
export const versionOfTag = (tag: string, packageVersion: string): string => {
  checkReleaseVersion(packageVersion, "The version in apps/desktop/package.json");
  if (tag !== `v${packageVersion}`) {
    throw new ReleaseRefused(
      `The tag ${tag} does not match apps/desktop/package.json, whose version is ${packageVersion}: tag the commit v${packageVersion}.`,
    );
  }
  return packageVersion;
};

/** The highest of `versions`, or `undefined` when there is none. */
const highestVersion = (versions: Iterable<string>): string | undefined => {
  let highest: string | undefined;
  for (const candidate of versions) {
    if (highest === undefined || semver.gt(candidate, highest)) highest = candidate;
  }
  return highest;
};

/**
 * Refuses a version that is not strictly higher than `than` (`undefined`
 * accepts any), with the sentence `refusal` writes about `than`. Higher as
 * installed apps judge it (`isNewerVersion`); both are release versions,
 * checked where they are read.
 */
const checkHigherThan = (
  version: string,
  than: string | undefined,
  refusal: (than: string) => string,
) => {
  if (than !== undefined && !isNewerVersion(version, than)) {
    throw new ReleaseRefused(refusal(than));
  }
};

/**
 * Refuses a version that is not strictly higher than the one the public
 * feed names (`undefined` when nothing is published yet). An installed app
 * never installs an older version, and a lower or equal one would replace
 * the feed for nothing.
 */
export const checkHigherThanPublished = (version: string, published: string | undefined) =>
  checkHigherThan(
    version,
    published,
    (than) =>
      `Version ${version} is not higher than ${than}, the version the public feed names. Raise the version in apps/desktop/package.json.`,
  );

/** The bucket's folder of the Mac files, which the key of each starts with. */
const macBucketFolder = macBucketKeyOf("");

/**
 * The prefix of the bucket's keys of every version's files, the
 * withdrawal markers among them, which a release and a withdrawal list.
 * The bucket's lock keeps every key under it for ever.
 */
export const versionedKeyPrefix = macBucketKeyOf(releaseFileNamePrefix);

/** What the bucket's keys under {@link versionedKeyPrefix} say about the versions. */
export interface BucketVersions {
  /** Every version with a file of the catalogue, a withdrawal marker included. */
  readonly held: ReadonlySet<string>;
  /** Every version with a withdrawal marker. */
  readonly withdrawn: ReadonlySet<string>;
}

/**
 * Reads `keys`, the bucket's keys under {@link versionedKeyPrefix}. A key
 * that is not a catalogue name ({@link macVersionFileOf}) is ignored: the
 * server serves no such file, so no app installed from it, and the lock
 * would keep it refusing every release for ever.
 */
export const bucketVersionsOf = (keys: ReadonlyArray<string>): BucketVersions => {
  const held = new Set<string>();
  const withdrawn = new Set<string>();
  for (const key of keys) {
    const found = key.startsWith(macBucketFolder)
      ? macVersionFileOf(key.slice(macBucketFolder.length))
      : undefined;
    if (found === undefined) continue;
    held.add(found.version);
    if (found.file.kind === "withdrawnMarker") withdrawn.add(found.version);
  }
  return { held, withdrawn };
};

/**
 * Refuses a version that is not strictly higher than every version the
 * bucket holds. A version has files there once it was released, partly
 * uploaded, or released and then withdrawn, and the bucket's lock keeps
 * them for ever (a marker's version is held too). A Mac that installed
 * a withdrawn version takes only a higher one, so a fix must be higher
 * than it, not merely higher than the version the feed names.
 */
export const checkHigherThanBucket = (version: string, bucket: BucketVersions) =>
  checkHigherThan(
    version,
    highestVersion(bucket.held),
    (than) =>
      `Version ${version} is not higher than ${than}, which has files in the releases bucket: it was released (perhaps then withdrawn) or partly uploaded, and a Mac that installed it takes only a higher version. Raise the version in apps/desktop/package.json above ${than}.`,
  );

/** The public address of the feed every installed app reads. */
export const publicFeedUrl = macFileUrlOf(macUpdateFeedFile);

/**
 * The public address of the download page. The server serves it exactly
 * where it has the releases bucket, so it tells a server with nothing
 * published from one without the download routes.
 */
export const publicDownloadPageUrl = `${productionServerOrigin}${downloadPagePath}`;

/**
 * The feed installed apps are served now, from what the server answered,
 * or `undefined` when nothing is published yet. A missing feed means that
 * only where the download page answers 200 (`downloadPageStatus`, asked
 * only when the feed answered 404): a deployment without the download
 * routes, or another stage, answers 404 to both.
 */
export const publishedFeedFrom = (
  feed: { readonly status: number; readonly text: string },
  downloadPageStatus: number | undefined,
): UpdateFeed | undefined => {
  if (feed.status === 200) {
    return readFeed(feed.text, publicFeedUrl);
  }
  if (feed.status !== 404) {
    throw new ReleaseRefused(
      `${publicFeedUrl} answered ${feed.status}, so the published version is unknown.`,
    );
  }
  if (downloadPageStatus === 200) {
    return undefined;
  }
  if (downloadPageStatus === 404) {
    throw new ReleaseRefused(
      `${publicDownloadPageUrl} answered 404: production's download routes are not deployed, so nothing can be published. Deploy production first.`,
    );
  }
  throw new ReleaseRefused(
    `${publicFeedUrl} answered 404 and ${publicDownloadPageUrl} answered ${String(downloadPageStatus)}, so the published version is unknown.`,
  );
};

/** One file of an update feed, with the fields electron-updater reads from it. */
const FeedFile = Schema.Struct({
  url: Schema.String,
  sha512: Schema.String,
  size: Schema.Int,
});

const UpdateFeed = Schema.Struct({
  version: Schema.String,
  files: Schema.Array(FeedFile),
  releaseDate: Schema.String,
});

export type FeedFile = typeof FeedFile.Type;
export type UpdateFeed = typeof UpdateFeed.Type;

/** Whether `digest`, a measured file, has the SHA-512 and size `listed` states. */
export const isListedDigest = (listed: FeedFile, digest: ArchiveDigest): boolean =>
  listed.sha512 === digest.sha512 && listed.size === digest.size;

/** The update archives of a version: the files a feed lists. */
const updateArchivesOf = (version: string) =>
  macVersionFiles(version).filter((file) => file.kind === "updateArchive");

/**
 * The top-level fields an update feed may have. `path` and `sha512` repeat
 * the first file for old updaters; electron-updater reads them only when
 * `files` is empty (`getFileList` in its `providers/Provider.js`), so the
 * published feed leaves them out. Any other field, such as
 * `stagingPercentage` or `minimumSystemVersion`, changes what installed
 * apps do: a feed that has one is refused rather than published without it.
 */
const feedFields = new Set(["version", "files", "path", "sha512", "releaseDate"]);

/** Reads an update feed's YAML, refusing one that is not a feed the release understands. */
export const readFeed = (text: string, source: string): UpdateFeed => {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    throw new ReleaseRefused(`${source} is not valid YAML.`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ReleaseRefused(`${source} is not an update feed.`);
  }
  const unknownFields = Object.keys(parsed).filter((field) => !feedFields.has(field));
  if (unknownFields.length > 0) {
    throw new ReleaseRefused(
      `${source} has fields the release does not know: ${unknownFields.join(", ")}.`,
    );
  }
  const feed = Schema.decodeUnknownOption(UpdateFeed)(parsed);
  if (Option.isNone(feed)) {
    throw new ReleaseRefused(
      `${source} lacks a version, a release date, or files with a url, a sha512 and a size.`,
    );
  }
  if (!isReleaseVersion(feed.value.version)) {
    throw new ReleaseRefused(
      `${source} names ${feed.value.version}, which is not a plain X.Y.Z release version.`,
    );
  }
  return feed.value;
};

/** A DMG or an update archive of a release, and where the build wrote it. */
export interface ReleaseBinary extends MacFile {
  readonly file: string;
}

/** Where the build wrote a file of a version: every one of them sits in `distFolder` itself. */
const inDistFolder = (file: MacFile, distFolder: string): ReleaseBinary => ({
  ...file,
  file: `${distFolder}/${file.name}`,
});

/** The files the release of a version uploads from its build, the DMGs and the update archives, in `distFolder`. */
export const releaseBinaries = (
  version: string,
  distFolder: string,
): ReadonlyArray<ReleaseBinary> =>
  macVersionFiles(version)
    .filter((file) => macFileKinds[file.kind].built)
    .map((file) => inDistFolder(file, distFolder));

/** The folder name of the app, as electron-builder names it after `installedAppName`. */
export const appBundleName = `${installedAppName}.app`;

/**
 * The app electron-builder built for each chip in `distFolder`: x64's in
 * `mac/`, any other chip's in `mac-<chip>/`.
 */
export const builtApps = (distFolder: string) =>
  macChips.map((chip) => ({
    chip,
    file: `${distFolder}/${chip === "x64" ? "mac" : `mac-${chip}`}/${appBundleName}`,
  }));

/**
 * The feed the release publishes, made from the one electron-builder wrote
 * beside the build. electron-builder lists the DMGs too, but notarising
 * and stapling a DMG after the build changes its bytes, and an installed
 * app updates only from a zip, so the published feed lists the two zips
 * alone. Each zip's hash and size must be `measured`, what `measureArchive`
 * (`src/main/updates/updateArchive.ts`) read from each chip's zip on
 * disk, and every file electron-builder lists must be one of this
 * version's files. Whether installed apps accept the feed (a zip's size
 * among the rest) is `checkArchiveForApps`, which the release workflow
 * runs on this feed before any upload.
 */
export const publishedFeedOf = (
  builderFeed: UpdateFeed,
  version: string,
  measured: Readonly<Record<MacChip, ArchiveDigest>>,
): UpdateFeed => {
  if (builderFeed.version !== version) {
    throw new ReleaseRefused(
      `electron-builder's feed names version ${builderFeed.version}, not ${version}.`,
    );
  }
  const expectedNames = new Set(macVersionFiles(version).map((file) => file.name));
  for (const file of builderFeed.files) {
    if (!expectedNames.has(file.url)) {
      throw new ReleaseRefused(
        `electron-builder's feed lists ${file.url}, which is not a file name of version ${version}.`,
      );
    }
  }
  const archives = macChips.map((chip): FeedFile => {
    const name = macReleaseFiles.updateArchive(version, chip);
    const listed = builderFeed.files.find((feedFile) => feedFile.url === name);
    if (listed === undefined) {
      throw new ReleaseRefused(`electron-builder's feed does not list ${name}.`);
    }
    const digest = measured[chip];
    if (!isListedDigest(listed, digest)) {
      throw new ReleaseRefused(
        `${name} on disk is not the file electron-builder's feed describes (its SHA-512 or size differs).`,
      );
    }
    return { url: name, sha512: digest.sha512, size: digest.size };
  });
  return { version, files: archives, releaseDate: builderFeed.releaseDate };
};

/**
 * The feed as YAML. YAML 1.1 quotes the release date, so electron-updater's
 * parser (js-yaml) reads it as text, as in electron-builder's own feed.
 */
export const feedText = (feed: UpdateFeed) => stringify(feed, { version: "1.1" });

/**
 * Refuses a published feed that is not exactly version `version`'s: its
 * version and its two update archives, nothing else.
 */
export const checkFeedOfVersion = (feed: UpdateFeed, version: string, source: string) => {
  const expected = updateArchivesOf(version)
    .map((file) => file.name)
    .toSorted();
  const listed = feed.files.map((file) => file.url).toSorted();
  if (feed.version !== version || listed.join("\n") !== expected.join("\n")) {
    throw new ReleaseRefused(
      `${source} is not the feed of version ${version}: it names version ${feed.version} and the files ${listed.join(", ")}.`,
    );
  }
};

/**
 * A version below every release, as an installed app's running version
 * when the feed is judged as such an app judges it.
 */
const lowestVersion = "0.0.0";

/**
 * Refuses unless every installed app on `chip` would install `archive`, an
 * update archive of version `version`, from `feed`, the feed the release is
 * about to publish: the app's own rules (`src/main/updates/updateRules.ts`)
 * decide, not a copy of them. The feed must be one an app on an older
 * version downloads from (rules 1 and 2, `isAcceptable`), and the archive
 * one it hands to Squirrel.Mac (rules 3 and 5, `isArchiveToHandOver`): the
 * SHA-512 and size the feed states, its entries and expanded size within
 * the ceilings, exactly the app, its `Info.plist` naming this version and
 * the bundle id, its executable built for `chip`.
 */
export const checkArchiveForApps = (
  version: string,
  feed: UpdateFeed,
  archive: MeasuredArchiveFacts,
  chip: MacChip,
) => {
  checkFeedOfVersion(feed, version, "The feed to publish");
  const announcement = readAnnouncement(feed);
  if (announcement === undefined || !isAcceptable(announcement, lowestVersion)) {
    throw new ReleaseRefused(
      `Installed apps would refuse the feed of version ${version} (rules 1 and 2 of src/main/updates/updateRules.ts), so it is not published.`,
    );
  }
  const app = { appName: installedAppName, appId, startableChips: [chip] };
  if (!isArchiveToHandOver(announcement, archive, app)) {
    throw new ReleaseRefused(
      `Every installed app on ${chip} would refuse ${archive.fileName} from the feed of version ${version} (rules 3 and 5 of src/main/updates/updateRules.ts: its SHA-512 or size, its entries, its Info.plist or its executable's chip), so nothing is published.`,
    );
  }
};

/**
 * One object a release or a withdrawal writes to the bucket, and
 * `publicUrl`, where it is read back from to check what was published.
 * Whether it is written only if absent or replaces is the shell script's
 * choice: every file of a version only if absent, the feed replaced.
 */
export interface Upload {
  readonly key: string;
  readonly file: string;
  readonly contentType: string;
  readonly publicUrl: string;
}

/** The upload of the catalogue's file `name`, of kind `kind`, from `file`. */
export const uploadOf = ({ name, kind }: MacFile, file: string): Upload => ({
  key: macBucketKeyOf(name),
  file,
  contentType: macFileKinds[kind].contentType,
  publicUrl: macFileUrlOf(name),
});

/**
 * The upload that puts `feedFile`, read as `feed`, in place as the feed
 * every installed app reads, after checking that it is exactly version
 * `version`'s feed: the release's own, or the copy a withdrawal puts back.
 */
export const feedUpload = (version: string, feed: UpdateFeed, feedFile: string): Upload => {
  checkFeedOfVersion(feed, version, feedFile);
  return uploadOf({ name: macUpdateFeedFile, kind: "feed" }, feedFile);
};

/** The DMGs and update archives of version `version` a release uploads from `distFolder`, each only if absent. */
export const binaryUploads = (version: string, distFolder: string): ReadonlyArray<Upload> =>
  releaseBinaries(version, distFolder).map((binary) => uploadOf(binary, binary.file));

/**
 * The upload that saves `live`, the feed a release is about to replace,
 * read from `liveFile`, as its version's copy, only if absent (why: the
 * header of `release-upload.sh`). Refuses a live feed that is not exactly
 * its version's own.
 */
export const outgoingFeedCopyUpload = (live: UpdateFeed, liveFile: string): Upload => {
  checkFeedOfVersion(live, live.version, publicFeedUrl);
  return uploadOf({ name: macReleaseFiles.feedCopy(live.version), kind: "feedCopy" }, liveFile);
};

/** The bucket's key of version `version`'s copy of the feed, which a withdrawal puts back. */
export const feedCopyKeyOf = (version: string) => {
  checkReleaseVersion(version, "The version to go back to");
  return macBucketKeyOf(macReleaseFiles.feedCopy(version));
};

/** Uploads as lines of tab-separated fields, for the shell scripts that run them. */
export const uploadLines = (uploads: ReadonlyArray<Upload>) =>
  uploads
    .map(({ key, file, contentType, publicUrl }) => [key, file, contentType, publicUrl].join("\t"))
    .join("\n");
