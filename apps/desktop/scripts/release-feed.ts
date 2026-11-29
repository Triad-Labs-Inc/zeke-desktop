/**
 * The update feed and the uploads of a release or a withdrawal, for the
 * release workflows' shell scripts: each command reads and writes files
 * around a rule of `release-rules.ts`, `release-markers.ts` or
 * `release-served.ts`. Run with no arguments to print every command's
 * parameters. Run from anywhere:
 *
 * - `write`: the feed the release publishes (`publishedFeedOf`).
 * - `archives`: refuses unless installed apps on each chip would install
 *   its update archive from that feed (`checkArchiveForApps`).
 * - `binaries`: each built app, DMG and update archive, as its kind and
 *   its file (`builtApps`, `releaseBinaries`).
 * - `app-bundle`: the app's folder name in an archive (`appBundleName`).
 * - `versioned-prefix`: the prefix of every version's keys
 *   (`versionedKeyPrefix`).
 * - `check-above-bucket`: refuses a version not above the bucket's
 *   (`checkHigherThanBucket`).
 * - `binary-uploads`: the DMGs and archives to upload (`binaryUploads`).
 * - `outgoing-feed`: refuses a version not above the public feed's, and
 *   saves that feed (`checkHigherThanPublic`, `outgoingFeedCopyUpload`).
 * - `leapt-over-markers`: the markers a release writes (`leaptOverMarkers`).
 * - `feed-upload`: the upload that replaces the feed (`feedUpload`).
 * - `withdrawal-sources`: where a go-back reads the two feeds
 *   (`feedCopyKeyOf`, `publicFeedUrl`).
 * - `withdrawal-downloads`: refuses a go-back that may not happen, then
 *   names the target's archives to fetch (`checkWithdrawal`,
 *   `servedDownloadsOf`).
 * - `withdrawal`: refuses a go-back whose archives were not served as
 *   installed apps accept them, then prints its markers
 *   (`checkServedDownload`, `withdrawalMarkers`).
 * - `mark`: one version's marker (`markerOfOneVersion`).
 * - `mark-notice`: after a mark, warns when the feed names that version
 *   (`markedLiveNotice`).
 * - `served-framing`: refuses an answer installed apps would cancel
 *   (`checkServedFraming`).
 *
 * Uploads print as `uploadLines`. Exits 1 with a sentence when a rule
 * refuses, and 2 on wrong arguments.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { macChips, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { Effect, Option, Schema } from "effect";
import { installedAppName } from "../src/main/appIdentity.ts";
import { measureArchive, readArchive } from "../src/main/updates/updateArchive.ts";
import {
  checkWithdrawal,
  leaptOverMarkers,
  markedLiveNotice,
  markerOfOneVersion,
  withdrawalMarkers,
} from "./release-markers.ts";
import { checkHigherThanPublic, type PublishedFeed, publishedFeed } from "./release-public.ts";
import {
  appBundleName,
  binaryUploads,
  bucketVersionsOf,
  builtApps,
  checkArchiveForApps,
  checkHigherThanBucket,
  checkReleaseVersion,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  outgoingFeedCopyUpload,
  publicFeedUrl,
  publishedFeedOf,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  type UpdateFeed,
  uploadLines,
  versionedKeyPrefix,
} from "./release-rules.ts";
import {
  checkServedDownload,
  checkServedFraming,
  lastResponseHeadersOf,
  servedDownloadsOf,
} from "./release-served.ts";

/** A file's SHA-512 in base64, as electron-builder writes it, and its size. */
const measure = (file: string): FileDigest => {
  const contents = readFileSync(file);
  return { sha512: createHash("sha512").update(contents).digest("base64"), size: contents.length };
};

const readFeedFile = (file: string) => readFeed(readFileSync(file, "utf8"), file);

/**
 * The live feed `outgoing-feed` saves for `leapt-over-markers`: its exact
 * bytes, or an empty file when no feed is published.
 */
const writeLiveFeed = (file: string, live: PublishedFeed | undefined) => {
  writeFileSync(file, live?.bytes ?? "");
};

/** The live feed {@link writeLiveFeed} saved, or `undefined` when no feed is published. */
const readLiveFeed = (file: string): UpdateFeed | undefined => {
  const text = readFileSync(file, "utf8");
  return text === "" ? undefined : readFeed(text, file);
};

/** What `list-objects-v2 --query 'Contents[].Key' --output json` prints: `null` for no keys. */
const KeyListing = Schema.NullOr(Schema.Array(Schema.String));

