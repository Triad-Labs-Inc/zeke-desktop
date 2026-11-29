/**
 * The rules of a desktop release, as pure functions: which tag and version
 * may be released, what the public server's answers say is published,
 * which files a release uploads, and the update feed it publishes. The
 * files and their kinds are the catalogue in `@zeke/shared/desktopDownloads`.
 * The release workflows' scripts (`release-check.ts`, `release-feed.ts`,
 * `release-public.ts`) do the reading and writing around them;
 * `test/releaseRules.test.ts` tests them. See
 * `.github/workflows/release.yml`.
 *
 * Every refusal is a `ReleaseRefused` whose message is a sentence for the
 * person who started the release.
 */
import {
  downloadPagePath,
  isReleaseVersion,
  macBucketKeyOf,
  macChips,
  type MacFile,
  macFileKinds,
  macFileUrlOf,
  type MacFileKind,
  macFileOf,
  macReleaseFiles,
  macUpdateArchiveMaxBytes,
  macUpdateFeedFile,
  macVersionFileOf,
  macVersionFiles,
  releaseFileNamePrefix,
} from "@zeke/shared/desktopDownloads";
import { productionServerOrigin } from "@zeke/shared/serverOrigins";
import { Option, Schema } from "effect";
import semver from "semver";
import { parse, stringify } from "yaml";
import { installedAppName } from "../src/main/appIdentity.ts";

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
 * accepts any), with the sentence `refusal` writes about `than`.
 */
const checkHigherThan = (
  version: string,
  than: string | undefined,
  refusal: (than: string) => string,
) => {
  if (than !== undefined && !semver.gt(version, than)) {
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

/** A file's SHA-512 (base64, as electron-builder writes it) and size, measured on disk. */
export interface FileDigest {
  readonly sha512: string;
  readonly size: number;
}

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
 * alone. Each zip's hash and size must be what `measure` reads from its
 * file in `distFolder`, each zip at most `macUpdateArchiveMaxBytes` (an
 * installed app refuses a feed announcing a larger one), and every file
 * electron-builder lists must be one of this version's files.
 */
export const publishedFeedOf = (
  builderFeed: UpdateFeed,
  version: string,
  distFolder: string,
  measure: (file: string) => FileDigest,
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
  const archives = updateArchivesOf(version).map((archive): FeedFile => {
    const { name, file } = inDistFolder(archive, distFolder);
    const listed = builderFeed.files.find((feedFile) => feedFile.url === name);
    if (listed === undefined) {
      throw new ReleaseRefused(`electron-builder's feed does not list ${name}.`);
    }
    const measured = measure(file);
    if (listed.sha512 !== measured.sha512 || listed.size !== measured.size) {
      throw new ReleaseRefused(
        `${name} on disk is not the file electron-builder's feed describes (its SHA-512 or size differs).`,
      );
    }
    if (measured.size > macUpdateArchiveMaxBytes) {
      throw new ReleaseRefused(
        `${name} is ${measured.size} bytes, more than the ${macUpdateArchiveMaxBytes} an installed app accepts from a feed: every installed app would refuse this release.`,
      );
    }
    return { url: name, sha512: measured.sha512, size: measured.size };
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
const checkFeedOfVersion = (feed: UpdateFeed, version: string, source: string) => {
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

const uploadOf = ({ name, kind }: MacFile, file: string): Upload => ({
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

/**
 * Refuses a withdrawal to version `version`, whose copy of the feed the
 * bucket holds as `copy` (when one exists: the header of
 * `release-upload.sh`), unless the copy is exactly that version's feed,
 * the version is lower than the one the public feed names now
 * (`current`), and `bucket` holds no withdrawal marker for it: a
 * withdrawal goes back, and only to a version that was never marked. The
 * withdrawal then checks that the public address serves each archive the
 * copy names ({@link checkServedAsListed}) before it writes the markers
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

/**
 * Refuses unless `served`, what `url` served, is the file `listed` names:
 * its SHA-512 and size. A feed must never send installed apps to an
 * archive they would reject or cannot download.
 */
export const checkServedAsListed = (listed: FeedFile, served: FileDigest, url: string) => {
  if (served.sha512 !== listed.sha512 || served.size !== listed.size) {
    throw new ReleaseRefused(
      `${url} does not serve the file the feed names (its SHA-512 or size differs), so the feed is not put back.`,
    );
  }
};

/**
 * The headers of the last response in `text`, as `curl --dump-header`
 * writes them (one block per response, a status line first), names in
 * lower case, each with every value it was given.
 */
export const lastResponseHeadersOf = (text: string): ReadonlyMap<string, ReadonlyArray<string>> => {
  const blocks = text.split(/\r?\n\r?\n/).filter((block) => block.trim() !== "");
  const headers = new Map<string, Array<string>>();
  for (const line of (blocks.at(-1) ?? "").split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  return headers;
};

/**
 * The kinds of file every installed app cancels unless the response
 * declares its length and arrives unencoded (rule 2, `responseLimit` in
 * `src/main/updates/updateRules.ts`). A marker is asked for with `HEAD`,
 * which brings no body.
 */
const framedKinds: ReadonlySet<MacFileKind> = new Set(["feed", "updateArchive"]);

/**
 * Refuses unless the public address `url` answered, with `headers` (what
 * {@link lastResponseHeadersOf} read from a `GET` sending the
 * `accept-encoding` Chromium sends), as installed apps accept a feed or an
 * update archive: no `content-encoding` but `identity`, and one
 * `content-length` equal to `size`, the file's size. Every installed app
 * would cancel any other answer and never update. Any other file passes.
 */
export const checkServedFraming = (
  url: string,
  headers: ReadonlyMap<string, ReadonlyArray<string>>,
  size: number,
) => {
  const kind = macFileOf(url.slice(url.lastIndexOf("/") + 1))?.kind;
  if (kind === undefined || !framedKinds.has(kind)) return;
  const encodings = headers.get("content-encoding") ?? [];
  if (encodings.some((value) => value.toLowerCase() !== "identity")) {
    throw new ReleaseRefused(
      `${url} arrives with content-encoding ${encodings.join(", ")}: every installed app cancels a compressed answer and would never update.`,
    );
  }
  const lengths = headers.get("content-length") ?? [];
  if (lengths.length !== 1 || lengths[0] !== String(size)) {
    throw new ReleaseRefused(
      `${url} arrives with content-length ${lengths.join(", ") || "missing"}, not its size, ${size}: every installed app cancels an answer without its exact length and would never update.`,
    );
  }
};

/** Uploads as lines of tab-separated fields, for the shell scripts that run them. */
export const uploadLines = (uploads: ReadonlyArray<Upload>) =>
  uploads
    .map(({ key, file, contentType, publicUrl }) => [key, file, contentType, publicUrl].join("\t"))
    .join("\n");
