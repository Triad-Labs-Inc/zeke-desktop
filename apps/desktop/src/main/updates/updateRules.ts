import type { DesktopBuild } from "@zeke/shared";
import {
  isReleaseVersion,
  type MacChip,
  type MacFile,
  type MacFileKind,
  macFileKinds,
  macFileOf,
  macUpdateArchiveMaxBytes,
  macUpdateFeedUrl,
  macVersionFileOf,
} from "@zeke/shared/desktopDownloads";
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
 * 2. Every file it names must be named exactly as the catalogue names an
 *    update archive of the announced version (`macVersionFileOf`), which
 *    electron-updater fetches from the feed address; its session refuses
 *    every request but the feed's, an update archive's and a withdrawal
 *    marker's there (`isFeedRequest`), redirects included. Every file must
 *    also state its size, at most the catalogue's
 *    `macUpdateArchiveMaxBytes`. Every response that session receives must
 *    declare, unencoded, a length within the most its requested file may
 *    hold, or be cancelled (`responseLimit`): the
 *    catalogue's `maxBytes` for the feed and a marker, and, only while an
 *    archive downloads, the size announced for that archive. The download
 *    also stops once it has received more than that size: neither the
 *    feed nor an announcement can fill the memory or the disk.
 * 3. After the download (whose SHA-512 electron-updater checked against
 *    the feed), the archive must be the size the feed announced for it,
 *    declare at most `maxArchiveEntries` entries and `maxExpandedSize`
 *    bytes once extracted (`expandsWithinLimits`, which says what those
 *    declared sizes are worth), and hold exactly the app, with no two
 *    entries that land on the same file of a case-insensitive disk; its
 *    `Info.plist` must name the announced version and our bundle id, and
 *    its main executable must be built for a chip this run can start.
 *    Without the limits, an archive within `macUpdateArchiveMaxBytes`
 *    could fill the disk when Squirrel.Mac extracts it. Without the
 *    case-insensitive check, `unzip` could show us one `Info.plist` while
 *    Squirrel.Mac's `ditto` extracted another over it. Without the chip, a genuine arm64
 *    archive published under the x64 name (electron-updater chooses by the
 *    name alone) would leave an Intel Mac with an app that cannot start.
 *    `isAnnouncedArchive` is the whole rule.
 * 4. As the last step before the hand-over, after rule 5, the feed must
 *    still announce the same archive: the same version, and the downloaded
 *    file under the same name with the same SHA-512 and size
 *    (`isSameArchive`). A release withdrawn since the download never
 *    installs, nor does one whose feed entry changed.
 * 5. Before installing, the file is read through again: its SHA-512 must
 *    still be the one announced for it, and rule 3 must still hold
 *    (`isArchiveToHandOver`). electron-updater checked the SHA-512 only
 *    while downloading, and hands Squirrel.Mac the file by its path, in a
 *    cache folder the person's own programs can write to.
 * 6. A version is accepted only once the server has answered that it holds
 *    no withdrawal marker for it (`macReleaseFiles.withdrawnMarker`): after
 *    the feed announced it and before any download, and again at rule 4,
 *    so a withdrawal that lands while rule 5 reads the file is still seen.
 *    The feed is written with the same credential as the files, so whoever
 *    holds it could announce a withdrawn release's genuine archives again;
 *    a marker sits under the bucket's lock, where that credential cannot
 *    remove it, so a withdrawn version never downloads or installs. Only a
 *    404 counts as "not withdrawn" (`withdrawalOf`); any other answer, or
 *    none, leaves the version unconfirmed, and nothing remembers a "not
 *    withdrawn" from one check to the next.
 *
 * What rule 5 cannot close: electron-updater opens the file again only when
 * Squirrel.Mac asks its local server for it, after rule 5 read it and rule 4
 * was answered, and serves it with no digest; Squirrel.Mac offers none to
 * check. In that time a program already running as the person could swap the file for
 * another archive. Squirrel.Mac's checks below still hold, so what it
 * installs can only be another genuine Zeke, signed by us and not
 * lower than the running version (a release since withdrawn, say), never
 * other code. Such a program is outside what the updater can defend: it can
 * already replace the installed app and do anything else the person can.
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

