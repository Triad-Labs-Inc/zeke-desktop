/**
 * Reading the public server, for the release scripts: `release-check.ts`
 * before a release, `release-feed.ts outgoing-feed` right before the feed
 * is replaced, and `release-feed.ts mark-notice` after one version is
 * marked, only to warn. The decisions are in `release-rules.ts`. Files the
 * release must see as installed apps receive them (their raw headers) are
 * fetched with `curl` instead: `fetch_public` in `release-r2.sh`.
 */
import {
  checkHigherThanPublished,
  publicDownloadPageUrl,
  publicFeedUrl,
  publishedFeedFrom,
  ReleaseRefused,
  type UpdateFeed,
} from "./release-rules.ts";

/** How long one request to the public server may take, its body included. */
const requestTimeoutMs = 30_000;

/** A request to the public server; a redirect is refused, as the server sends none. */
export const requestPublic = async (url: string, method: "GET" | "HEAD") => {
  try {
    return await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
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
