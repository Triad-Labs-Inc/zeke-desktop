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

/** The folder the Mac app's files are served under: the DMGs, the update archives, the feed and the release notes. */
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

/**
 * The file under {@link macUpdateFeedUrl} that holds every release's notes
 * (`PublishedReleaseNotes.ts`), written by each release beside the feed.
 * Like the feed, its name does not start with {@link releaseFileNamePrefix},
 * so each release replaces it and the bucket's lock does not keep it.
 * electron-updater never asks for it, and nothing about it is added to the
 * feed: the desktop app fetches it itself.
 */
export const macReleaseNotesFile = "release-notes.json";

/**
 * The largest release notes file the server serves and the desktop app
 * reads. A typical release's notes take well under 1 KiB, so 200 of them
 * fit; the largest notes the format allows take about 5 KiB, so a release
 * leaves out the oldest notes until the file fits
 * (`publishedNotesOf` in `apps/desktop/scripts/release-notes-rules.ts`).
 */
export const macReleaseNotesMaxBytes = 256 * 1024;

/** The Mac chips the app is built for, as electron-builder names them. */
export const macChips = ["arm64", "x64"] as const;

export type MacChip = (typeof macChips)[number];

const releaseVersionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;

/**
 * Whether `text` is a version a release can have: plain `X.Y.Z`, without
 * leading zeros, a pre-release or build metadata. electron-updater offers a
 * pre-release only to an app that runs one, so a release never has a
 * suffix, and nothing else can name a file the server serves.
 *
 * Each part has at most nine digits, so every accepted version is one
 * `semver` can order: it rejects a part past the largest safe integer, and
 * a file of such a version under the bucket's lock, which nobody can
 * delete, would make every later release's comparison throw.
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
  /**
   * The withdrawal marker: a file whose existence says that version
   * `version` must never be installed or offered again. This is the one
   * place that explains it; the scripts point here.
   *
   * NEVER CHANGE THIS NAME. Every installed app asks for it at
   * {@link macFileUrlOf} before it installs a version, and refuses the
   * version when the server answers 200: an app built with another name
   * would install a withdrawn version.
   *
   * Three things write one, each only if absent and never a release of
   * its own version:
   *
   * - a withdrawal going back, for the version it withdraws and every
   *   version it skips over (`apps/desktop/scripts/release-withdraw.sh`);
   * - a withdrawal marking one version, live or not, without reading the
   *   feed: a release a maintainer stopped on purpose after its files were
   *   uploaded, or a version the feed names that must stop at once (the
   *   same script's `mark`);
   * - a release, for every version it leaps over whose files were
   *   uploaded but that never went live: a release run that stopped before
   *   replacing the feed (`apps/desktop/scripts/release-upload.sh`).
   *
   * Its name starts with {@link releaseFileNamePrefix}, so the bucket's
   * lock keeps it for ever: nobody can remove one, whoever holds the
   * upload token. The feed is replaced with that same token, so the
   * marker, not the feed, is what keeps a withdrawn version off the Macs:
   * a feed someone else wrote can announce any genuine archive in the
   * bucket, but not one with a marker. Someone who can write to the bucket
   * can add a marker, which only blocks a version; they can already hide
   * every release by replacing the feed. A withdrawal never goes back to a
   * marked version, and a release must be higher than it, since its files
   * stay too.
   */
  withdrawnMarker: (version: string) => `${releaseFileNamePrefix}${version}-withdrawn`,
};

/**
 * The largest feed, copy of the feed or withdrawal marker the server
 * serves, and the largest feed an installed app reads: a feed is a few
 * hundred bytes. electron-updater reads the whole feed into memory before
 * anything checks it, and the feed is replaced with the upload token, so a
 * larger one is refused rather than read.
 */
export const macFeedMaxBytes = 64 * 1024;