/**
 * A size the feed announces. electron-updater sends it as the
 * `Content-Length` of the archive it serves Squirrel.Mac, where a value
 * that is not a byte count would throw outside any handler.
 */
const FileSize = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What the feed announced, as electron-updater read it. Other fields are ignored. */
const FeedAnnouncement = Schema.Struct({
  version: Schema.String,
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        sha512: Schema.optional(Schema.String),
        size: Schema.optional(FileSize),
      }),
    ),
  ),
  // electron-updater's older single-file form, which it still reads, without a size.
  path: Schema.optional(Schema.String),
  sha512: Schema.optional(Schema.String),
});

/**
 * A file the feed names, as written there, with its SHA-512 and its size
 * in bytes when the feed gives them (rule 2 refuses a file without a size).
 */
export interface AnnouncedFile {
  readonly url: string;
  readonly sha512: string | undefined;
  readonly size: number | undefined;
}

/** An announced version and every file it names. */
export interface Announcement {
  readonly version: string;
  readonly files: ReadonlyArray<AnnouncedFile>;
}

/** The announcement in electron-updater's update info, or `undefined` if it has another shape. */
export const readAnnouncement = (updateInfo: unknown): Announcement | undefined =>
  Schema.decodeUnknownOption(FeedAnnouncement)(updateInfo).pipe(
    Option.map(({ version, files = [], path, sha512 }) => ({
      version,
      files: [
        ...files.map((file) => ({ url: file.url, sha512: file.sha512, size: file.size })),
        ...(path === undefined ? [] : [{ url: path, sha512, size: undefined }]),
      ],
    })),
    Option.getOrUndefined,
  );

/**
 * Whether `candidate` is strictly newer than `running`. Both must be
 * written as a release is (`isReleaseVersion`): the archive's `Info.plist`
 * must name exactly the same text, and Squirrel.Mac's downgrade check
 * refuses to install any other form. semver only orders them.
 */
export const isNewerVersion = (candidate: string, running: string): boolean =>
  isReleaseVersion(candidate) && isReleaseVersion(running) && semver.gt(candidate, running);

/** A file name with no folder, query or escape. */
const plainFileName = /^[\w.-]+$/;

/**
 * Whether `name` is, character for character, the catalogue's name of an
 * update archive of `version` (`macReleaseFiles.updateArchive`).
 * electron-updater resolves a name against the feed address as a URL,
 * which trims, resolves `.` and escapes; a catalogue name has nothing to
 * change, so it is fetched exactly as written, and every rule below that
 * matches a response or a downloaded file by the name sees the same text.
 */
const isUpdateArchiveOf = (name: string, version: string): boolean => {
  const named = macVersionFileOf(name);
  return named?.version === version && named.file.kind === "updateArchive";
};

/** The folder every Mac file is served from (`macFileUrlOf`). */
const macFilesFolder = `${macUpdateFeedUrl}/`;

/**
 * The catalogue's file (`macFileOf`) that a request to `requestUrl` asks
 * for, its query ignored: electron-updater adds `?noCache=…` to the feed's
 * address. `undefined` for any other address: another host, scheme or
 * folder, a sub-folder, an escape, a fragment.
 */
const requestedFileOf = (requestUrl: string): MacFile | undefined => {
  if (!URL.canParse(requestUrl)) {
    return undefined;
  }
  const url = new URL(requestUrl);
  url.search = "";
  return url.href.startsWith(macFilesFolder)
    ? macFileOf(url.href.slice(macFilesFolder.length))
    : undefined;
};

/**
 * What electron-updater's session asks for: the feed, an update archive,
 * and a withdrawal marker (`Updater.withdrawal`).
 */
