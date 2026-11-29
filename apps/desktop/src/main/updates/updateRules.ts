import type { DesktopBuild } from "@zeke/shared";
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
 *    address, and electron-updater's session refuses every request
 *    elsewhere (`isFeedRequest`), redirects included: an update is only
 *    ever fetched from there.
 * 3. After the download (whose SHA-512 electron-updater checked against
 *    the feed), the archive must hold exactly the app, with no two entries
 *    that land on the same file of a case-insensitive disk, and the app's
 *    `Info.plist` must name the announced version and our bundle id.
 *    Without the second part, `unzip` could show us one `Info.plist` while
 *    Squirrel.Mac's `ditto` extracted another over it.
 * 4. Before installing, the feed must still announce the same version
 *    (`Updates.ts`): a release withdrawn since the download never installs.
 *
 * Squirrel.Mac then checks the extracted app: its signature must satisfy
 * the running app's requirement (same team, same bundle id), which covers
 * `Info.plist`, and, with `ElectronSquirrelPreventDowngrades` (set in
 * `electron-builder.ts`), its `CFBundleShortVersionString` must be plain
 * `X.Y.Z` and not lower than the running one. Rule 3 is what refuses an old,
 * genuinely signed Zeke announced as newer before anything is installed;
 * Squirrel.Mac's check is what holds for the bundle it actually installs,
 * though it lets the same version install again.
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
 * Whether `version` is written as a release is: plain `X.Y.Z`, without
 * semver's leniency (`v1.2.3`, `=1.2.3`, spaces), a prerelease
 * (`1.3.0-beta.1`) or build metadata (`1.2.3+abc`). Releases are never
 * anything else (`scripts/release-rules.ts`), the archive's `Info.plist`
 * must name exactly the same text, and Squirrel.Mac's downgrade check
 * refuses to install any other form.
 */
const isPlainVersion = (version: string) =>
  semver.valid(version) === version && semver.prerelease(version) === null;

/** Whether `candidate` is strictly newer than `running`, both plain `X.Y.Z`. */
export const isNewerVersion = (candidate: string, running: string): boolean =>
  isPlainVersion(candidate) && isPlainVersion(running) && semver.gt(candidate, running);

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

/**
 * Whether electron-updater's session may make a request to `requestUrl`:
 * only to a file directly in the feed's folder, the feed itself included.
 * Its query is ignored: electron-updater adds `?noCache=…` to the feed's
 * address. Every other request, a redirect's included, is cancelled.
 */
export const isFeedRequest = (requestUrl: string, feedUrl: string): boolean => {
  if (!URL.canParse(requestUrl)) {
    return false;
  }
  const url = new URL(requestUrl);
  url.search = "";
  return isFeedFile(url.href, feedUrl);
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

/** A backslash or a control character, which no entry of ours holds. */
const unusualCharacter = /[\\\p{Cc}]/u;

/**
 * The name an entry gets on a case-insensitive APFS volume, the default:
 * Unicode-normalised and case-folded, a folder without its trailing `/`.
 * It folds more than APFS does (any name that upper-cases alike), which only
 * refuses more.
 */
const nameOnDisk = (entry: string) =>
  entry.replace(/\/$/, "").toUpperCase().toLowerCase().normalize("NFD");

/**
 * Whether an archive's entries, as `unzip -Z1` lists them, hold exactly
 * the app: every entry inside the one top-level `<appName>.app/` folder,
 * none climbing out of it or holding a backslash or a control character,
 * no two landing on the same file of a case-insensitive disk (whatever
 * their case or Unicode form), and the app's `Info.plist` among them.
 */
export const holdsOnlyTheApp = (entries: ReadonlyArray<string>, appName: string): boolean => {
  const appFolder = `${appName}.app/`;
  const insideApp = (entry: string) =>
    entry.startsWith(appFolder) &&
    !unusualCharacter.test(entry) &&
    entry
      .split("/")
      // A folder's entry ends with "/", so only the last part may be empty.
      .every(
        (part, index, parts) =>
          part !== ".." && part !== "." && (part !== "" || index === parts.length - 1),
      );
  return (
    entries.every(insideApp) &&
    new Set(entries.map(nameOnDisk)).size === entries.length &&
    entries.includes(infoPlistEntry(appName))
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

/** What decides whether a run updates itself. */
export interface UpdatingRun {
  readonly build: DesktopBuild;
  readonly platform: NodeJS.Platform;
  /** Whether the app carries `Resources/app-update.yml`, which only a release build has. */
  readonly hasUpdateAddress: boolean;
}

/**
 * Whether this run updates itself: an installed release on macOS. A local
 * build is signed ad hoc and carries no update address: Squirrel.Mac
 * would refuse every update it downloaded.
 */
export const updatesItself = ({ build, platform, hasUpdateAddress }: UpdatingRun): boolean =>
  build === "installed" && platform === "darwin" && hasUpdateAddress;