const readKeyListing = (file: string): ReadonlyArray<string> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new ReleaseRefused(`${file} is not the bucket's key listing.`);
  }
  const keys = Schema.decodeUnknownOption(KeyListing)(parsed);
  if (Option.isNone(keys)) {
    throw new ReleaseRefused(`${file} is not the bucket's key listing.`);
  }
  return keys.value ?? [];
};

/** What the bucket's key listing in `file` says about the versions. */
const readBucketVersions = (file: string) => bucketVersionsOf(readKeyListing(file));

/** Writes the text of a withdrawal marker, for people who open one: installed apps read only whether it exists. */
const writeMarkerFile = (file: string) => {
  writeFileSync(file, "Withdrawn: Zeke never installs or offers this version again.\n");
};

const write = (builderFeedFile: string, distFolder: string, version: string, outFile: string) => {
  const feed = publishedFeedOf(readFeedFile(builderFeedFile), version, distFolder, measure);
  writeFileSync(outFile, feedText(feed));
  console.log(
    `Wrote the feed of ${version} to ${outFile}: ${feed.files.map((file) => file.url).join(", ")}`,
  );
};

/**
 * Judges each update archive in `distFolder` with the installed app's own
 * code: read and measured as `Updates.ts` reads it before installing, then
 * judged against the feed in `feedFile` for its chip.
 */
const checkArchives = async (version: string, feedFile: string, distFolder: string) => {
  const feed = readFeedFile(feedFile);
  for (const chip of macChips) {
    const fileName = macReleaseFiles.updateArchive(version, chip);
    const file = `${distFolder}/${fileName}`;
    const read = await Effect.runPromise(
      Effect.all([measureArchive(file), readArchive(file, installedAppName)], {
        concurrency: "unbounded",
      }).pipe(Effect.option),
    );
    if (Option.isNone(read)) {
      throw new ReleaseRefused(
        `${file} cannot be read as installed apps read an update archive (its listing, Info.plist and executable), so every installed app would refuse it.`,
      );
    }
    const [digest, contents] = read.value;
    checkArchiveForApps(version, feed, { fileName, ...digest, contents }, chip);
    console.log(`ok: installed apps on ${chip} would install ${fileName} from this feed`);
  }
};

/** A command: the names of its arguments, all required, and what it does with them. */
interface Command {
  readonly parameters: ReadonlyArray<string>;
  readonly run: (args: ReadonlyArray<string>) => void | Promise<void>;
}

/**
 * Warns when the public feed names version `version`, whose marker was
 * just written. Only a warning: the marker does not depend on the feed,
 * which the upload token can rewrite, so a feed that cannot be read never
 * changes the outcome of a mark.
 */
const warnWhenFeedNames = async (version: string) => {
  try {
    const live = await publishedFeed();
    const notice = markedLiveNotice(version, live?.feed);
    if (notice !== undefined) console.error(`::warning::${notice}`);
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    console.error(
      `::warning::${error.message} Check whether the public feed names version ${version}; if it does, repair it with the go-back action or a new release.`,
    );
  }
};