const requestedKinds: ReadonlySet<MacFileKind> = new Set([
  "feed",
  "updateArchive",
  "withdrawnMarker",
]);

/**
 * Whether electron-updater's session may make a request to `requestUrl`:
 * only for the feed, an update archive or a withdrawal marker, under the
 * feed address. Every other request, a redirect's included, is cancelled.
 */
export const isFeedRequest = (requestUrl: string): boolean => {
  const requested = requestedFileOf(requestUrl);
  return requested !== undefined && requestedKinds.has(requested.kind);
};

/** Whether to download what the feed announced: rules 1 and 2. */
export const isAcceptable = (announcement: Announcement, runningVersion: string): boolean =>
  isNewerVersion(announcement.version, runningVersion) &&
  announcement.files.length > 0 &&
  announcement.files.every(
    (file) =>
      isUpdateArchiveOf(file.url, announcement.version) &&
      file.size !== undefined &&
      file.size <= macUpdateArchiveMaxBytes,
  );

/**
 * The one file `announcement` names `fileName`; `undefined` when it names
 * none, or several (which no rule can tell apart, so every rule refuses).
 * electron-updater saves the archive under the name the feed gives it
 * (`executeDownload` in its `AppUpdater.js`), which rule 2 holds to the
 * catalogue's, so a downloaded file's name is the announced one.
 */
const soleFileNamed = (announcement: Announcement, fileName: string): AnnouncedFile | undefined => {
  const [named, ...others] = announcement.files.filter((file) => file.url === fileName);
  return others.length === 0 ? named : undefined;
};

/** Response headers, as Electron reports them: any case, each with its values. */
type ResponseHeaders = Readonly<Record<string, ReadonlyArray<string>>>;

/** Every value of the header `name` (lower-case) in `headers`. */
const headerValues = (headers: ResponseHeaders, name: string): ReadonlyArray<string> =>
  Object.entries(headers).flatMap(([header, values]) =>
    header.toLowerCase() === name ? values : [],
  );

/**
 * The length a response declares in its `Content-Length` header;
 * `undefined` when there is none, or it is not one plain byte count.
 */
const declaredLength = (headers: ResponseHeaders): number | undefined => {
  const [value, ...others] = headerValues(headers, "content-length");
  return value !== undefined && others.length === 0 && /^\d+$/.test(value)
    ? Number(value)
    : undefined;
};

/**
 * Whether a response's body comes as it is stored: no `Content-Encoding`
 * but `identity`. Chromium would decode a compressed body, whose declared
 * length says nothing of what it expands to.
 */
const isUnencoded = (headers: ResponseHeaders): boolean =>
  headerValues(headers, "content-encoding").every(
    (value) => value.trim().toLowerCase() === "identity",
  );

/** A response electron-updater's session received, before its body. */
export interface ResponseHead {
  readonly url: string;
  /** The request's method. */
  readonly method: string;
  readonly statusCode: number;
  readonly headers: ResponseHeaders;
}

/**
 * Whether a response carries no body, whatever its headers say: the answer
 * to a `HEAD` (the withdrawal marker's request), a 204 or a 304.
 */
const isBodiless = ({ method, statusCode }: ResponseHead): boolean =>
  method === "HEAD" || statusCode === 204 || statusCode === 304;

/**
 * Rule 2: the most bytes a response of electron-updater's session may
 * bring, given what it requested and the announcement of the archive
 * `downloading`, if one downloads; `undefined` when the response is
 * cancelled. The most is the size announced for the archive, while it
 * downloads, and otherwise the catalogue's `maxBytes` for the kind of file
 * requested, which no archive has. So while an archive downloads every
 * other response is cancelled (`Updates.ts` runs one step at a time, so it
 * is a stray), and an archive outside a download is too. A response with a
 * body must also declare its length, within that most, and come unencoded:
 * electron-updater reads the feed whole into memory before anything checks
 * it, and reports how much of an archive it received only against a
 * declared length (`download-progress`), so without one nothing could stop
 * a download that never ends.
 */
