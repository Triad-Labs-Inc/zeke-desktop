import {
  type ChannelAccess,
  claimLinkPreviewPages,
  type Database,
  findLinkPreviewPicture,
  findLinkPreviewWork,
  finishLinkPreviews,
  type LinkPreviewPlace,
  linkPreviewPagesBeingRead,
  type ReadLinkPreviewPage,
  saveLinkPreviewPage,
} from "@zeke/db";
import type { ChannelNotFound, WorkspacesUnavailable } from "@zeke/shared";
import { publicWebAddress } from "@zeke/shared/linkPreviewAddresses";
import {
  linkPreviewDescriptionMaxLength,
  linkPreviewIconMaxBytes,
  linkPreviewImageMaxBytes,
  linkPreviewImageMaxPixels,
  linkPreviewImageMaxSide,
  type LinkPreviewPicture,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
} from "@zeke/shared/linkPreviewRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { fileContentTypes, fileKinds } from "@zeke/shared/messageFileRules";
import { Context, Duration, Effect, Option } from "effect";
import { channelNotFound } from "./Channels.ts";
import { type HostResolver } from "./linkPreviews/dnsOverHttps.ts";
import { readHeadText, readPageHead, type PageHead } from "./linkPreviews/pageHead.ts";
import { plainPreviewText } from "./linkPreviews/previewText.ts";
import { cancelBody, fetchPublic, type PublicFetchDeps } from "./linkPreviews/publicFetch.ts";
import { type Picture, readPicture } from "./pictureFetch.ts";
import type { Rooms } from "./Rooms.ts";
import { noSlackIconCache, type SlackIconCache } from "./slack/slackIcons.ts";
import { databaseFailures, runOn } from "./Workspaces.ts";

/**
 * Link previews on the server: reading the pages after a send or an edit,
 * and serving a preview's pictures. The rules of what a message keeps are
 * in `@zeke/db`'s `linkPreviews.ts`, the address rule in
 * `@zeke/shared/linkPreviewAddresses`, the limits in
 * `@zeke/shared/linkPreviewRules`.
 *
 * Reading the pages ({@link LinkPreviews.readPages}) runs after the write
 * has answered, in the request's background (`Rooms.inBackground`, ten
 * seconds), acting for nobody on the ids of the message the write just
 * saved: each page needs at most {@link pageTimeout}, the pages of a
 * message are read together, and a message waiting for another message's
 * read of the same page waits at most {@link waitBudget}, all well within
 * the ten seconds, so no queue is needed. A read that is lost all the
 * same (the Worker stopped) leaves a placeholder for a minute at most
 * (`linkPreviews.ts`). Each page read is counted first in the workspace's
 * room against the message's author (`Rooms.admitLinkPreview`); a page
 * over the limit is simply not read. The message then takes the
 * channel's next change, and the room hears a quiet `MessagesChanged`
 * (`reactionOnly`: no count moves and nobody is notified), so apps read
 * it again.
 *
 * A page is read with `fetchPublic` (every address checked, redirects by
 * hand), asking for HTML: only a `text/html` or `application/xhtml+xml`
 * answer is read, at most {@link pageMaxBytes}, and only up to its
 * `</head>` (`pageHead.ts`). Its texts are cleaned (`previewText.ts`), its
 * picture and icon resolved against the page's address and kept only
 * when the address rule allows them.
 *
 * A picture ({@link LinkPreviews.picture}) is fetched the same way when a
 * reader asks, after the database said the preview is theirs to see:
 * PNG, JPEG, GIF or WebP by its bytes, at most `linkPreviewImageMaxBytes`
 * (an icon `linkPreviewIconMaxBytes`), within `linkPreviewImageMaxPixels`
 * by its own header. Cloudflare's cache keeps what was fetched (a refused
 * fetch as a marker for five minutes), keyed by the workspace and the
 * picture's address, so a page's server is asked once a day per picture
 * and workspace, not once per reader.
 *
 * Never log an address, a text or an id: only fixed sentences.
 */

/** How long one page's read may take, redirects and resolving included. */
const pageTimeout = Duration.seconds(5);