const commands: Record<string, Command> = {
  write: {
    parameters: ["electron-builder's latest-mac.yml", "dist folder", "version", "out file"],
    run: ([builderFeedFile = "", distFolder = "", version = "", outFile = ""]) =>
      write(builderFeedFile, distFolder, version, outFile),
  },
  archives: {
    parameters: ["version", "published feed", "dist folder"],
    run: ([version = "", feedFile = "", distFolder = ""]) =>
      checkArchives(version, feedFile, distFolder),
  },
  binaries: {
    parameters: ["version", "dist folder"],
    run: ([version = "", distFolder = ""]) => {
      for (const { file } of builtApps(distFolder)) {
        console.log(`app\t${file}`);
      }
      for (const { kind, file } of releaseBinaries(version, distFolder)) {
        console.log(`${kind}\t${file}`);
      }
    },
  },
  "app-bundle": {
    parameters: [],
    run: () => {
      console.log(appBundleName);
    },
  },
  "versioned-prefix": {
    parameters: [],
    run: () => {
      console.log(versionedKeyPrefix);
    },
  },
  "check-above-bucket": {
    parameters: ["version", "key listing"],
    run: ([version = "", listingFile = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const bucket = readBucketVersions(listingFile);
      checkHigherThanBucket(version, bucket);
      console.log(
        `ok: ${version} is higher than every version in the bucket (${bucket.held.size} versions)`,
      );
    },
  },
  "binary-uploads": {
    parameters: ["version", "dist folder"],
    run: ([version = "", distFolder = ""]) => {
      console.log(uploadLines(binaryUploads(version, distFolder)));
    },
  },
  "outgoing-feed": {
    parameters: ["version", "out file"],
    run: async ([version = "", outFile = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const live = await checkHigherThanPublic(version);
      const upload = live === undefined ? undefined : outgoingFeedCopyUpload(live.feed, outFile);
      writeLiveFeed(outFile, live);
      if (upload === undefined) {
        console.error("ok: no feed is published yet, so there is none to save");
        return;
      }
      console.log(uploadLines([upload]));
    },
  },
  "leapt-over-markers": {
    parameters: ["version", "key listing", "marker file", "live feed"],
    run: ([version = "", listingFile = "", markerFile = "", liveFeedFile = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const live = readLiveFeed(liveFeedFile);
      writeMarkerFile(markerFile);
      console.log(
        uploadLines(leaptOverMarkers(version, live, readBucketVersions(listingFile), markerFile)),
      );
    },
  },
  "feed-upload": {
    parameters: ["version", "feed"],
    run: ([version = "", feedFile = ""]) => {
      console.log(uploadLines([feedUpload(version, readFeedFile(feedFile), feedFile)]));
    },
  },
  "withdrawal-sources": {
    parameters: ["version"],
    run: ([version = ""]) => {
      console.log([feedCopyKeyOf(version), publicFeedUrl].join("\t"));
    },
  },
  "withdrawal-downloads": {
    parameters: ["version", "copy of its feed", "current public feed", "key listing", "folder"],
    run: ([version = "", copyFile = "", currentFeedFile = "", listingFile = "", folder = ""]) => {
      const copy = readFeedFile(copyFile);
      checkWithdrawal(
        version,
        copy,
        readFeedFile(currentFeedFile),
        readBucketVersions(listingFile),
      );
      console.log(
        servedDownloadsOf(copy, folder)
          .map(({ url, body, headers }) => [url, body, headers].join("\t"))
          .join("\n"),
      );
    },
  },
  withdrawal: {
    parameters: [
      "version",
      "copy of its feed",
      "current public feed",
      "key listing",
      "marker file",
      "folder",
    ],
    run: ([
      version = "",
      copyFile = "",
      currentFeedFile = "",
      listingFile = "",
      markerFile = "",
      folder = "",
    ]) => {
      const copy = readFeedFile(copyFile);
      const current = readFeedFile(currentFeedFile);
      const bucket = readBucketVersions(listingFile);
      checkWithdrawal(version, copy, current, bucket);
      for (const download of servedDownloadsOf(copy, folder)) {
        const headers = lastResponseHeadersOf(readFileSync(download.headers, "utf8"));
        checkServedDownload(download, measure(download.body), headers);
        // Standard error: standard output carries only the marker uploads.
        console.error(
          `ok: ${download.url} serves the file the feed names, as installed apps accept it`,
        );
      }
      console.error(`ok: version ${version}'s copy of the feed can be put back`);
      writeMarkerFile(markerFile);
      console.log(uploadLines(withdrawalMarkers(version, current, bucket, markerFile)));
    },
  },
  mark: {
    parameters: ["version", "key listing", "marker file"],
    run: ([version = "", listingFile = "", markerFile = ""]) => {
      const uploads = markerOfOneVersion(version, readBucketVersions(listingFile), markerFile);
      if (uploads.length === 0) {
        console.error(`ok: version ${version} is marked withdrawn already`);
        return;
      }
      writeMarkerFile(markerFile);
      console.log(uploadLines(uploads));
    },
  },
  "mark-notice": {
    parameters: ["version"],
    run: ([version = ""]) => warnWhenFeedNames(version),
  },
  "served-framing": {
    parameters: ["public address", "file", "headers file"],
    run: ([url = "", file = "", headersFile = ""]) => {
      checkServedFraming(
        url,
        lastResponseHeadersOf(readFileSync(headersFile, "utf8")),
        statSync(file).size,
      );
    },
  },
};

const [name = "", ...args] = process.argv.slice(2);
const command = commands[name];
if (command === undefined || args.length !== command.parameters.length || args.includes("")) {
  const usages = Object.entries(commands).map(([commandName, { parameters }]) =>
    [
      "  node release-feed.ts",
      commandName,
      ...parameters.map((parameter) => `<${parameter}>`),
    ].join(" "),
  );
  console.error(`Usage:\n${usages.join("\n")}`);
  process.exit(2);
}
try {
  await command.run(args);
} catch (error) {
  if (!(error instanceof ReleaseRefused)) throw error;
  console.error(`::error::${error.message}`);
  process.exit(1);
}
