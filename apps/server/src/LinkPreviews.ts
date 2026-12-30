import {
  admitLinkPreviewUserFetch,
  type ChannelAccess,
  claimLinkPreviewPages,
  type Database,
  type DocAccess,
  findDocLinkPreviewWork,
  findLinkPreviewPicture,
  findLinkPreviewWork,
  finishLinkPreviews,
  type LinkPreviewContent,
  type LinkPreviewPlace,
  linkPreviewPagesBeingRead,
  pruneLinkPreviewUserReads,
  saveLinkPreviewPage,
  sweepLinkPreviewPages,
} from "@zeke/db";
import type { ChannelNotFound, WorkspacesUnavailable } from "@zeke/shared/Server";
import { publicWebAddress } from "@zeke/shared/linkPreviewAddresses";
import {
  linkPreviewDescriptionMaxLength,
  linkPreviewIconMaxBytes,
  linkPreviewImageMaxBytes,
  linkPreviewImageMaxPixels,
  type LinkPreviewPicture,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
  previewImageSize,
} from "@zeke/shared/linkPreviewRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { fileKinds } from "@zeke/shared/messageFileRules";
import { Context, Duration, Effect, Option } from "effect";
import { channelNotFound } from "./Channels.ts";
import type { HostResolver } from "./linkPreviews/dnsOverHttps.ts";
import {
  charsetOfContentType,
  readHeadText,
  readPageHead,
  type PageHead,
} from "./linkPreviews/pageHead.ts";
import { decodeEntities, plainPreviewText } from "./linkPreviews/previewText.ts";
import {
  fetchPublic,
  isPublicAddress,
  previewHeaders,
  previewRedirects,
  type PublicFetchDeps,
} from "./linkPreviews/publicFetch.ts";
import {
  noPictureCache,
  type PictureCache,
  pictureCacheOrigin,
  putCachedPicture,
  readCachedPicture,
  refusedPictureSeconds,
} from "./pictureCache.ts";
import { cancelBody, fetchPicture, type Picture, type PictureRules } from "./otherSiteFetch.ts";
import { type LinkPreviewFetch, linkPreviewLimits } from "./live/windowLimits.ts";
import type { Rooms } from "./Rooms.ts";
import { quietChange } from "./tellRooms.ts";
import { databaseFailures, runOn } from "./Workspaces.ts";

