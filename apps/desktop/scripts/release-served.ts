/**
 * What the public server must serve, as pure functions: a file of a feed
 * with the SHA-512 and size the feed states, and the feed and update
 * archives framed as every installed app accepts them. The shell scripts
 * fetch with `fetch_public` in `release-r2.sh`; `release-feed.ts` runs
 * these on what it saved. `test/releaseServed.test.ts` tests them.
 */
import { macFileOf, type MacFileKind, macFileUrlOf } from "@zeke/shared/desktopDownloads";
import {
  type FeedFile,
  type FileDigest,
  ReleaseRefused,
  type UpdateFeed,
} from "./release-rules.ts";

/** Response headers, as {@link lastResponseHeadersOf} reads them: names in lower case, each with every value. */
type DumpedHeaders = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * Refuses unless `served`, what `url` served, is the file `listed` names:
 * its SHA-512 and size. A feed must never send installed apps to an
 * archive they would reject or cannot download.
 */
export const checkServedAsListed = (listed: FeedFile, served: FileDigest, url: string) => {
  if (served.sha512 !== listed.sha512 || served.size !== listed.size) {
    throw new ReleaseRefused(
      `${url} does not serve the file the feed names (its SHA-512 or size differs), so the feed is not put back.`,
    );
  }
};

/**
 * The headers of the last response in `text`, as `curl --dump-header`
 * writes them (one block per response, a status line first), names in
 * lower case, each with every value it was given.
 */
export const lastResponseHeadersOf = (text: string): DumpedHeaders => {
  const blocks = text.split(/\r?\n\r?\n/).filter((block) => block.trim() !== "");
  const headers = new Map<string, Array<string>>();
  for (const line of (blocks.at(-1) ?? "").split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  return headers;
};

/**
 * The kinds of file every installed app cancels unless the response
 * declares its length and arrives unencoded (rule 2, `responseLimit` in
 * `src/main/updates/updateRules.ts`). A marker is asked for with `HEAD`,
 * which brings no body.
 */
const framedKinds: ReadonlySet<MacFileKind> = new Set(["feed", "updateArchive"]);

/**
 * Refuses unless the public address `url` answered, with `headers` (what
 * {@link lastResponseHeadersOf} read from a `GET` sending the
 * `accept-encoding` Chromium sends), as installed apps accept a feed or an
 * update archive: no `content-encoding` but `identity`, and one
 * `content-length` equal to `size`, the file's size. Every installed app
 * would cancel any other answer and never update. Any other file passes.
 */
export const checkServedFraming = (url: string, headers: DumpedHeaders, size: number) => {
  const kind = macFileOf(url.slice(url.lastIndexOf("/") + 1))?.kind;
  if (kind === undefined || !framedKinds.has(kind)) return;
  const encodings = headers.get("content-encoding") ?? [];
  if (encodings.some((value) => value.toLowerCase() !== "identity")) {
    throw new ReleaseRefused(
      `${url} arrives with content-encoding ${encodings.join(", ")}: every installed app cancels a compressed answer and would never update.`,
    );
  }
  const lengths = headers.get("content-length") ?? [];
  if (lengths.length !== 1 || lengths[0] !== String(size)) {
    throw new ReleaseRefused(
      `${url} arrives with content-length ${lengths.join(", ") || "missing"}, not its size, ${size}: every installed app cancels an answer without its exact length and would never update.`,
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

/**
 * Refuses unless what the public address served for `download`, measured
 * as `served` and answered with `headers`, is the file the feed names
 * ({@link checkServedAsListed}) and arrives as every installed app accepts
 * it ({@link checkServedFraming}): the forward release's checks, for a
 * feed a go-back is about to put back.
 */
export const checkServedDownload = (
  download: ServedDownload,
  served: FileDigest,
  headers: DumpedHeaders,
) => {
  checkServedAsListed(download.listed, served, download.url);
  checkServedFraming(download.url, headers, download.listed.size);
};
