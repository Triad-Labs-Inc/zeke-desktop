/**
 * The rules of a desktop release, as pure functions: which tag and version
 * may be released, which files a release uploads and in what order, and
 * the update feed it publishes. The release workflows' scripts
 * (`release-check.ts`, `release-feed.ts`) do the reading and writing
 * around them; `test/releaseRules.test.ts` tests them. See
 * `.github/workflows/release.yml`.
 *
 * Every refusal is a `ReleaseRefused` whose message is a sentence for the
 * person who started the release.
 */
import {
  macChips,
  macReleaseFiles,
  macUpdateFeedFile,
  macUpdateFeedUrl,
} from "@zeke/shared/desktopDownloads";
import { Option, Schema } from "effect";
import semver from "semver";
import { parse, stringify } from "yaml";

export class ReleaseRefused extends Error {}

/**
 * A released version: plain `X.Y.Z`. The server would serve a pre-release
 * too, but electron-updater offers a pre-release only to an app that runs
 * one, so a release never has a suffix.
 */
const plainVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/** Refuses a version that is not plain `X.Y.Z`; `source` says where it came from. */
export const checkPlainVersion = (version: string, source: string) => {
  if (!plainVersion.test(version)) {
    throw new ReleaseRefused(
      `${source}, ${version}, is not a plain X.Y.Z version: a release has no pre-release or build suffix.`,
    );
  }
};

/** The version a tag releases, or a refusal: the tag must be `v` + `version` in `package.json`. */
export const versionOfTag = (tag: string, packageVersion: string): string => {
  checkPlainVersion(packageVersion, "The version in apps/desktop/package.json");
  if (tag !== `v${packageVersion}`) {
    throw new ReleaseRefused(
      `The tag ${tag} does not match apps/desktop/package.json, whose version is ${packageVersion}: tag the commit v${packageVersion}.`,
    );
  }
  return packageVersion;
};

/**
 * Refuses a version that is not strictly higher than the one the public
 * feed names (`undefined` when nothing is published yet). An installed app
 * never installs an older version, and a lower or equal one would replace
 * the feed for nothing.
 */
export const checkHigherThanPublished = (version: string, published: string | undefined) => {
  if (published !== undefined && !semver.gt(version, published)) {
    throw new ReleaseRefused(
      `Version ${version} is not higher than ${published}, the version the public feed names. Raise the version in apps/desktop/package.json.`,
    );
  }
};

/** Every file a version publishes under its own name, as `macReleaseFiles` names them. */
export const releaseFileNames = (version: string): ReadonlyArray<string> => [
  ...macChips.map((chip) => macReleaseFiles.diskImage(version, chip)),
  ...macChips.map((chip) => macReleaseFiles.updateArchive(version, chip)),
  macReleaseFiles.feedCopy(version),
];

/** The public address of a published file: the server serves the bucket's `mac/` folder there. */
export const publicUrlOf = (name: string) => `${macUpdateFeedUrl}/${name}`;

/** The public address of the feed every installed app reads. */
export const publicFeedUrl = publicUrlOf(macUpdateFeedFile);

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
  if (semver.valid(feed.value.version) === null) {
    throw new ReleaseRefused(`${source} names ${feed.value.version}, which is not a version.`);
  }
  return feed.value;
};

/** A file's SHA-512 (base64, as electron-builder writes it) and size, measured on disk. */
export interface FileDigest {
  readonly sha512: string;
  readonly size: number;
}

/**
 * The feed the release publishes, made from the one electron-builder wrote
 * beside the build. electron-builder lists the DMGs too, but notarising
 * and stapling a DMG after the build changes its bytes, and an installed
 * app updates only from a zip, so the published feed lists the two zips
 * alone. Each zip's hash and size must be what was measured on disk, and
 * every file electron-builder lists must have a name `macReleaseFiles`
 * gives this version.
 */