/**
 * Link previews on the server: reading the pages after a send or an edit,
 * and serving a preview's pictures. The rules of what a message keeps are
 * in `@zeke/db`'s `linkPreviews.ts`, the address rule in
 * `@zeke/shared/linkPreviewAddresses`, the limits in
 * `@zeke/shared/linkPreviewRules` and `live/windowLimits.ts`.
 *
 * Reading the pages ({@link LinkPreviews.readPages}) runs after the write
 * has answered, in the request's background (`Rooms.inBackground`, ten
 * seconds), acting for nobody on the ids of the message the write just
 * saved. It runs for every message whose text has a link that may get a
 * preview, and the database decides from what it stores which pages need
 * a read (`findLinkPreviewWork`): one never read, a read lost, a read
 * expired (a day after a ready one, an hour after one that gave none).
 * So a page whose read failed is read again for the next message that
 * links it, after its hour; a message already written is never read again
 * when someone views it. Each page needs at most {@link pageTimeout}, the
 * pages of a message are read together and counted together, and a
 * message waiting for another message's read of the same page waits at
 * most {@link waitBudget}: about six seconds in all, inside the ten, so no
 * queue is needed. A read that is lost all the same (the Worker stopped)
 * leaves a placeholder for a minute at most, and is read again by the
 * next message. Each page read is counted first in the workspace's room
 * against the message's author (`Rooms.admitLinkPreview`, `page`), then,
 * once the room lets it through, across every workspace of the author in
 * Postgres (`admitLinkPreviewUserFetch`, the same limit: someone in many
 * workspaces gets one window, not one per room); a page over either limit
 * is simply not read. The message then takes the channel's
 * next change, and the room hears a quiet `MessagesChanged`
 * (`quietChange`), so apps read it again.
 *
 * A page is read with `fetchPublic` (every address checked, redirects by
 * hand), asking for HTML: only a `text/html` or `application/xhtml+xml`
 * answer is read, at most {@link pageMaxBytes}, and only up to its
 * `</head>` (`pageHead.ts`). Its texts are cleaned (`previewText.ts`), its
 * picture and icon decoded, resolved against the page's address and kept
 * only when the address rule allows them.
 *
 * A picture ({@link LinkPreviews.picture}) is fetched the same way when a
 * reader asks, after the database said the preview is theirs to see:
 * PNG, JPEG, GIF or WebP by its bytes, at most `linkPreviewImageMaxBytes`
 * (an icon `linkPreviewIconMaxBytes`), within `linkPreviewImageMaxPixels`
 * by its own header. The pictures' cache (`pictureCache.ts`) keeps what
 * was fetched (a refused fetch as a marker for five minutes), keyed by
 * the workspace and a digest of the picture's address under a host that
 * names no site (`pictureCacheOrigin` in `pictureCache.ts`), so no request can reach an entry,
 * and a page's server is asked once a day per picture and workspace, not
 * once per reader. A fetch the cache misses is counted against the reader
 * in the room and across workspaces, as a page is (`picture`); past
 * either limit the picture is not served this time, and nothing is kept
 * of it.
 *
 * Every address fetched, a page's, a redirect's or a picture's, passes
 * `isPublicAddress`: never Zeke's own zone or the server's own public
 * origin, never a name that resolves to any private address.
 *
 * A doc's preview block reads its page the same way, but in the request
 * ({@link LinkPreviews.readDocPage}): the editor waits for the card. The
 * switch comes first (`findDocLinkPreviewWork`: nothing is fetched while
 * it is off), the read is counted against the editor as a message's page
 * against its author, and a read another request is making is waited for
 * within {@link waitBudget}. A doc's pictures go through
 * {@link LinkPreviews.pictureAt} once the doc's list said the page is the
 * reader's to see, and the public page's through
 * {@link LinkPreviews.cachedPictureAt}, which only ever reads the cache: an
 * anonymous visitor never makes the server fetch anything.
 *
 * {@link LinkPreviews.sweep}, from the hourly cron, removes the pages no
 * message links any more (`sweepLinkPreviewPages`) and the person counts
 * whose window ended (`pruneLinkPreviewUserReads`).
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
const waitBudget = Duration.seconds(4);

/** How often it looks while it waits. */
const waitStep = Duration.millis(500);

/** How long the pictures' cache keeps a picture, and a refused fetch. */
const pictureLifetimes = {
  pictureCacheControl: "public, max-age=86400",
  refusedSeconds: refusedPictureSeconds,
};

/** What `accept` a page's read sends. */
const pageAccept = "text/html, application/xhtml+xml;q=0.9";

/** The answer types read as a page. */
const pageTypes = new Set(["text/html", "application/xhtml+xml"]);

/** A claimed size, written as a page writes it, as a number; else `undefined`. */
const claimedSide = (raw: string | undefined) =>
  raw === undefined || !/^\s*[0-9]{1,5}\s*$/.test(raw) ? undefined : Number(raw.trim());

/**
 * An address of the head (its character references decoded, as a
 * browser reads an attribute), resolved against the page's, when the
 * rule allows it; else `undefined`.
 */
const addressIn = (raw: string | undefined, pageUrl: string) => {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return publicWebAddress(new URL(decodeEntities(raw).trim(), pageUrl).href);
  } catch {
    return undefined;
  }
};

/**
 * What a preview keeps of a page's head, read at `pageUrl` (the address
 * after redirects): `null` when it has neither a title nor a description.
 */
export const previewOfHead = (head: PageHead, pageUrl: string): LinkPreviewContent | null => {
  const title = plainPreviewText(head.title, linkPreviewTitleMaxLength);
  const description = plainPreviewText(head.description, linkPreviewDescriptionMaxLength);
  if (title === null && description === null) {
    return null;
  }
  const siteName = plainPreviewText(head.siteName, linkPreviewSiteNameMaxLength);
  const imageUrl = addressIn(head.image, pageUrl);
  const iconUrl = addressIn(head.icon, pageUrl);
  const size =
    imageUrl === undefined
      ? undefined
      : previewImageSize(claimedSide(head.imageWidth), claimedSide(head.imageHeight));
  return {
    ...(siteName === null ? {} : { siteName }),
    ...(title === null ? {} : { title }),
    ...(description === null ? {} : { description }),
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...(iconUrl === undefined ? {} : { iconUrl }),
    ...(size === undefined ? {} : { imageWidth: size.width, imageHeight: size.height }),
  };
};