export const responseLimit = (
  response: ResponseHead,
  downloading: Announcement | undefined,
): number | undefined => {
  const requested = requestedFileOf(response.url);
  if (requested === undefined) {
    return undefined;
  }
  const most =
    downloading === undefined
      ? macFileKinds[requested.kind].maxBytes
      : soleFileNamed(downloading, requested.name)?.size;
  if (most === undefined || isBodiless(response)) {
    return most;
  }
  const length = declaredLength(response.headers);
  return length !== undefined && length <= most && isUnencoded(response.headers) ? most : undefined;
};

/**
 * Whether a downloaded archive called `fileName`, of `size` bytes, is the
 * one file the announcement names so, at the size it gives that file. The
 * name says which file electron-updater chose.
 */
export const hasAnnouncedSize = (
  announcement: Announcement,
  fileName: string,
  size: number,
): boolean => soleFileNamed(announcement, fileName)?.size === size;

/**
 * Rule 4: whether `fresh` announces the same archive `held` did for the
 * downloaded file `fileName`: the same version, and that name once in
 * each, with the same SHA-512 (which both must give) and the same size.
 */
export const isSameArchive = (
  held: Announcement,
  fresh: Announcement,
  fileName: string,
): boolean => {
  const before = soleFileNamed(held, fileName);
  const now = soleFileNamed(fresh, fileName);
  return (
    fresh.version === held.version &&
    before !== undefined &&
    now !== undefined &&
    before.sha512 !== undefined &&
    before.sha512 === now.sha512 &&
    before.size === now.size
  );
};

/** What the server says about a version's withdrawal marker (rule 6). */
export type Withdrawal = "withdrawn" | "not-withdrawn" | "unknown";

/**
 * Rule 6: what the HTTP status of the request for a version's withdrawal
 * marker says. The server answers 200 when the marker exists and 404 when
 * it does not; anything else (its 503 when it cannot read the bucket, a
 * redirect, any other status) says nothing either way.
 */
export const withdrawalOf = (status: number): Withdrawal => {
  switch (status) {
    case 200:
      return "withdrawn";
    case 404:
      return "not-withdrawn";
    default:
      return "unknown";
  }
};

/** The archive entry holding the app's `Info.plist`. */
export const infoPlistEntry = (appName: string) => `${appName}.app/Contents/Info.plist`;

/**
 * Characters no entry of ours holds, refused in a listed name: a backslash;
 * a caret and a question mark, because `unzip -Z` writes a control
 * character in a name as a caret escape (`^J` for a newline) and DEL or a
 * C1 control as `?`, so the listing cannot tell a real `^` or `?` from an
 * escaped control character; and a raw control character, should a listing
 * ever carry one.
 */
const unusualCharacter = /[\\^?\p{Cc}]/u;

/**
 * The name an entry gets on a case-insensitive APFS volume, the default:
 * Unicode-normalised and case-folded, a folder without its trailing `/`.
 * It folds more than APFS does (any name that upper-cases alike), which only
 * refuses more.
 */
const nameOnDisk = (entry: string) =>
  entry.replace(/\/$/, "").toUpperCase().toLowerCase().normalize("NFD");

/** An archive entry, as its listing (`readArchiveListing`) gives it. */
export interface ArchiveEntry {
  /** As stored, a folder's ending with `/`. */
  readonly name: string;
  /** The size the archive declares for it once extracted, in bytes. */
  readonly size: number;
}

/**
 * One entry's line in `unzip -Z -s -T`: permissions, zip version, host
 * system, size once extracted, type, method and `yyyymmdd.hhmmss`, each
 * without a space, then one space and the whole rest of the line as the
 * name, spaces included (unzip escapes a control character in it; see
 * `unusualCharacter`).
 */
const listingEntryLine = /^\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\d{6,8}\.\d{6} (.+)$/;

