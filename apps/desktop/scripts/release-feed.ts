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
 *   node release-feed.ts binary-uploads <version> <dist folder>
 *     Prints the DMGs and update archives a release uploads, each only if
 *     absent (see `uploadLines`).
 *   node release-feed.ts feed-copy-upload <version> <published feed>
 *     Prints the upload of the version's copy of the feed, only if absent,
 *     after checking that the file is exactly that version's feed.
 *   node release-feed.ts feed-upload <feed>
 *     Prints the upload that replaces the feed every installed app reads.
 *   node release-feed.ts check-higher <version>
 *     Refuses unless the version is higher than the one the public feed
 *     names now; run right before the feed's copy is uploaded.
 *   node release-feed.ts withdrawal-sources <version>
 *     Prints, tab-separated, the bucket key of that version's copy of the
 *     feed and the public address of the feed apps read now.
 *   node release-feed.ts withdrawal <version> <copy of its feed> <current public feed>
 *     Refuses a withdrawal to that version unless the copy is its feed,
 *     the version is lower than the current one, and the public address
 *     serves every archive the copy names with the SHA-512 and size it
 *     states.
 *
 * Exits 1 with a sentence when a rule refuses, and 2 on wrong arguments.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { checkFeedFilesServed, checkHigherThanPublic } from "./release-public.ts";
import {
  appBundleName,
  binaryUploads,
  builtApps,
  checkReleaseVersion,
  checkWithdrawal,
  feedCopyKeyOf,
  feedCopyUpload,
  feedText,
  feedUpload,
  type FileDigest,
  publicFeedUrl,
  publishedFeedOf,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  uploadLines,
} from "./release-rules.ts";

/** A file's SHA-512 in base64, as electron-builder writes it, and its size. */
const measure = (file: string): FileDigest => {
  const contents = readFileSync(file);
  return { sha512: createHash("sha512").update(contents).digest("base64"), size: contents.length };
};

const readFeedFile = (file: string) => readFeed(readFileSync(file, "utf8"), file);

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
  "binary-uploads": {
    parameters: ["version", "dist folder"],
    run: ([version = "", distFolder = ""]) => {
      console.log(uploadLines(binaryUploads(version, distFolder)));
    },
  },
  "feed-copy-upload": {
    parameters: ["version", "published feed"],
    run: ([version = "", feedFile = ""]) => {
      console.log(uploadLines([feedCopyUpload(version, readFeedFile(feedFile), feedFile)]));
    },
  },
  "feed-upload": {
    parameters: ["feed"],
    run: ([feedFile = ""]) => {
      console.log(uploadLines([feedUpload(feedFile)]));
    },
  },
  "check-higher": {
    parameters: ["version"],
    run: async ([version = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      await checkHigherThanPublic(version);
    },
  },
  "withdrawal-sources": {
    parameters: ["version"],
    run: ([version = ""]) => {
      console.log([feedCopyKeyOf(version), publicFeedUrl].join("\t"));
    },
  },
  withdrawal: {
    parameters: ["version", "copy of its feed", "current public feed"],
    run: async ([version = "", copyFile = "", currentFeedFile = ""]) => {
      const copy = readFeedFile(copyFile);
      checkWithdrawal(version, copy, readFeedFile(currentFeedFile));
      await checkFeedFilesServed(copy);
      console.log(`ok: version ${version}'s copy of the feed can be put back`);
    },
  },
};

const [name = "", ...args] = process.argv.slice(2);
const command = commands[name];
if (command === undefined || args.length !== command.parameters.length || args.includes("")) {
  const usages = Object.entries(commands).map(
    ([commandName, { parameters }]) =>
      `  node release-feed.ts ${[commandName, ...parameters.map((parameter) => `<${parameter}>`)].join(" ")}`,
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
