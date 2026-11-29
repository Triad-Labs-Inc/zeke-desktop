import { productionServerOrigin } from "./serverOrigins.ts";

/**
 * Where the desktop app is downloaded from, where an installed app looks
 * for its updates, and the catalogue of the files a release publishes. The
 * server serves these paths and names, the packager writes the update
 * address into every release build, the release job uploads files under
 * these names, and the app accepts an update only from this address: they
 * all read it here.
 *
 * This file imports only `serverOrigins.ts`, which imports nothing, so the
 * desktop main process, the packager settings and a browser script can use
 * it without pulling in Effect.
 */

/** The page a person downloads the app from. */
export const downloadPagePath = "/download";

/** The folder the Mac app's files are served under: the DMGs, the update archives and the feed. */
export const macDownloadsPath = `${downloadPagePath}/mac`;

/**
 * The address an installed Mac app asks for updates.
 *
 * NEVER CHANGE THIS. It is written into every app that was ever installed,
 * and an installed app can only learn of a newer version by asking here: an
 * app built with another address than the one the server serves never
 * updates again, and has to be replaced by hand.
 */
export const macUpdateFeedUrl = `${productionServerOrigin}${macDownloadsPath}`;

/**
 * The file under {@link macUpdateFeedUrl} that names the newest version and
 * its archives. electron-updater asks for exactly this name on macOS.
 */
export const macUpdateFeedFile = "latest-mac.yml";

/** The Mac chips the app is built for, as electron-builder names them. */
export const macChips = ["arm64", "x64"] as const;

export type MacChip = (typeof macChips)[number];

const releaseVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/**
 * Whether `text` is a version a release can have: plain `X.Y.Z`, without
 * leading zeros, a pre-release or build metadata. electron-updater offers a
 * pre-release only to an app that runs one, so a release never has a
 * suffix, and nothing else can name a file the server serves.
 */
export const isReleaseVersion = (text: string) => releaseVersionPattern.test(text);

/**
 * The text every name of a version's files starts with, and the feed's name
 * does not. The bucket's lock keeps every file whose name starts with it as
 * it was uploaded (`apps/server/src/downloads/releasesBucket.ts`).
 */
export const releaseFileNamePrefix = "Zeke-";

/**
 * The names of one version's files. The update archive of the arm64 app
 * must contain `arm64` and the x64 one must not: electron-updater chooses
 * between them by that word. A version contains no `-`, so the version is
 * the text between the prefix and the next `-`.
 */
export const macReleaseFiles = {
  /** The disk image a person downloads and installs from. */
  diskImage: (version: string, chip: MacChip) => `${releaseFileNamePrefix}${version}-${chip}.dmg`,
  /** The archive an installed app updates itself from. */
  updateArchive: (version: string, chip: MacChip) =>
    `${releaseFileNamePrefix}${version}-${chip}-mac.zip`,
  /**
   * A copy of this version's feed, which a withdrawal puts back
   * (`apps/desktop/scripts/release-upload.sh` says when one exists).
   */
  feedCopy: (version: string) => `${releaseFileNamePrefix}${version}-mac.yml`,
};

/** The kinds of file the Mac downloads hold: a version's three, and the feed. */
export type MacFileKind = keyof typeof macReleaseFiles | "feed";

/** How each kind of file is stored and served. */
export const macFileKinds: Record<
  MacFileKind,
  {
    readonly contentType: string;
    /**
     * Whether a browser saves it as a file rather than showing it.
     */
    readonly attachment: boolean;
    /**
     * Whether it never changes once published: every file of a version is
     * under the bucket's lock, so caches may keep it for ever and a byte
     * range of it means the same bytes on every request. The feed is
     * replaced by each release, and a stale feed would keep offering a
     * withdrawn release.
     */
    readonly immutable: boolean;
  }
> = {
  diskImage: { contentType: "application/x-apple-diskimage", attachment: true, immutable: true },
  updateArchive: { contentType: "application/zip", attachment: true, immutable: true },
  feedCopy: { contentType: "text/yaml; charset=utf-8", attachment: false, immutable: true },
  feed: { contentType: "text/yaml; charset=utf-8", attachment: false, immutable: false },
};

/** One file of the Mac downloads: its name and its kind. */
export interface MacFile {
  readonly name: string;
  readonly kind: MacFileKind;
}

/** Every file version `version` publishes: both DMGs, both update archives, the feed's copy. */
export const macVersionFiles = (version: string): ReadonlyArray<MacFile> => [
  ...macChips.map((chip): MacFile => ({
    name: macReleaseFiles.diskImage(version, chip),
    kind: "diskImage",
  })),
  ...macChips.map((chip): MacFile => ({
    name: macReleaseFiles.updateArchive(version, chip),
    kind: "updateArchive",
  })),
  { name: macReleaseFiles.feedCopy(version), kind: "feedCopy" },
];

/**
 * The file of a release version that `name` names, by
 * {@link macVersionFiles}, with that version; `undefined` for any other
 * name, the feed's included. A version is {@link isReleaseVersion}, so a
 * name with `/`, `%`, `..` or anything else outside the catalogue never
 * matches.
 */
const versionFileOf = (name: string): { version: string; file: MacFile } | undefined => {
  if (!name.startsWith(releaseFileNamePrefix)) {
    return undefined;
  }
  const [version = ""] = name.slice(releaseFileNamePrefix.length).split("-", 1);
  if (!isReleaseVersion(version)) {
    return undefined;
  }
  const file = macVersionFiles(version).find((candidate) => candidate.name === name);
  return file === undefined ? undefined : { version, file };
};

/** The release version whose file `name` is ({@link versionFileOf}); `undefined` for any other name. */
export const macVersionOfFile = (name: string): string | undefined => versionFileOf(name)?.version;

/**
 * The file `name` names: the feed, or a file {@link macVersionFiles} gives
 * a release version; `undefined` for any other name.
 */
export const macFileOf = (name: string): MacFile | undefined =>
  name === macUpdateFeedFile ? { name, kind: "feed" } : versionFileOf(name)?.file;

/** The bucket's key of a Mac file: every Mac file sits under `mac/`. */
export const macBucketKeyOf = (name: string) => `mac/${name}`;