/** The header line of the same listing, which states how many entries the archive holds. */
const listingHeaderLine = /^Zip file size: \d+ bytes, number of entries: (\d+)$/;

/**
 * The entries of an archive's `unzip -Z -s -T` listing; `undefined` unless
 * it holds exactly as many entry lines as its header states, so that no
 * entry goes unread (the other lines, the archive's path and the totals,
 * match neither form).
 */
export const readArchiveListing = (listing: string): ReadonlyArray<ArchiveEntry> | undefined => {
  const lines = listing.split("\n");
  const entries = lines.flatMap((line) => {
    const [, size = "", name = ""] = listingEntryLine.exec(line) ?? [];
    return name === "" ? [] : [{ name, size: Number(size) }];
  });
  const stated = lines.flatMap((line) => {
    const [, count] = listingHeaderLine.exec(line) ?? [];
    return count === undefined ? [] : [Number(count)];
  });
  return stated.length === 1 && stated[0] === entries.length ? entries : undefined;
};

/**
 * The most entries an archive may hold. Today's archives hold 601; this
 * leaves room for years of growth.
 */
export const maxArchiveEntries = 20_000;

/**
 * The most bytes an archive may take once extracted. Today's take 272 MB
 * (arm64: 272,149,887 bytes) and 279 MB (x64: 279,482,929 bytes); this
 * leaves room for years of growth.
 */
export const maxExpandedSize = 4 * 1024 ** 3;

/**
 * Whether an archive's entries stay within `maxArchiveEntries` and, all
 * together, `maxExpandedSize`: Squirrel.Mac extracts the archive (with
 * `ditto`) before it checks the signature, so an archive within
 * `macUpdateArchiveMaxBytes` could otherwise fill the disk at Restart. The
 * sizes are the ones the archive declares for its entries (its central
 * directory), not measured: an archive whose declared sizes lie passes this, and only
 * what Squirrel.Mac's extraction does then limits it.
 */
export const expandsWithinLimits = (entries: ReadonlyArray<ArchiveEntry>): boolean =>
  entries.length <= maxArchiveEntries &&
  entries.reduce((total, entry) => total + entry.size, 0) <= maxExpandedSize;

/**
 * Whether an archive's listed entries, by name, hold exactly
 * the app: every entry inside the one top-level `<appName>.app/` folder,
 * none climbing out of it or holding a character of `unusualCharacter`
 * (so a name with a control character, which the listing escapes, too),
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

/** The fields of the app's `Info.plist` that name it; other fields are ignored. */
const AppIdentity = Schema.Struct({
  CFBundleIdentifier: Schema.String,
  CFBundleShortVersionString: Schema.String,
});

/** The field of the app's `Info.plist` that names its main executable. */
const AppExecutable = Schema.Struct({ CFBundleExecutable: Schema.String });

/** The fields `schema` reads from an `Info.plist`, or `undefined` when it has none such. */
const readInfoPlist = <A>(infoPlist: string, schema: Schema.Decoder<A>): A | undefined => {
  let parsed: unknown;
  try {
    parsed = plist.parse(infoPlist);
  } catch {
    return undefined;
  }
  return Schema.decodeUnknownOption(schema)(parsed).pipe(Option.getOrUndefined);
};

/** Whether the archived app's `Info.plist` names `version` and the bundle id `appId`. */
export const isAnnouncedApp = (infoPlist: string, version: string, appId: string): boolean => {
  const app = readInfoPlist(infoPlist, AppIdentity);
  return (
    app !== undefined &&
    app.CFBundleShortVersionString === version &&
    app.CFBundleIdentifier === appId
  );
};

/**
 * The archive entry of the app's main executable, the one macOS starts,
 * as its `Info.plist` names it; `undefined` when the name is not a plain
 * file name (which also keeps unzip's wildcards out of it).
 */
