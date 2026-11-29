/**
 * Reading the public server, for the release scripts: `release-check.ts`
 * before a release, and `release-feed.ts check-higher` right before the
 * feed is replaced. The decisions are in `release-rules.ts`.
 */
import {
  publicDownloadPageUrl,
  publicFeedUrl,
  publishedVersionFrom,
  ReleaseRefused,
} from "./release-rules.ts";

/** How long one request to the public server may take. */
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

/** The version the public feed names, or `undefined` when nothing is published yet. */
export const publishedVersion = async (): Promise<string | undefined> => {
  const feed = await requestPublic(publicFeedUrl, "GET");
  const text = feed.status === 200 ? await feed.text() : "";
  const downloadPageStatus =
    feed.status === 404 ? (await requestPublic(publicDownloadPageUrl, "GET")).status : undefined;
  return publishedVersionFrom({ status: feed.status, text }, downloadPageStatus);
};
