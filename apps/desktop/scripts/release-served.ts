/**
 * What the public server must serve, judged with the installed app's own
 * rules wherever an installed app reads the file
 * (`src/main/updates/updateRules.ts`): the feed and the update archives
 * by rule 2 (`responseLimit`), a withdrawal marker by rule 6
 * (`withdrawalOf`). Beyond them, the scripts' own checks: every public
 * read must end in a 200, and a file of a feed must have the SHA-512 and
 * size the feed states. The release notes (`release-notes.json`), which
 * electron-updater never fetches, need only that 200 and the uploaded
 * bytes. The shell scripts fetch with `fetch_public` in
 * `release-r2.sh`; `release-feed.ts` runs these on what it saved.
 * `test/releaseServed.test.ts` tests them.
 */
import { macFileUrlOf } from "@zeke/shared/desktopDownloads";
import type { ArchiveDigest } from "../src/main/updates/updater.ts";
import {
  isFeedRequest,
  type ResponseHead,
  responseLimit,
  withdrawalOf,
} from "../src/main/updates/updateRules.ts";
import { type FeedFile, isListedDigest, ReleaseRefused, type UpdateFeed } from "./release-rules.ts";

/** The status code of a block's first line, if that line is an HTTP status line. */
const statusCodeOf = (firstLine: string): string | undefined =>
  /^HTTP\/[\d.]+ (\d{3})(?: |$)/.exec(firstLine)?.[1];

/**
 * The last response in `text`, what `curl --dump-header` wrote for a
 * `method` request to `url`, as the installed app's session sees a
 * response. curl writes one block per response, each with a status line
 * first (such as a `100 Continue` before the answer), and a response's
 * trailers as a block after its headers, with no status line: the last
 * block with a status line is the answer, and the trailers after it are
 * ignored. Refuses a dump with no status line.
 */
export const responseHeadOf = (url: string, method: "GET" | "HEAD", text: string): ResponseHead => {
  const blocks = text
    .split(/\r?\n\r?\n/)
    .filter((block) => block.trim() !== "")
    .map((block) => block.split(/\r?\n/));
  const [statusLine = "", ...lines] =
    blocks.findLast(([firstLine = ""]) => statusCodeOf(firstLine) !== undefined) ?? [];
  const code = statusCodeOf(statusLine);
  if (code === undefined) {
    throw new ReleaseRefused(`${url} answered with no status line, so its answer is unknown.`);
  }
  // A Map, so a header named like an object's property (`constructor`,
  // `__proto__`) is a header like any other.
  const headers = new Map<string, Array<string>>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  // `Object.fromEntries` defines own properties, `__proto__` included.
  return { url, method, statusCode: Number(code), headers: Object.fromEntries(headers) };
};

/**
 * Refuses a public read whose final status is not 200. The scripts' own
 * check, for every file they read: the server answers 200 for a file it
 * serves, and the scripts follow no redirect, as installed apps follow
 * none.
 */
export const checkAnswered200 = (head: ResponseHead) => {
  if (head.statusCode !== 200) {
    throw new ReleaseRefused(
      `${head.url} answered ${head.statusCode}, not 200: the file is not served there.`,
    );
  }
};

/**
 * Refuses unless `head`, the answer to a `GET` of a release file, is a 200
 * and, for a file installed apps fetch (`isFeedRequest`), a response they
 * let through (rule 2, `responseLimit`), as they receive it while `feed`
 * is the announcement: an update archive `feed` names during its
 * download, any other file outside one. Every installed app would cancel
 * any other answer and never update. `feed` is the feed being published,
 * or the copy a go-back puts back.
 */
export const checkServedResponse = (head: ResponseHead, feed: UpdateFeed) => {
  checkAnswered200(head);
  if (!isFeedRequest(head.url)) return;
  const downloading = feed.files.some((file) => macFileUrlOf(file.url) === head.url)
    ? feed
    : undefined;
  if (responseLimit(head, downloading) === undefined) {
    throw new ReleaseRefused(
      `${head.url} arrives in a form every installed app cancels (rule 2 of src/main/updates/updateRules.ts: compressed, or without one declared length within what it may hold), so no installed app would update.`,
    );
  }
};

/**
 * Refuses unless `head`, the answer to a `HEAD` of a withdrawal marker,
 * tells installed apps that the marker exists (rule 6, `withdrawalOf`).
 */
export const checkMarkerServed = (head: ResponseHead) => {
  if (withdrawalOf(head.statusCode) !== "withdrawn") {
    throw new ReleaseRefused(
      `${head.url} answered ${head.statusCode}, which does not tell installed apps that the version is withdrawn.`,
    );
  }
};

/**
 * Refuses unless `served`, what `url` served, is the file `listed` names:
 * its SHA-512 and size. A feed must never send installed apps to an
 * archive they would reject or cannot download. The app's own comparison
 * (`isArchiveToHandOver`) also judges the archive's contents and chip,
 * which a go-back does not read: they were judged when it was released.
 */
export const checkServedAsListed = (listed: FeedFile, served: ArchiveDigest, url: string) => {
  if (!isListedDigest(listed, served)) {
    throw new ReleaseRefused(
      `${url} does not serve the file the feed names (its SHA-512 or size differs), so the feed is not put back.`,
    );
  }
};

/**
 * A file of a feed as a go-back fetches it before putting the feed back:
 * its public address, the file its body is saved to and the file its
 * response headers are saved to, in `folder`. The feed's file names must
 * have been checked as catalogue names first (`checkWithdrawal`).
 */
export interface ServedDownload {
  readonly listed: FeedFile;
  readonly url: string;
  readonly body: string;
  readonly headers: string;
}

export const servedDownloadsOf = (
  feed: UpdateFeed,
  folder: string,
): ReadonlyArray<ServedDownload> =>
  feed.files.map((listed) => ({
    listed,
    url: macFileUrlOf(listed.url),
    body: `${folder}/${listed.url}`,
    headers: `${folder}/${listed.url}.headers`,
  }));