/**
 * The largest update archive a feed may announce. An installed app refuses
 * a feed that announces a larger archive, so a release must never publish
 * one; today's archives are about 120 MB. It is not the `updateArchive`
 * kind's `maxBytes` in {@link macFileKinds}: an installed app reads that
 * as the most a response may bring outside a download, and an archive
 * response outside a download must stay refused.
 */
export const macUpdateArchiveMaxBytes = 1024 ** 3;

/** The kinds of file the Mac downloads hold: a version's four, the feed and the release notes. */
export type MacFileKind = keyof typeof macReleaseFiles | "feed" | "releaseNotes";

/** How each kind of file is written, stored and served. */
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
     * withdrawn release; so are the release notes.
     */
    readonly immutable: boolean;
    /**
     * Whether the release of its version uploads it from its build: the
     * DMGs and the update archives. A version's copy of the feed is saved
     * by the release after it, a withdrawal marker is written by a
     * withdrawal or a later release, and the feed and the release notes
     * are replaced by each release.
     */
    readonly built: boolean;
    /**
     * The most bytes the server serves of it, or `undefined` for the
     * built kinds, whose size the feed states and the installed app checks
     * (its archive rules). A stored file over it is the bucket's content
     * gone wrong: the server answers 503, never a cut body.
     */
    readonly maxBytes: number | undefined;
  }
> = {
  diskImage: {
    contentType: "application/x-apple-diskimage",
    attachment: true,
    immutable: true,
    built: true,
    maxBytes: undefined,
  },
  updateArchive: {
    contentType: "application/zip",
    attachment: true,
    immutable: true,
    built: true,
    maxBytes: undefined,
  },
  feedCopy: {
    contentType: "text/yaml; charset=utf-8",
    attachment: false,
    immutable: true,
    built: false,
    maxBytes: macFeedMaxBytes,
  },
  withdrawnMarker: {
    contentType: "text/plain; charset=utf-8",
    attachment: false,
    immutable: true,
    built: false,
    maxBytes: macFeedMaxBytes,
  },
  feed: {
    contentType: "text/yaml; charset=utf-8",
    attachment: false,
    immutable: false,
    built: false,
    maxBytes: macFeedMaxBytes,
  },
  releaseNotes: {
    contentType: "application/json; charset=utf-8",
    attachment: false,
    immutable: false,
    built: false,
    maxBytes: macReleaseNotesMaxBytes,
  },
};

/** One file of the Mac downloads: its name and its kind. */
export interface MacFile {
  readonly name: string;
  readonly kind: MacFileKind;
}

/**
 * Every file version `version` can have: both DMGs, both update archives,
 * the feed's copy and the withdrawal marker. Once any of them exists, the
 * version's files were uploaded. Which of them the release of the version
 * uploads is `built` in {@link macFileKinds}.
 */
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
  { name: macReleaseFiles.withdrawnMarker(version), kind: "withdrawnMarker" },
];

/**
 * The file of a release version that `name` names, by
 * {@link macVersionFiles}, with that version; `undefined` for any other
 * name, the feed's included. A version is {@link isReleaseVersion}, so a
 * name with `/`, `%`, `..` or anything else outside the catalogue never
 * matches.
 */
export const macVersionFileOf = (name: string): { version: string; file: MacFile } | undefined => {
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

/**
 * The file `name` names: the feed, the release notes, or a file
 * {@link macVersionFiles} gives a release version; `undefined` for any
 * other name.
 */
export const macFileOf = (name: string): MacFile | undefined => {
  if (name === macUpdateFeedFile) {
    return { name, kind: "feed" };
  }
  if (name === macReleaseNotesFile) {
    return { name, kind: "releaseNotes" };
  }
  return macVersionFileOf(name)?.file;
};

/** The public address of a Mac file: the server serves them all under {@link macUpdateFeedUrl}. */
export const macFileUrlOf = (name: string) => `${macUpdateFeedUrl}/${name}`;

/** The bucket's key of a Mac file: every Mac file sits under `mac/`. */
export const macBucketKeyOf = (name: string) => `mac/${name}`;