export const publishedFeedOf = (
  builderFeed: UpdateFeed,
  version: string,
  measuredArchives: ReadonlyMap<string, FileDigest>,
): UpdateFeed => {
  if (builderFeed.version !== version) {
    throw new ReleaseRefused(
      `electron-builder's feed names version ${builderFeed.version}, not ${version}.`,
    );
  }
  const expectedNames = new Set(releaseFileNames(version));
  for (const file of builderFeed.files) {
    if (!expectedNames.has(file.url)) {
      throw new ReleaseRefused(
        `electron-builder's feed lists ${file.url}, which is not a file name of version ${version}.`,
      );
    }
  }
  const archives = macChips.map((chip): FeedFile => {
    const name = macReleaseFiles.updateArchive(version, chip);
    const listed = builderFeed.files.find((file) => file.url === name);
    if (listed === undefined) {
      throw new ReleaseRefused(`electron-builder's feed does not list ${name}.`);
    }
    const measured = measuredArchives.get(name);
    if (measured === undefined) {
      throw new ReleaseRefused(`${name} was not measured.`);
    }
    if (listed.sha512 !== measured.sha512 || listed.size !== measured.size) {
      throw new ReleaseRefused(
        `${name} on disk is not the file electron-builder's feed describes (its SHA-512 or size differs).`,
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
  const expected = macChips.map((chip) => macReleaseFiles.updateArchive(version, chip)).toSorted();
  const listed = feed.files.map((file) => file.url).toSorted();
  if (feed.version !== version || listed.join("\n") !== expected.join("\n")) {
    throw new ReleaseRefused(
      `${source} is not the feed of version ${version}: it names version ${feed.version} and the files ${listed.join(", ")}.`,
    );
  }
};

/**
 * One object a release writes to the bucket. `new` objects are written
 * only if absent; `replace` overwrites (only the feed every app reads).
 * `publicUrl` is where it is read back from to check what was published.
 */
export interface Upload {
  readonly mode: "new" | "replace";
  readonly key: string;
  readonly file: string;
  readonly contentType: string;
  readonly publicUrl: string;
}

/**
 * The bucket's key of a published file. The server reads `mac/<name>`
 * (`bucketKeyOf` in apps/server/src/downloads/downloadFiles.ts).
 */
const bucketKeyOf = (name: string) => `mac/${name}`;

/**
 * The types the bucket stores. The server answers with its own types
 * (`downloadFiles.ts`); these keep the objects right when read otherwise.
 */
const contentTypes = {
  diskImage: "application/x-apple-diskimage",
  updateArchive: "application/zip",
  feed: "text/yaml; charset=utf-8",
};

/** The upload that puts `feedFile` in place as the feed every installed app reads. */
const feedUpload = (feedFile: string): Upload => ({
  mode: "replace",
  key: bucketKeyOf(macUpdateFeedFile),
  file: feedFile,
  contentType: contentTypes.feed,
  publicUrl: publicFeedUrl,
});

/** The upload of a versioned file, written only if absent. */
const newFileUpload = (name: string, file: string, contentType: string): Upload => ({
  mode: "new",
  key: bucketKeyOf(name),
  file,
  contentType,
  publicUrl: publicUrlOf(name),
});

/** A DMG or an update archive of a release, and where the build wrote it. */
export interface ReleaseBinary {
  readonly kind: "diskImage" | "updateArchive";
  readonly name: string;
  readonly file: string;
}

/** The DMGs and the update archives of a version, in `distFolder`. */
export const releaseBinaries = (
  version: string,
  distFolder: string,
): ReadonlyArray<ReleaseBinary> =>
  (["diskImage", "updateArchive"] as const).flatMap((kind) =>
    macChips.map((chip) => {
      const name = macReleaseFiles[kind](version, chip);
      return { kind, name, file: `${distFolder}/${name}` };
    }),
  );

/**
 * What a release uploads, in order. Every versioned file comes first and
 * is written only if absent; the feed that every installed app reads comes
 * last, so a run that stops halfway leaves installed apps offered the
 * previous version, never a version whose files are missing.
 */
export const releaseUploads = (
  version: string,
  distFolder: string,
  publishedFeedFile: string,
): ReadonlyArray<Upload> => [
  ...releaseBinaries(version, distFolder).map(({ kind, name, file }) =>
    newFileUpload(name, file, contentTypes[kind]),
  ),
  newFileUpload(macReleaseFiles.feedCopy(version), publishedFeedFile, contentTypes.feed),
  feedUpload(publishedFeedFile),
];

/** The bucket's key of version `version`'s copy of the feed, which a withdrawal puts back. */
export const feedCopyKeyOf = (version: string) => {
  checkPlainVersion(version, "The version to go back to");
  return bucketKeyOf(macReleaseFiles.feedCopy(version));
};

/**
 * What a withdrawal uploads: version `version`'s copy of the feed, read
 * from the bucket into `copyFile`, put back as the feed. Refused unless the
 * copy is exactly that version's feed and the version is lower than the
 * one the public feed names now: a withdrawal goes back, and putting a
 * higher version's feed back would offer a release that was withdrawn.
 */
export const withdrawalUploads = (
  version: string,
  copy: UpdateFeed,
  copyFile: string,
  current: UpdateFeed,
): ReadonlyArray<Upload> => {
  checkFeedOfVersion(copy, version, `The bucket's ${macReleaseFiles.feedCopy(version)}`);
  if (!semver.lt(version, current.version)) {
    throw new ReleaseRefused(
      `Version ${version} is not lower than ${current.version}, the version the public feed names now: a withdrawal goes back to an earlier version.`,
    );
  }
  return [feedUpload(copyFile)];
};

/** Uploads as lines of tab-separated fields, for the shell scripts that run them. */
export const uploadLines = (uploads: ReadonlyArray<Upload>) =>
  uploads
    .map(({ mode, key, file, contentType, publicUrl }) =>
      [mode, key, file, contentType, publicUrl].join("\t"),
    )
    .join("\n");
