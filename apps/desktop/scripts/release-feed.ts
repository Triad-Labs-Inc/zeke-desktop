/**
 * The update feed and the uploads of a release or a withdrawal, for the
 * release workflows' shell scripts. The rules are in `release-rules.ts`;
 * this file reads and writes files around them. Run from anywhere:
 *
 *   node release-feed.ts write <electron-builder's latest-mac.yml> <dist folder> <version> <out file>
 *     Writes the feed the release publishes: the two update archives
 *     alone, each checked against its file on disk.
 *   node release-feed.ts binaries <version> <dist folder>
 *     Prints each DMG and update archive as its kind and its file,
 *     tab-separated, one per line.
 *   node release-feed.ts version-uploads <version> <dist folder> <published feed>
 *     Prints the files of the version a release uploads, each only if
 *     absent (see `uploadLines`).
 *   node release-feed.ts feed-upload <published feed>
 *     Prints the upload that replaces the feed every installed app reads.
 *   node release-feed.ts check-higher <version>
 *     Refuses unless the version is higher than the one the public feed
 *     names now; run right before the feed is replaced.
 *   node release-feed.ts withdrawal-sources <version>
 *     Prints, tab-separated, the bucket key of that version's copy of the
 *     feed and the public address of the feed apps read now.
 *   node release-feed.ts withdrawal <version> <copy of its feed> <current public feed>
 *     Prints the feed upload a withdrawal to that version makes, after
 *     checking it.
 *
 * Exits 1 with a sentence when a rule refuses, and 2 on wrong arguments.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { publishedVersion } from "./release-public.ts";
import {
  checkHigherThanPublished,
  checkReleaseVersion,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  publicFeedUrl,
  publishedFeedOf,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  uploadLines,
  versionUploads,
  withdrawalUpload,
} from "./release-rules.ts";

/** A file's SHA-512 in base64, as electron-builder writes it, and its size. */
const measure = (file: string): FileDigest => {
  const contents = readFileSync(file);
  return { sha512: createHash("sha512").update(contents).digest("base64"), size: contents.length };
};

const readFeedFile = (file: string) => readFeed(readFileSync(file, "utf8"), file);

const write = (builderFeedFile: string, distFolder: string, version: string, outFile: string) => {
  const measured = new Map<string, FileDigest>();
  for (const { kind, name, file } of releaseBinaries(version, distFolder)) {
    if (kind === "updateArchive") measured.set(name, measure(file));
  }
  const feed = publishedFeedOf(readFeedFile(builderFeedFile), version, measured);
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
      for (const { kind, file } of releaseBinaries(version, distFolder)) {
        console.log(`${kind}\t${file}`);
      }
    },
  },
  "version-uploads": {
    parameters: ["version", "dist folder", "published feed"],
    run: ([version = "", distFolder = "", feedFile = ""]) => {
      console.log(uploadLines(versionUploads(version, distFolder, feedFile)));
    },
  },
  "feed-upload": {
    parameters: ["published feed"],
    run: ([feedFile = ""]) => {
      console.log(uploadLines([feedUpload(feedFile)]));
    },
  },
  "check-higher": {
    parameters: ["version"],
    run: async ([version = ""]) => {
      checkReleaseVersion(version, "The version to publish");
      const published = await publishedVersion();
      checkHigherThanPublished(version, published);
      console.log(
        `ok: ${version} is higher than the published version (${published ?? "none yet"})`,
      );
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
    run: ([version = "", copyFile = "", currentFeedFile = ""]) => {
      const upload = withdrawalUpload(
        version,
        readFeedFile(copyFile),
        copyFile,
        readFeedFile(currentFeedFile),
      );
      console.log(uploadLines([upload]));
    },
  },
};

const [name = "", ...args] = process.argv.slice(2);
const command = commands[name];
if (command === undefined || args.length !== command.parameters.length || args.includes("")) {
  const usages = Object.entries(commands).map(
    ([commandName, { parameters }]) =>
      `  node release-feed.ts ${commandName} ${parameters.map((parameter) => `<${parameter}>`).join(" ")}`,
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