/** How long one picture's fetch may take. */
const pictureTimeout = Duration.seconds(5);

/** The most of a page read: its head is far smaller. */
export const pageMaxBytes = 512 * 1024;

/** How long a message waits for the reads of its pages another message started. */
const waitBudget = Duration.seconds(6);

/** How often it looks while it waits. */
const waitStep = Duration.millis(500);

/** How long a picture, and a refused one, stays in the cache. */
const pictureCacheSeconds = 86_400;
const refusedCacheSeconds = 300;

/** The header that marks a cache entry as a refused fetch. */
const refusedHeader = "x-link-preview-refused";

/** What `accept` a page's read sends. */
const pageAccept = "text/html, application/xhtml+xml;q=0.9";

/** The answer types read as a page. */
const pageTypes = new Set(["text/html", "application/xhtml+xml"]);

/** What `accept` a picture's fetch sends. */
const pictureAccept = fileKinds.map((kind) => fileContentTypes[kind]).join(", ");

/** A claimed size within the files' bound, else `null`. */
const claimedSize = (raw: string | undefined) => {
  if (raw === undefined || !/^\s*[0-9]{1,5}\s*$/.test(raw)) {
    return null;
  }
  const size = Number(raw.trim());
  return size >= 1 && size <= linkPreviewImageMaxSide ? size : null;
};

/** An address of the head, resolved against the page's, when the rule allows it; else `null`. */
const addressIn = (raw: string | undefined, pageUrl: string) => {
  if (raw === undefined) {
    return null;
  }
  try {
    return publicWebAddress(new URL(raw.trim(), pageUrl).href) ?? null;
  } catch {
    return null;
  }
};

/**
 * What a preview keeps of a page's head, read at `pageUrl` (the address
 * after redirects): `null` when it has neither a title nor a description.
 */
export const previewOfHead = (head: PageHead, pageUrl: string): ReadLinkPreviewPage | null => {
  const title = plainPreviewText(head.title, linkPreviewTitleMaxLength);
  const description = plainPreviewText(head.description, linkPreviewDescriptionMaxLength);
  if (title === null && description === null) {
    return null;
  }
  const imageUrl = addressIn(head.image, pageUrl);
  const imageWidth = imageUrl === null ? null : claimedSize(head.imageWidth);
  const imageHeight = imageUrl === null ? null : claimedSize(head.imageHeight);
  return {
    siteName: plainPreviewText(head.siteName, linkPreviewSiteNameMaxLength),
    title,
    description,
    imageUrl,
    iconUrl: addressIn(head.icon, pageUrl),
    imageWidth: imageWidth === null || imageHeight === null ? null : imageWidth,
    imageHeight: imageWidth === null || imageHeight === null ? null : imageHeight,
  };
};

/** How a picture is read: its kinds, and its bound by rendition. */
const rulesOf = (picture: LinkPreviewPicture) => ({
  kinds: fileKinds,
  maxBytes: picture === "image" ? linkPreviewImageMaxBytes : linkPreviewIconMaxBytes,
});

/** `picture` when its own header says a size within the bound, else `undefined`. */
const drawable = (picture: Picture | undefined) => {
  if (picture === undefined) {
    return undefined;
  }
  const size = imageSizeOf(picture.bytes);
  return size !== null && size.width * size.height <= linkPreviewImageMaxPixels
    ? picture
    : undefined;
};

/** What the service reaches: the database, `fetch`, a resolver, and the pictures' cache. */
export interface LinkPreviewsOptions {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: HostResolver;
  readonly cache?: SlackIconCache;
  /** The server's own origin, the cache keys' base: they name no real route. */
  readonly publicOrigin: string;
}

/** What the background reads need of the rooms. */
type ReadRooms = Pick<Rooms["Service"], "admitLinkPreview" | "tell">;

/** A picture a reader may see, or `None`. */
export type LinkPreviewPictureAnswer = Option.Option<Picture>;

