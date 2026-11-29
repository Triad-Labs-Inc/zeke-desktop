/**
 * Reading the public server, for the release scripts: `release-check.ts`
 * before a release, `release-feed.ts check-higher` right before the feed
 * is replaced, and `release-feed.ts withdrawal` before a copy of the feed
 * is put back. The decisions are in `release-rules.ts`.
 */
import { createHash } from "node:crypto";
import {
  checkHigherThanPublished,
  checkServedAsListed,
  type FileDigest,
  publicDownloadPageUrl,
  publicFeedUrl,
  publicUrlOf,
  publishedVersionFrom,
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

/** The version the public feed names, or `undefined` when nothing is published yet. */
const publishedVersion = async (): Promise<string | undefined> => {
  const feed = await requestPublic(publicFeedUrl, "GET");
  const text = feed.status === 200 ? await feed.text() : "";
  const downloadPageStatus =
    feed.status === 404 ? (await requestPublic(publicDownloadPageUrl, "GET")).status : undefined;
  return publishedVersionFrom({ status: feed.status, text }, downloadPageStatus);
};

/** Refuses unless `version` is higher than the one the public feed names now. */
export const checkHigherThanPublic = async (version: string) => {
  const published = await publishedVersion();
  checkHigherThanPublished(version, published);
  console.log(`ok: ${version} is higher than the published version (${published ?? "none yet"})`);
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
    const url = publicUrlOf(file.url);
    checkServedAsListed(file, await servedDigestOf(url), url);
    console.log(`ok: ${url} serves the file the feed names`);
  }
};
