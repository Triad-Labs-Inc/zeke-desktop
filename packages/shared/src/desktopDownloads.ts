import { productionServerOrigin } from "./serverOrigins.ts";

/**
 * Where the desktop app is downloaded from and where an installed app looks
 * for its updates. The server serves these paths, the packager writes the
 * update address into every app, the release job uploads files under these
 * names, and the app accepts an update only from this address: they all
 * read it here.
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

/**
 * The names of one version's files. The update archive of the arm64 app
 * must contain `arm64` and the x64 one must not: electron-updater chooses
 * between them by that word.
 */
export const macReleaseFiles = {
  /** The disk image a person downloads and installs from. */
  diskImage: (version: string, chip: MacChip) => `Zeke-${version}-${chip}.dmg`,
  /** The archive an installed app updates itself from. */
  updateArchive: (version: string, chip: MacChip) => `Zeke-${version}-${chip}-mac.zip`,
  /**
   * A copy of the feed as it was when this version was released, kept so
   * the feed can be put back to an earlier version.
   */
  feedCopy: (version: string) => `Zeke-${version}-mac.yml`,
};
