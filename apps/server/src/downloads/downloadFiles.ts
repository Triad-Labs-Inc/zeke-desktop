import { macChips, macReleaseFiles, macUpdateFeedFile } from "@zeke/shared";

/**
 * Which file names `/download/mac/<name>` serves, and how each kind is
 * served. The names come from `macReleaseFiles` in `@zeke/shared`, the one
 * place they are written: this file only recognises them.
 */

/**
 * A version as the release names it: strict semantic versioning, with an
 * optional pre-release (`1.2.0`, `1.2.0-beta.1`) and no build metadata.
 * Nothing else can reach the bucket or the download page.
 */
const versionPattern =
  "(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";

const exactVersion = new RegExp(`^${versionPattern}$`);

/** The feed's top-level `version:` line, its value optionally quoted. */
const feedVersionLine = new RegExp(`^version: *(["']?)(${versionPattern})\\1 *$`, "m");

/** How one kind of file is served. */
export interface DownloadFileKind {
  readonly contentType: string;
  /**
   * Whether the file never changes once published. The bucket's lock keeps
   * every versioned file as it was uploaded (`releasesBucket.ts`), so caches
   * may keep it for ever and a byte range of it means the same bytes on
   * every request. The feed is replaced by each release, so no cache may keep
   * it: a stale feed would keep offering a withdrawn release.
   */
  readonly immutable: boolean;
  /** Whether a browser saves it as a file rather than showing it. */
  readonly attachment: boolean;
}

const yamlType = "text/yaml; charset=utf-8";

const feed: DownloadFileKind = { contentType: yamlType, immutable: false, attachment: false };
const feedCopy: DownloadFileKind = { contentType: yamlType, immutable: true, attachment: false };
const diskImage: DownloadFileKind = {
  contentType: "application/x-apple-diskimage",
  immutable: true,
  attachment: true,
};
const updateArchive: DownloadFileKind = {
  contentType: "application/zip",
  immutable: true,
  attachment: true,
};

/**
 * A versioned name split around its version: `macReleaseFiles` called with
 * a placeholder that no name can contain gives the text before and after it.
 */
interface VersionedName {
  readonly before: string;
  readonly after: string;
  readonly kind: DownloadFileKind;
}

const versionPlaceholder = "\u0000";

const splitAroundVersion = (name: string, kind: DownloadFileKind): VersionedName => {
  const [before = "", after = ""] = name.split(versionPlaceholder);
  return { before, after, kind };
};

const versionedNames: ReadonlyArray<VersionedName> = [
  ...macChips.map((chip) =>
    splitAroundVersion(macReleaseFiles.diskImage(versionPlaceholder, chip), diskImage),
  ),
  ...macChips.map((chip) =>
    splitAroundVersion(macReleaseFiles.updateArchive(versionPlaceholder, chip), updateArchive),
  ),
  splitAroundVersion(macReleaseFiles.feedCopy(versionPlaceholder), feedCopy),
];

/**
 * The text every versioned name starts with, and the feed's name does not.
 * The bucket's lock covers the keys that start with it.
 */
export const versionedNamePrefix = "Zeke-";

/**
 * The kind of a file name the Mac downloads serve, or `undefined` for any
 * other name. Only the feed and the names `macReleaseFiles` gives for a
 * version are accepted; a version is {@link versionPattern}, so a name with
 * `/`, `%`, `..` or anything else outside it never reaches the bucket.
 */
export const downloadFileKindOf = (name: string): DownloadFileKind | undefined => {
  if (name === macUpdateFeedFile) {
    return feed;
  }
  const match = versionedNames.find(
    ({ before, after }) =>
      name.length > before.length + after.length &&
      name.startsWith(before) &&
      name.endsWith(after) &&
      exactVersion.test(name.slice(before.length, name.length - after.length)),
  );
  return match?.kind;
};

/** The bucket's key of a Mac download: every Mac file sits under `mac/`. */
export const bucketKeyOf = (name: string) => `mac/${name}`;

/**
 * The version a feed names on its top-level `version:` line, or `undefined`
 * when it names none, or one that is not {@link versionPattern}. The feed is
 * electron-builder's YAML, but this one line is all the page needs, so it is
 * read without a YAML parser.
 */
export const versionOfFeed = (feedText: string): string | undefined =>
  feedVersionLine.exec(feedText)?.[2];