/** How a picture of `rendition` is fetched and read back from the cache. */
const pictureRulesOf = (
  rendition: LinkPreviewPicture,
  deps: Pick<PublicFetchDeps, "resolve" | "ownHost">,
): PictureRules => ({
  isAllowed: isPublicAddress(deps),
  kinds: fileKinds,
  maxBytes: rendition === "image" ? linkPreviewImageMaxBytes : linkPreviewIconMaxBytes,
  redirects: previewRedirects,
  timeout: pictureTimeout,
  headers: previewHeaders,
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

/** The cache key of `address` as a picture of the workspace: its digest, never the address. */
const cacheKeyOf = (workspaceId: string, picture: LinkPreviewPicture, address: string) =>
  Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
    const hex = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return `${pictureCacheOrigin}/link-preview-pictures/${workspaceId}/${picture}/${hex}`;
  });

/** What the service reaches: `fetch`, a resolver, and the pictures' cache. */
export interface LinkPreviewsOptions {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: HostResolver;
  readonly cache?: PictureCache;
  /** The server's own public origin: its host, and every name under it, is never fetched. */
  readonly publicOrigin: string;
  /** For tests: the sweep acts only on these workspaces' pages (see {@link LinkPreviews.sweep}). */
  readonly sweepOnly?: ReadonlyArray<string>;
}

/** The message whose pages are read: our own row ids, who wrote it, and its channel's visibility. */
export interface PagesToRead extends LinkPreviewPlace {
  /** `null` for someone only in Slack, whose messages have Slack's unfurls. */
  readonly authorUserId: string | null;
  readonly visibility: "public" | "private";
}

/**
 * The pages to read of `message`, saved in the channel `place` names:
 * our own row ids, its author (none for someone only in Slack), and the
 * channel's visibility.
 */
export const pagesToReadOf = (
  place: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly visibility: "public" | "private";
  },
  message: { readonly id: string; readonly author: { readonly userId: string } | null },
): PagesToRead => ({
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  messageId: message.id,
  authorUserId: message.author?.userId ?? null,
  visibility: place.visibility,
});

/** What the reads need of the rooms. */
export type PreviewRooms = Pick<Rooms["Service"], "admitLinkPreview" | "tell" | "inBackground">;

/** What the hourly sweep did, counts only. */
export interface LinkPreviewsSwept {
  readonly pagesRemoved: number;
  readonly pagesKept: number;
  readonly countsRemoved: number;
}

export class LinkPreviews extends Context.Service<
  LinkPreviews,
  {
    /**
     * Reads the pages of the message at `place` that need a read, and
     * stamps it when done (see the top of this file). Never fails: every
     * failure is logged as a fixed sentence. Run it in the background
     * (`Rooms.inBackground`): it can take seconds.
     */
    readonly readPages: (place: PagesToRead, rooms: PreviewRooms) => Effect.Effect<void>;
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
      rooms: PreviewRooms,
    ) => Effect.Effect<Option.Option<Picture>, ChannelNotFound | WorkspacesUnavailable>;
    /**
     * Reads the workspace's page of `url` (already `linkPreviewUrlOf`'s
     * form) for a preview block of the doc `access` names, before it is
     * listed: `off`, with nothing fetched, while the workspace shows no
     * previews; else `done` once the page holds a read, or a read was not
     * let through (the editor's limit) or did not finish in time: the
     * listing then finds what the row holds, or no row. Fails only when
     * the database cannot answer.
     */
    readonly readDocPage: (
      access: DocAccess,
      url: string,
      rooms: PreviewRooms,
    ) => Effect.Effect<"off" | "done", WorkspacesUnavailable>;
    /**
     * The picture at `address` (the image or icon of a page a doc lists,
     * which the caller checked the reader may see), from the cache, else
     * fetched and counted against the reader as a message preview's is;
     * `None` for anything that cannot be served.
     */
    readonly pictureAt: (
      reader: { readonly workspaceId: string; readonly userId: string },
      picture: LinkPreviewPicture,
      address: string,
      rooms: PreviewRooms,
    ) => Effect.Effect<Option.Option<Picture>>;
    /**
     * The picture at `address` from the cache alone, for the public page:
     * never a fetch, so `None` whenever no reader of the doc fetched it
     * within the cache's day.
     */
    readonly cachedPictureAt: (
      workspaceId: string,
      picture: LinkPreviewPicture,
      address: string,
    ) => Effect.Effect<Option.Option<Picture>>;
    /**
     * The hourly sweep: removes expired pages no message links, a bounded
     * number a run, and the person counts whose window ended. Fails only
     * when the database cannot answer.
     */
    readonly sweep: Effect.Effect<LinkPreviewsSwept, WorkspacesUnavailable>;
  }
