/**
 * The update feed and the uploads of a release or a withdrawal, for the
 * release workflows' shell scripts: each command reads and writes files
 * around a rule of `release-rules.ts`, `release-markers.ts` or
 * `release-served.ts`. Run with no arguments to print every command, its
 * parameters and what it does. Uploads print as `uploadLines`. Exits 1
 * with a sentence when a rule refuses, and 2 on wrong arguments.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { type MacChip, macChips, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { Effect, Option, Schema } from "effect";
import { installedAppName } from "../src/main/appIdentity.ts";
import { measureArchive, readArchive } from "../src/main/updates/updateArchive.ts";
import type { ArchiveDigest } from "../src/main/updates/updater.ts";
import {
  checkWithdrawal,
  leaptOverMarkers,
  markedLiveNotice,
  markerOfOneVersion,
  withdrawalMarkers,
} from "./release-markers.ts";
import { readPublishedNotes, releaseNotesUpload } from "./release-notes-rules.ts";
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
  checkAnswered200,
  checkMarkerServed,
  checkServedAsListed,
  checkServedResponse,
  responseHeadOf,
  servedDownloadsOf,
} from "./release-served.ts";

/** A file's SHA-512 and size, measured as installed apps measure an update archive. */
const measure = async (file: string): Promise<ArchiveDigest> => {
  const digest = await Effect.runPromise(Effect.option(measureArchive(file)));
  if (Option.isNone(digest)) {
    throw new ReleaseRefused(`${file} cannot be read, so it cannot be measured.`);
  }
  return digest.value;
};

/** Where the build wrote version `version`'s update archive for `chip`, and its name. */
const updateArchiveIn = (distFolder: string, version: string, chip: MacChip) => {
  const fileName = macReleaseFiles.updateArchive(version, chip);
  return { fileName, file: `${distFolder}/${fileName}` };
};

/** The last response `curl --dump-header` wrote to `file`, for a `method` request to `url`. */
const readResponseFile = (url: string, method: "GET" | "HEAD", file: string) =>
  responseHeadOf(url, method, readFileSync(file, "utf8"));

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