export const executableEntry = (infoPlist: string, appName: string): string | undefined => {
  const name = readInfoPlist(infoPlist, AppExecutable)?.CFBundleExecutable;
  return name === undefined || !plainFileName.test(name) || /^\.+$/.test(name)
    ? undefined
    : `${appName}.app/Contents/MacOS/${name}`;
};

/** `MH_MAGIC_64`: a thin 64-bit Mach-O file, in the byte order of both chips. */
const machO64Magic = 0xfeedfacf;

/** The Mach-O CPU types of the chips the app is built for. */
const machOCpuTypes: Record<number, MacChip> = {
  0x0100000c: "arm64",
  0x01000007: "x64",
};

/**
 * The chip a thin 64-bit Mach-O executable is built for, read from its
 * first eight bytes (magic, then CPU type, little-endian); `undefined` for
 * anything else. A universal binary is refused too: releases are thin.
 */
export const machOChip = (executable: Uint8Array): MacChip | undefined => {
  if (executable.byteLength < 8) {
    return undefined;
  }
  const header = new DataView(executable.buffer, executable.byteOffset, 8);
  return header.getUint32(0, true) === machO64Magic
    ? machOCpuTypes[header.getUint32(4, true)]
    : undefined;
};

/** What a downloaded archive holds, as `unzip` reads it (`updateArchive.ts`). */
export interface ArchiveContents {
  /** Every entry, with the size it declares. */
  readonly entries: ReadonlyArray<ArchiveEntry>;
  /** The text of the app's `Info.plist` (`infoPlistEntry`). */
  readonly infoPlist: string;
  /** The app's main executable (`executableEntry`). */
  readonly executable: Uint8Array;
}

/** A downloaded archive as rule 3 judges it. */
export interface ArchiveFacts {
  /** The file's name, which says which announced file electron-updater chose. */
  readonly fileName: string;
  readonly size: number;
  readonly contents: ArchiveContents;
}

/** A downloaded archive as rule 5 judges it: rule 3's facts, and its SHA-512 measured now. */
export interface MeasuredArchiveFacts extends ArchiveFacts {
  /** In base64, as the feed writes it. */
  readonly sha512: string;
}

/** The app this run is, as rule 3 compares an archive with it. */
export interface ThisApp {
  readonly appName: string;
  readonly appId: string;
  readonly startableChips: ReadonlyArray<MacChip>;
}

/** Rule 3: whether a downloaded archive is the app `announcement` names, for this run. */
export const isAnnouncedArchive = (
  announcement: Announcement,
  archive: ArchiveFacts,
  app: ThisApp,
): boolean => {
  const chip = machOChip(archive.contents.executable);
  return (
    hasAnnouncedSize(announcement, archive.fileName, archive.size) &&
    expandsWithinLimits(archive.contents.entries) &&
    holdsOnlyTheApp(
      archive.contents.entries.map((entry) => entry.name),
      app.appName,
    ) &&
    isAnnouncedApp(archive.contents.infoPlist, announcement.version, app.appId) &&
    app.startableChips.some((startable) => startable === chip)
  );
};

/**
 * Rule 5: whether the archive about to be handed to Squirrel.Mac is still
 * the one confirmed: its SHA-512, measured from its bytes now, is the one
 * the announcement gives its file, and rule 3 holds for what it holds now.
 */
export const isArchiveToHandOver = (
  announcement: Announcement,
  archive: MeasuredArchiveFacts,
  app: ThisApp,
): boolean =>
  soleFileNamed(announcement, archive.fileName)?.sha512 === archive.sha512 &&
  isAnnouncedArchive(announcement, archive, app);

/**
 * The chips whose app this run can start. An x64 run under Rosetta is on
 * an Apple silicon Mac, where electron-updater deliberately chooses the
 * arm64 archive, so it takes either.
 */
export const startableChips = (arch: string, underTranslation: boolean): ReadonlyArray<MacChip> => {
  if (arch === "arm64") {
    return ["arm64"];
  }
  if (arch === "x64") {
    return underTranslation ? ["x64", "arm64"] : ["x64"];
  }
  return [];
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