export class LinkPreviews extends Context.Service<
  LinkPreviews,
  {
    /**
     * Reads the pages of the message at `place`, written by `authorUserId`
     * (`null` for someone only in Slack, whose pages are never read: a
     * message from Slack has Slack's unfurls), and stamps it when done
     * (see the top of this file). Never fails: every failure is logged as
     * a fixed sentence. Run it in the background (`Rooms.inBackground`).
     */
    readonly readPages: (
      place: LinkPreviewPlace & {
        readonly authorUserId: string | null;
        readonly visibility: "public" | "private";
      },
      rooms: ReadRooms,
    ) => Effect.Effect<void>;
    /**
     * The picture of the preview at `position` of message `messageId`
     * (`picture`: the page's image or the site's icon), for someone who
     * may read the channel, or `None` for anything not shown or that
     * cannot be served: one answer for all.
     */
    readonly picture: (
      access: ChannelAccess,
      input: {
        readonly messageId: string;
        readonly position: number;
        readonly picture: LinkPreviewPicture;
      },
    ) => Effect.Effect<LinkPreviewPictureAnswer, ChannelNotFound | WorkspacesUnavailable>;
  }
>()("@zeke/server/LinkPreviews") {
  /** For a server without a database: no page is read, no picture served. */
  static readonly none = LinkPreviews.of({
    readPages: () => Effect.void,
    picture: () => Effect.succeedNone,
  });

  static readonly fromDatabase = (database: Database["Service"], options: LinkPreviewsOptions) => {
    const run = runOn(database);
    const cache = options.cache ?? noSlackIconCache;
    const deps: PublicFetchDeps = { fetch: options.fetch, resolve: options.resolve };

    /** Reads the page at `url`: what a preview keeps of it, or `null`. */
    const readPage = (url: string): Effect.Effect<ReadLinkPreviewPage | null> =>
      fetchPublic(deps, url, pageAccept).pipe(
        Effect.flatMap(({ response, url: pageUrl }) =>
          Effect.gen(function* () {
            const type = (response.headers.get("content-type") ?? "")
              .split(";")[0]!
              .trim()
              .toLowerCase();
            if (!pageTypes.has(type) || response.body === null) {
              yield* cancelBody(response);
              return null;
            }
            const body = response.body;
            const text = yield* Effect.tryPromise({
              try: () => readHeadText(body, pageMaxBytes),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => null));
            return text === null ? null : previewOfHead(readPageHead(text), pageUrl);
          }),
        ),
        Effect.timeoutOrElse({ duration: pageTimeout, orElse: () => Effect.succeed(null) }),
        Effect.orElseSucceed(() => null),
      );

    /** Waits until none of `urls` is being read any more, or the budget runs out. */
    const waitForReads = (workspaceId: string, urls: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        let waiting = urls;
        while (waiting.length > 0) {
          yield* Effect.sleep(waitStep);
          waiting = yield* run(linkPreviewPagesBeingRead(workspaceId, waiting));
        }
      }).pipe(Effect.timeoutOption(waitBudget), Effect.asVoid);

    const readPages = (
      place: LinkPreviewPlace & {
        readonly authorUserId: string | null;
        readonly visibility: "public" | "private";
      },
      rooms: ReadRooms,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const work = yield* run(findLinkPreviewWork(place));
        if (work.toRead.length === 0 && work.beingRead.length === 0) {
          return;
        }
        const admitted: Array<string> = [];
        const refused: Array<string> = [];
        for (const url of work.toRead) {
          const allowed =
            place.authorUserId !== null &&
            (yield* rooms.admitLinkPreview(place.workspaceId, place.authorUserId));
          (allowed ? admitted : refused).push(url);
        }
        const claimed = yield* run(claimLinkPreviewPages(place.workspaceId, admitted));
        // A read another message took first: this one waits for it.
        const takenElsewhere = admitted.filter((url) => !claimed.includes(url));
        yield* Effect.all(
          [
            Effect.forEach(
              claimed,
              (url) =>
                readPage(url).pipe(
                  Effect.flatMap((page) => run(saveLinkPreviewPage(place.workspaceId, url, page))),
                ),
              { concurrency: "unbounded", discard: true },
            ),
            waitForReads(place.workspaceId, [...work.beingRead, ...takenElsewhere]),
          ],
          { concurrency: "unbounded", discard: true },
        );
        // A refused read hides only a preview with nothing shown yet: a
        // page read before keeps what it showed.
        const skipped = refused.filter((url) => !work.settled.includes(url));
        const finished = yield* run(
          finishLinkPreviews(place, {
            urls: [...work.toRead, ...work.beingRead],
            skipped,
          }),
        );
        if (finished === null) {
          return;
        }
        // A quiet change: no count moves and nobody is notified, as for a
        // reaction (`reactionOnly`), so apps read it a moment later.
        yield* rooms.tell(place.workspaceId, {
          kind: "MessagesChanged",
          channelId: place.channelId,
          change: finished.change,
          isPublic: finished.visibility === "public",
          mentioned: null,
          mentionsRemoved: false,
          countsChanged: false,
          deletedSequence: null,
          reactionOnly: true,
          reacted: null,
        });
      }).pipe(
        Effect.catchCause(() => Effect.logWarning("Reading a message's link previews failed.")),
      );

    /** The cache key of `address` as a picture of the workspace: its digest, never the address. */
    const cacheKeyOf = (workspaceId: string, picture: LinkPreviewPicture, address: string) =>
      Effect.promise(async () => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
        const hex = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return `${options.publicOrigin}/link-preview-pictures/${workspaceId}/${picture}/${hex}`;
      });

    /** What the cache holds at `key`: a picture, a refused fetch, or nothing. */
    const fromCache = (key: string, picture: LinkPreviewPicture) =>
      Effect.promise(async () => {
        try {
          return await cache.match(key);
        } catch {
          return undefined;
        }
      }).pipe(
        Effect.flatMap(
          (cached): Effect.Effect<{ readonly picture: Picture | undefined } | undefined> => {
            if (cached === undefined || cached.status !== 200) {
              return Effect.undefined;
            }
            if (cached.headers.get(refusedHeader) !== null || cached.body === null) {
              return cancelBody(cached).pipe(Effect.as({ picture: undefined }));
            }
            return readPicture(cached.body, rulesOf(picture)).pipe(
              Effect.map((read) => (read === undefined ? undefined : { picture: drawable(read) })),
            );
          },
        ),
      );

    const toCache = (key: string, picture: Picture | undefined) =>
      Effect.promise(async () => {
        try {
          await cache.put(
            key,
            picture === undefined
              ? new Response(null, {
                  status: 200,
                  headers: {
                    [refusedHeader]: "1",
                    "cache-control": `public, max-age=${String(refusedCacheSeconds)}`,
                  },
                })
              : new Response(picture.bytes.slice(), {
                  status: 200,
                  headers: {
                    "content-type": fileContentTypes[picture.kind],
                    "cache-control": `public, max-age=${String(pictureCacheSeconds)}`,
                  },
                }),
          );
        } catch {
          // The cache is a help, never a need.
        }
      });

    const fetchPicture = (address: string, picture: LinkPreviewPicture) =>
      fetchPublic(deps, address, pictureAccept).pipe(
        Effect.flatMap(({ response }) =>
          response.body === null ? Effect.undefined : readPicture(response.body, rulesOf(picture)),
        ),
        Effect.map(drawable),
        Effect.timeoutOrElse({
          duration: pictureTimeout,
          orElse: () => Effect.undefined,
        }),
        Effect.orElseSucceed(() => undefined),
      );

    return LinkPreviews.of({
      readPages,
      picture: (access, input) =>
        Effect.gen(function* () {
          const address = yield* run(findLinkPreviewPicture(access, input)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NoChannelAccess: () => Effect.fail(channelNotFound),
            }),
          );
          if (address === null) {
            return Option.none<Picture>();
          }
          const key = yield* cacheKeyOf(access.workspaceId, input.picture, address);
          const cached = yield* fromCache(key, input.picture);
          if (cached !== undefined) {
            return Option.fromUndefinedOr(cached.picture);
          }
          const fetched = yield* fetchPicture(address, input.picture);
          yield* toCache(key, fetched);
          return Option.fromUndefinedOr(fetched);
        }),
    });
  };
}