const write = async (
  builderFeedFile: string,
  distFolder: string,
  version: string,
  outFile: string,
) => {
  const builderFeed = readFeedFile(builderFeedFile);
  const measureFor = (chip: MacChip) => measure(updateArchiveIn(distFolder, version, chip).file);
  const [arm64, x64] = await Promise.all([measureFor("arm64"), measureFor("x64")]);
  const feed = publishedFeedOf(builderFeed, version, { arm64, x64 });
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
    const { fileName, file } = updateArchiveIn(distFolder, version, chip);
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

/** A command: what it does in one line, the names of its arguments (all required), and how it runs. */
interface Command {
  readonly summary: string;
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

/**
 * The three files a go-back reads, after refusing one that may not happen
 * (`checkWithdrawal`): the copy of version `version`'s feed, the current
 * public feed and the bucket's key listing.
 */
const readWithdrawal = (
  version: string,
  copyFile: string,
  currentFeedFile: string,
  listingFile: string,
) => {
  const copy = readFeedFile(copyFile);
  const current = readFeedFile(currentFeedFile);
  const bucket = readBucketVersions(listingFile);
  checkWithdrawal(version, copy, current, bucket);
  return { copy, current, bucket };
};

const commands: Record<string, Command> = {
  write: {
    summary: "Writes the feed the release publishes (`publishedFeedOf`).",
    parameters: ["electron-builder's latest-mac.yml", "dist folder", "version", "out file"],
    run: ([builderFeedFile = "", distFolder = "", version = "", outFile = ""]) =>
      write(builderFeedFile, distFolder, version, outFile),
  },
  archives: {
    summary:
      "Refuses unless installed apps on each chip would install their update archive from that feed (`checkArchiveForApps`).",
    parameters: ["version", "published feed", "dist folder"],
    run: ([version = "", feedFile = "", distFolder = ""]) =>
      checkArchives(version, feedFile, distFolder),
  },
  binaries: {
    summary:
      "Prints each built app, DMG and update archive, as its kind and its file (`builtApps`, `releaseBinaries`).",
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
    summary: "Prints the app's folder name in an archive (`appBundleName`).",
    parameters: [],
    run: () => {
      console.log(appBundleName);
    },
  },
  "versioned-prefix": {
    summary: "Prints the prefix of every version's keys (`versionedKeyPrefix`).",
    parameters: [],
    run: () => {
      console.log(versionedKeyPrefix);
    },
  },
  "check-above-bucket": {
    summary: "Refuses a version not above the bucket's (`checkHigherThanBucket`).",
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
    summary: "Prints the DMGs and archives to upload (`binaryUploads`).",
    parameters: ["version", "dist folder"],
    run: ([version = "", distFolder = ""]) => {
      console.log(uploadLines(binaryUploads(version, distFolder)));
    },
  },
  "outgoing-feed": {
    summary:
      "Refuses a version not above the public feed's, and saves that feed (`checkHigherThanPublic`, `outgoingFeedCopyUpload`).",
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
    summary: "Prints the markers a release writes (`leaptOverMarkers`).",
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
  "notes-upload": {
    summary:
      "Refuses a version not above the public feed's, or notes not of this release, then prints the upload that replaces the release notes (`checkHigherThanPublic`, `releaseNotesUpload`).",
    parameters: ["version", "release notes"],
    run: async ([version = "", notesFile = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const published = readPublishedNotes(readFileSync(notesFile, "utf8"), notesFile);
      const upload = releaseNotesUpload(version, published, notesFile);
      await checkHigherThanPublic(version);
      console.log(uploadLines([upload]));
    },
  },
  "feed-upload": {
    summary: "Prints the upload that replaces the feed (`feedUpload`).",
    parameters: ["version", "feed"],
    run: ([version = "", feedFile = ""]) => {
      console.log(uploadLines([feedUpload(version, readFeedFile(feedFile), feedFile)]));
    },
  },
  "withdrawal-sources": {
    summary: "Prints where a go-back reads the two feeds (`feedCopyKeyOf`, `publicFeedUrl`).",
    parameters: ["version"],
    run: ([version = ""]) => {
      console.log([feedCopyKeyOf(version), publicFeedUrl].join("\t"));
    },
  },
  "withdrawal-downloads": {
    summary:
      "Refuses a go-back that may not happen, then prints the target's archives to fetch (`checkWithdrawal`, `servedDownloadsOf`).",
    parameters: ["version", "copy of its feed", "current public feed", "key listing", "folder"],
    run: ([version = "", copyFile = "", currentFeedFile = "", listingFile = "", folder = ""]) => {
      const { copy } = readWithdrawal(version, copyFile, currentFeedFile, listingFile);
      console.log(
        servedDownloadsOf(copy, folder)
          .map(({ url, body, headers }) => [url, body, headers].join("\t"))
          .join("\n"),
      );
    },
  },
  withdrawal: {
    summary:
      "Refuses a go-back whose archives were not served as installed apps accept them, then prints its markers (`checkServedResponse`, `checkServedAsListed`, `withdrawalMarkers`).",
    parameters: [
      "version",
      "copy of its feed",
      "current public feed",
      "key listing",
      "marker file",
      "folder",
    ],
    run: async ([
      version = "",
      copyFile = "",
      currentFeedFile = "",
      listingFile = "",
      markerFile = "",
      folder = "",
    ]) => {
      const { copy, current, bucket } = readWithdrawal(
        version,
        copyFile,
        currentFeedFile,
        listingFile,
      );
      for (const download of servedDownloadsOf(copy, folder)) {
        checkServedResponse(readResponseFile(download.url, "GET", download.headers), copy);
        checkServedAsListed(download.listed, await measure(download.body), download.url);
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
    summary: "Prints one version's marker (`markerOfOneVersion`).",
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
    summary: "After a mark, warns when the feed names that version (`markedLiveNotice`).",
    parameters: ["version"],
    run: ([version = ""]) => warnWhenFeedNames(version),
  },
  "served-response": {
    summary:
      "Refuses a GET's answer that is not a 200, or that installed apps would cancel while that feed is announced (`checkServedResponse`).",
    parameters: ["public address", "headers file", "announcing feed"],
    run: ([url = "", headersFile = "", feedFile = ""]) => {
      checkServedResponse(readResponseFile(url, "GET", headersFile), readFeedFile(feedFile));
    },
  },
  "served-marker": {
    summary:
      "Refuses a HEAD's answer that does not tell installed apps a marker exists (`checkMarkerServed`).",
    parameters: ["public address", "headers file"],
    run: ([url = "", headersFile = ""]) => {
      checkMarkerServed(readResponseFile(url, "HEAD", headersFile));
    },
  },
  "served-status": {
    summary:
      "Refuses a GET's answer that is not a 200, for a read only the scripts use (`checkAnswered200`).",
    parameters: ["public address", "headers file"],
    run: ([url = "", headersFile = ""]) => {
      checkAnswered200(readResponseFile(url, "GET", headersFile));
    },
  },
};

const [name = "", ...args] = process.argv.slice(2);
const command = commands[name];
if (command === undefined || args.length !== command.parameters.length || args.includes("")) {
  const usages = Object.entries(commands).map(([commandName, { summary, parameters }]) =>
    [
      [
        "  node release-feed.ts",
        commandName,
        ...parameters.map((parameter) => `<${parameter}>`),
      ].join(" "),
      `      ${summary}`,
    ].join("\n"),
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
