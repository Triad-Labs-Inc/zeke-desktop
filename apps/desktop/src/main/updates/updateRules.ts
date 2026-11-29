import { Option, Schema } from "effect";
import plist from "plist";
import semver from "semver";

/**
 * Which updates the app accepts, as pure functions. `Updates.ts` asks them
 * at each step; `electronServices.ts` reads what they judge.
 *
 * The feed file (`latest-mac.yml`) and the archives come from a bucket.
 * Whoever could write to it could announce any version and name any
 * address, so nothing it says is trusted on its own:
 *
 * 1. The announced version must be strictly newer than the running one,
 *    by semantic versioning, whatever electron-updater decided.
 * 2. Every file it names must be a plain file name directly under the feed
 *    address: an update is only ever fetched from there.
 * 3. After the download (whose SHA-512 electron-updater checked against
 *    the feed), the archive must hold exactly the app, and the app's
 *    `Info.plist` must name the announced version and our bundle id.
 *    Squirrel.Mac then checks the app's signature against the running
 *    app's, which covers `Info.plist`, but not the version: without this
 *    step an old, genuinely signed Zeke announced as "9.9.9" would install.
 */

/** What the feed announced, as electron-updater read it. Other fields are ignored. */
const FeedAnnouncement = Schema.Struct({
  version: Schema.String,
  files: Schema.optional(Schema.Array(Schema.Struct({ url: Schema.String }))),
  // electron-updater's older single-file form, which it still reads.
  path: Schema.optional(Schema.String),
});

/** An announced version and every file address it names, as written in the feed. */
export interface Announcement {
  readonly version: string;
  readonly fileUrls: ReadonlyArray<string>;
}

/** The announcement in electron-updater's update info, or `undefined` if it has another shape. */
export const readAnnouncement = (updateInfo: unknown): Announcement | undefined =>
  Schema.decodeUnknownOption(FeedAnnouncement)(updateInfo).pipe(
    Option.map(({ version, files = [], path }) => ({
      version,
      fileUrls: [...files.map((file) => file.url), ...(path === undefined ? [] : [path])],
    })),
    Option.getOrUndefined,
  );

/**
 * Whether `candidate` is strictly newer than `running`. Both must be
 * versions written in full (`1.2.3`, `1.3.0-beta.1`); semver's leniency
 * (`v1.2.3`, `=1.2.3`, spaces) and build metadata (`1.2.3+abc`) are
 * refused, because the archive's
 * `Info.plist` must then name exactly the same text. A prerelease of a
 * newer version is newer (`0.2.0-beta.1` after `0.1.0`), and older than
 * its release (`0.2.0-beta.1` before `0.2.0`).
 */
export const isNewerVersion = (candidate: string, running: string): boolean =>
  semver.valid(candidate) === candidate && semver.valid(running) !== null
    ? semver.gt(candidate, running)
    : false;

/** A file name with no folder, query or escape. */
const plainFileName = /^[\w.-]+$/;

/**
 * Whether `fileUrl`, resolved against the feed address as electron-updater
 * resolves it, is a plain file directly in the feed's folder. The folder
 * is `https:`, so so is the file. `..` and `.` are resolved before the
 * comparison; an escaped character, a query or a fragment is refused.
 */
export const isFeedFile = (fileUrl: string, feedUrl: string): boolean => {
  const folder = `${feedUrl}/`;
  if (!URL.canParse(fileUrl, folder)) {
    return false;
  }
  const { href } = new URL(fileUrl, folder);
  return href.startsWith(folder) && plainFileName.test(href.slice(folder.length));
};

/** Whether to download what the feed announced. */
export const isAcceptable = (
  announcement: Announcement,
  runningVersion: string,
  feedUrl: string,
): boolean =>
  isNewerVersion(announcement.version, runningVersion) &&
  announcement.fileUrls.length > 0 &&
  announcement.fileUrls.every((fileUrl) => isFeedFile(fileUrl, feedUrl));

/** The archive entry holding the app's `Info.plist`. */
export const infoPlistEntry = (appName: string) => `${appName}.app/Contents/Info.plist`;

/**
 * Whether an archive's entries, as `unzip -Z1` lists them, hold exactly
 * the app: every entry inside the one top-level `<appName>.app/` folder,
 * none climbing out of it, and exactly one `Info.plist` for the app.
 */
export const holdsOnlyTheApp = (entries: ReadonlyArray<string>, appName: string): boolean => {
  const appFolder = `${appName}.app/`;
  const insideApp = (entry: string) =>
    entry.startsWith(appFolder) &&
    entry
      .split("/")
      // A folder's entry ends with "/", so only the last part may be empty.
      .every(
        (part, index, parts) =>
          part !== ".." && part !== "." && (part !== "" || index === parts.length - 1),
      );
  return (
    entries.length > 0 &&
    entries.every(insideApp) &&
    entries.filter((entry) => entry === infoPlistEntry(appName)).length === 1
  );
};

/** The fields of the app's `Info.plist` this file reads; other fields are ignored. */
const AppInfo = Schema.Struct({
  CFBundleIdentifier: Schema.String,
  CFBundleShortVersionString: Schema.String,
});

/** Whether the archived app's `Info.plist` names `version` and the bundle id `appId`. */
export const isAnnouncedApp = (infoPlist: string, version: string, appId: string): boolean => {
  let parsed: unknown;
  try {
    parsed = plist.parse(infoPlist);
  } catch {
    return false;
  }
  return Schema.decodeUnknownOption(AppInfo)(parsed).pipe(
    Option.exists(
      (info) => info.CFBundleShortVersionString === version && info.CFBundleIdentifier === appId,
    ),
  );
};
