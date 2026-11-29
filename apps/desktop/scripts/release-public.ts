/**
 * Reading the public server, for the release scripts: `release-check.ts`
 * before a release, `release-feed.ts outgoing-feed` right before the feed
 * is replaced, `release-feed.ts withdrawal` before a copy of the feed is
 * put back, and `release-feed.ts mark` after one version is marked, only
 * to warn. The decisions are in `release-rules.ts`.
 */
import { createHash } from "node:crypto";
import { macFileUrlOf } from "@zeke/shared/desktopDownloads";
import {
  checkHigherThanPublished,
  checkServedAsListed,
  type FileDigest,
  publicDownloadPageUrl,
  publicFeedUrl,
  publishedFeedFrom,
  ReleaseRefused,
  type UpdateFeed,
} from "./release-rules.ts";

/** How long one request to the public server may take, its body included. */
const requestTimeoutMs = 30_000;

/** How long downloading one update archive may take, as `check_public_copy` in `release-r2.sh` allows. */
const archiveTimeoutMs = 900_000;

/** A request to the public server; a redirect is refused, as the server sends none. */
export const requestPublic = async (
  url: string,
  method: "GET" | "HEAD",
  timeoutMs = requestTimeoutMs,
) => {
  try {
    return await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ReleaseRefused(
      `Could not reach ${url} (${String(error)}), so the release cannot be checked.`,
    );
  }
};

/** The feed installed apps are served now, and its exact bytes. */
export interface PublishedFeed {
  readonly feed: UpdateFeed;
  readonly bytes: Uint8Array;
}

/** The feed the public address serves now, or `undefined` when nothing is published yet. */
export const publishedFeed = async (): Promise<PublishedFeed | undefined> => {
  const response = await requestPublic(publicFeedUrl, "GET");
  let bytes = new Uint8Array();
  if (response.status === 200) {
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw new ReleaseRefused(
        `Could not read ${publicFeedUrl} (${String(error)}), so the published version is unknown.`,
      );
    }
  }
  const downloadPageStatus =
    response.status === 404
      ? (await requestPublic(publicDownloadPageUrl, "GET")).status
      : undefined;
  const text = new TextDecoder().decode(bytes);
  const feed = publishedFeedFrom({ status: response.status, text }, downloadPageStatus);
  return feed === undefined ? undefined : { feed, bytes };
};

/**
 * Refuses unless `version` is higher than the one the public feed names
 * now, and returns that feed, read once, so what was checked is what the
 * caller saves.
 */
export const checkHigherThanPublic = async (
  version: string,
): Promise<PublishedFeed | undefined> => {
  const published = await publishedFeed();
  checkHigherThanPublished(version, published?.feed.version);
  console.error(
    `ok: ${version} is higher than the published version (${published?.feed.version ?? "none yet"})`,
  );
  return published;
};

/** The SHA-512 (base64) and size of what the public address `url` serves, read as a stream. */
const servedDigestOf = async (url: string): Promise<FileDigest> => {
  const response = await requestPublic(url, "GET", archiveTimeoutMs);
  if (response.status !== 200 || response.body === null) {
    throw new ReleaseRefused(`${url} answered ${response.status}, so it cannot be checked.`);
  }
  const hash = createHash("sha512");
  let size = 0;
  // Node types the body's chunks as `any`; they are bytes.
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      hash.update(chunk.value);
      size += chunk.value.length;
    }
  } catch (error) {
    throw new ReleaseRefused(`Could not read ${url} (${String(error)}), so it cannot be checked.`);
  }
  return { sha512: hash.digest("base64"), size };
};

/** Refuses unless the public address serves every file `feed` names with the SHA-512 and size it states. */
export const checkFeedFilesServed = async (feed: UpdateFeed) => {
  for (const file of feed.files) {
    const url = macFileUrlOf(file.url);
    checkServedAsListed(file, await servedDigestOf(url), url);
    // Standard error: `release-feed.ts withdrawal` prints only the marker uploads on standard output.
    console.error(`ok: ${url} serves the file the feed names`);
  }
};
