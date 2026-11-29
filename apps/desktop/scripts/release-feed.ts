/**
 * The update feed and the uploads of a release or a withdrawal, for the
 * release workflows' shell scripts. The rules are in `release-rules.ts`;
 * this file reads and writes files around them. Run from anywhere:
 *
 *   node release-feed.ts write <electron-builder's latest-mac.yml> <dist folder> <version> <out file>
 *     Writes the feed the release publishes: the two update archives
 *     alone, each checked against its file on disk.
 *   node release-feed.ts binaries <version> <dist folder>
 *     Prints each built app, DMG and update archive as its kind (`app`,
 *     `diskImage`, `updateArchive`) and its file, tab-separated, one per
 *     line.
 *   node release-feed.ts app-bundle
 *     Prints the app's folder name (`Zeke.app`), as an update archive
 *     holds it.
 *   node release-feed.ts versioned-prefix
 *     Prints the prefix of the bucket's keys of every version's files,
 *     the withdrawal markers among them.
 *   node release-feed.ts check-above-bucket <version> <key listing>
 *     Refuses unless the version is higher than every version with a file
 *     in the bucket; the listing is the JSON array of keys (or `null`)
 *     that `list_keys` in `release-r2.sh` wrote.
 *   node release-feed.ts binary-uploads <version> <dist folder>
 *     Prints the DMGs and update archives a release uploads, each only if
 *     absent (see `uploadLines`).
 *   node release-feed.ts outgoing-feed <version> <out file>
 *     Refuses unless the version is higher than the one the public feed
 *     names now; then writes that feed's exact bytes to the out file and
 *     prints the upload that saves them as its version's copy, only if
 *     absent. When no feed is published yet, it leaves the out file empty
 *     and prints nothing.
 *   node release-feed.ts leapt-over-markers <version> <key listing> <marker file> <live feed>
 *     Writes a withdrawal marker's text to the marker file and prints the
 *     markers the release writes, each only if absent, for the versions
 *     it leaps over that never went live (`leaptOverMarkers`). The live
 *     feed is the file `outgoing-feed` wrote: empty when no feed is
 *     published.
 *   node release-feed.ts feed-upload <version> <feed>
 *     Prints the upload that replaces the feed every installed app reads,
 *     after checking that the file is exactly that version's feed.
 *   node release-feed.ts withdrawal-sources <version>
 *     Prints, tab-separated, the bucket key of that version's copy of the
 *     feed and the public address of the feed apps read now.
 *   node release-feed.ts withdrawal <version> <copy of its feed> <current public feed> <key listing> <marker file>
 *     Refuses a withdrawal to that version unless the copy is its feed,
 *     the version is lower than the current one, the bucket holds no
 *     withdrawal marker for it, and the public address serves every
 *     archive the copy names with the SHA-512 and size it states. Then
 *     writes a marker's text to the marker file and prints the markers to
 *     write, each only if absent, before the feed is replaced.
 *   node release-feed.ts mark <version> <key listing> <marker file>
 *     Refuses unless the bucket holds a file of that version, whatever the
 *     feed says (`markerOfOneVersion`). Prints nothing when the version is
 *     marked already; otherwise writes a marker's text to the marker file
 *     and prints that version's marker, to be written only if absent. It
 *     reads nothing from the server, so nothing slow stands before the
 *     marker is written.
 *   node release-feed.ts mark-notice <version>
 *     Run only after the marker is written: reads the public feed and
 *     warns on standard error when it names that version
 *     (`markedLiveNotice`). A feed it cannot read is a warning too; it
 *     always exits 0 on a refusal, since the marker is already written.
 *   node release-feed.ts served-framing <public address> <file> <headers file>
 *     Refuses unless the headers `curl --dump-header` wrote for a `GET` of
 *     the public address are what installed apps accept for the feed or an
 *     update archive: no `content-encoding` and a `content-length` equal to
 *     the file's size (`checkServedFraming`). Any other file passes.
 *
 * What a marker is: `macReleaseFiles.withdrawnMarker` in
 * `@zeke/shared/desktopDownloads`.
 *
 * Exits 1 with a sentence when a rule refuses, and 2 on wrong arguments.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { Option, Schema } from "effect";
import { checkFeedFilesServed, checkHigherThanPublic, publishedFeed } from "./release-public.ts";
import {
  appBundleName,
  binaryUploads,
  bucketVersionsOf,
  builtApps,
  checkHigherThanBucket,
  checkReleaseVersion,
  checkServedFraming,
  checkWithdrawal,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  lastResponseHeadersOf,
  leaptOverMarkers,
  markedLiveNotice,
  markerOfOneVersion,
  outgoingFeedCopyUpload,
  publicFeedUrl,
  publishedFeedOf,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  uploadLines,
  versionedKeyPrefix,
  withdrawalMarkers,
} from "./release-rules.ts";

/** A file's SHA-512 in base64, as electron-builder writes it, and its size. */
const measure = (file: string): FileDigest => {
  const contents = readFileSync(file);
  return { sha512: createHash("sha512").update(contents).digest("base64"), size: contents.length };
};

const readFeedFile = (file: string) => readFeed(readFileSync(file, "utf8"), file);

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
      if (live === undefined) {
        // `leapt-over-markers` reads an empty file as no feed published.
        writeFileSync(outFile, "");
        console.error("ok: no feed is published yet, so there is none to save");
        return;
      }
      const upload = outgoingFeedCopyUpload(live.feed, outFile);
      writeFileSync(outFile, live.bytes);
      console.log(uploadLines([upload]));
    },
  },
  "leapt-over-markers": {
    parameters: ["version", "key listing", "marker file", "live feed"],
    run: ([version = "", listingFile = "", markerFile = "", liveFeedFile = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const liveText = readFileSync(liveFeedFile, "utf8");
      const live = liveText === "" ? undefined : readFeed(liveText, liveFeedFile);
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
  withdrawal: {
    parameters: [
      "version",
      "copy of its feed",
      "current public feed",
      "key listing",
      "marker file",
    ],
    run: async ([
      version = "",
      copyFile = "",
      currentFeedFile = "",
      listingFile = "",
      markerFile = "",
    ]) => {
      const copy = readFeedFile(copyFile);
      const current = readFeedFile(currentFeedFile);
      const bucket = readBucketVersions(listingFile);
      checkWithdrawal(version, copy, current, bucket);
      await checkFeedFilesServed(copy);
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