>()("@zeke/server/LinkPreviews") {
  /** For a server without a database, and tests about something else: no page read, no picture served. */
  static readonly none = LinkPreviews.of({
    readPages: () => Effect.void,
    picture: () => Effect.succeedNone,
    readDocPage: () => Effect.succeed("off"),
    pictureAt: () => Effect.succeedNone,
    cachedPictureAt: () => Effect.succeedNone,
    sweep: Effect.succeed({ pagesRemoved: 0, pagesKept: 0, countsRemoved: 0 }),
  });

  static readonly fromDatabase = (database: Database["Service"], options: LinkPreviewsOptions) => {
    const run = runOn(database);
    const cache = options.cache ?? noPictureCache;
    const deps: PublicFetchDeps = {
      fetch: options.fetch,
      resolve: options.resolve,
      ownHost: new URL(options.publicOrigin).hostname,
    };

    /**
     * Counts one fetch of `kind` for `userId`: in the workspace's room
     * first (memory, no database call for what it refuses), then across
     * every workspace (`admitLinkPreviewUserFetch`). A database that cannot
     * answer refuses it, as a room that cannot.
     */
    const admit = (
      rooms: PreviewRooms,
      workspaceId: string,
      userId: string,
      kind: LinkPreviewFetch,
    ): Effect.Effect<boolean> =>
      rooms
        .admitLinkPreview(workspaceId, userId, kind)
        .pipe(
          Effect.flatMap((admitted) =>
            admitted
              ? run(admitLinkPreviewUserFetch(userId, kind, linkPreviewLimits[kind])).pipe(
                  Effect.orElseSucceed(() => false),
                )
              : Effect.succeed(false),
          ),
        );

    /** Reads the page at `url`: what a preview keeps of it, or `null`. */
    const readPage = (url: string): Effect.Effect<LinkPreviewContent | null> =>
      fetchPublic(deps, url, pageAccept).pipe(
        Effect.flatMap(({ response, url: pageUrl }) => {
          const contentType = response.headers.get("content-type");
          const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
          const body = response.body;
          if (!pageTypes.has(type) || body === null) {
            return cancelBody(response).pipe(Effect.as(null));
          }
          // The time limit's interruption aborts the signal, which cancels the read.
          return Effect.tryPromise({
            try: (signal) =>
              readHeadText(body, pageMaxBytes, signal, charsetOfContentType(contentType)),
            catch: () => null,
          }).pipe(Effect.map((text) => previewOfHead(readPageHead(text), pageUrl)));
        }),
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

    const readPages = (place: PagesToRead, rooms: PreviewRooms): Effect.Effect<void> =>
      Effect.gen(function* () {
        const work = yield* run(findLinkPreviewWork(place));
        if (work.toRead.length === 0 && work.beingRead.length === 0) {
          return;
        }
        const author = place.authorUserId;
        const allowed = yield* Effect.forEach(
          work.toRead,
          (url) =>
            author === null
              ? Effect.succeed({ url, allowed: false })
              : admit(rooms, place.workspaceId, author, "page").pipe(
                  Effect.map((admitted) => ({ url, allowed: admitted })),
                ),
          { concurrency: "unbounded" },
        );
        const admitted = allowed.flatMap((entry) => (entry.allowed ? [entry.url] : []));
        const refused = allowed.flatMap((entry) => (entry.allowed ? [] : [entry.url]));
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
          finishLinkPreviews(place, { urls: [...work.toRead, ...work.beingRead], skipped }),
        );
        if (finished !== null) {
          yield* rooms.tell(
            place.workspaceId,
            quietChange({ ...place, visibility: finished.visibility }, finished.change),
          );
        }
      }).pipe(
        Effect.catchCause(() => Effect.logWarning("Reading a message's link previews failed.")),
      );

    /** The cached picture at `address`: `undefined` when the cache has no word of it. */
    const cachedAt = (workspaceId: string, picture: LinkPreviewPicture, address: string) =>
      Effect.gen(function* () {
        const rules = pictureRulesOf(picture, deps);
        const key = yield* cacheKeyOf(workspaceId, picture, address);
        const cached = yield* readCachedPicture(cache, key, rules);
        return {
          rules,
          key,
          found:
            cached === undefined
              ? undefined
              : cached.kind === "picture"
                ? Option.fromUndefinedOr(drawable(cached.picture))
                : Option.none<Picture>(),
        };
      });

    /** The picture at `address` for `reader`: the cache, else a counted fetch kept in it. */
    const pictureAt = (
      reader: { readonly workspaceId: string; readonly userId: string },
      picture: LinkPreviewPicture,
      address: string,
      rooms: PreviewRooms,
    ) =>
      Effect.gen(function* () {
        const { rules, key, found } = yield* cachedAt(reader.workspaceId, picture, address);
        if (found !== undefined) {
          return found;
        }
        if (!(yield* admit(rooms, reader.workspaceId, reader.userId, "picture"))) {
          return Option.none<Picture>();
        }
        const fetched = drawable(
          yield* fetchPicture(options.fetch, address, rules).pipe(
            Effect.orElseSucceed(() => undefined),
          ),
        );
        // Kept after the answer, as the bot posts' icons are.
        yield* rooms.inBackground(putCachedPicture(cache, key, fetched, pictureLifetimes));
        return Option.fromUndefinedOr(fetched);
      });

    const readDocPage = (access: DocAccess, url: string, rooms: PreviewRooms) =>
      Effect.gen(function* () {
        const work = yield* run(findDocLinkPreviewWork(access, url));
        if (work === "off") {
          return "off" as const;
        }
        if (work === "read" && (yield* admit(rooms, access.workspaceId, access.userId, "page"))) {
          const claimed = yield* run(claimLinkPreviewPages(access.workspaceId, [url]));
          if (claimed.includes(url)) {
            const page = yield* readPage(url);
            yield* run(saveLinkPreviewPage(access.workspaceId, url, page));
            return "done" as const;
          }
          // A read another request took first.
          yield* waitForReads(access.workspaceId, [url]);
        } else if (work === "wait") {
          yield* waitForReads(access.workspaceId, [url]);
        }
        return "done" as const;
      }).pipe(Effect.catchTags(databaseFailures));

    return LinkPreviews.of({
      readPages,
      picture: (access, input, rooms) =>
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
          return yield* pictureAt(access, input.picture, address, rooms);
        }),
      readDocPage,
      pictureAt,
      cachedPictureAt: (workspaceId, picture, address) =>
        cachedAt(workspaceId, picture, address).pipe(
          Effect.map(({ found }) => found ?? Option.none<Picture>()),
        ),
      sweep: Effect.gen(function* () {
        const pages = yield* run(
          sweepLinkPreviewPages(
            options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly },
          ),
        );
        const countsRemoved = yield* run(pruneLinkPreviewUserReads());
        yield* Effect.logInfo("Swept link previews.").pipe(
          Effect.annotateLogs({
            pagesRemoved: pages.removed,
            pagesKept: pages.kept,
            countsRemoved,
          }),
        );
        return { pagesRemoved: pages.removed, pagesKept: pages.kept, countsRemoved };
      }).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
