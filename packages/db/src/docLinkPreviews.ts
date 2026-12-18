import { docMaxLinkPreviewsPerDoc } from "@zeke/shared/docLinkPreviewRules";
import {
  canEditWithDocRole,
  docKindListsLinkPreviews,
  docMediaFormatVersion,
  isValidDocPublicLinkToken,
} from "@zeke/shared/docRules";
import { and, asc, count, eq, inArray, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import {
  type DocAccess,
  type DocFormatRaised,
  DocRoleNotAllowed,
  lockDocForEdit,
  NoDocAccess,
  raiseDocFormatVersion,
} from "./docs.ts";
import { readHasExpired, readIsLost, readIsOut } from "./linkPreviewRows.ts";
import { docOfPublicLink, isLivePublicLink } from "./docPublicLinkRows.ts";
import { docLinkPreviews, docPublicLinks, docs, linkPreviewPages, workspaces } from "./schema.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";

/**
 * Link previews in docs (the `doc_link_previews` table in `schema.ts`). A
 * doc's preview block names a page the server read for the workspace
 * (`link_preview_pages`, the same row its messages read) by the page's id;
 * the doc's list of pages is what lets a reader of the doc see it.
 *
 * - **Listing.** After the server read (or found cached) a link's page
 *   with the message previews' own steps (`claimLinkPreviewPages`,
 *   `saveLinkPreviewPage`), an editor lists it on the doc with
 *   {@link attachDocLinkPreview}, which raises the doc's stored format to
 *   `docMediaFormatVersion`. The page is found by the link, in the doc's
 *   workspace only, so no request names a page of its own choosing.
 * - **Reading.** Anyone who may open the doc reads a page it lists
 *   ({@link findDocLinkPreviewPage}, {@link listDocLinkPreviewPages},
 *   {@link listDocLinkPreviewPagesForUrls});
 *   anyone with its public link does by the link's token
 *   ({@link findPublicDocLinkPreviewPage}, {@link listPublicDocLinkPreviewPages}).
 *   A page the doc does not list is never answered, whatever the
 *   workspace's messages hold.
 * - The workspace's "Show link previews" switch holds here as for
 *   messages: off, nothing is listed or answered.
 * - A listed page is never swept (`sweepLinkPreviewPages`); its rows go
 *   with the doc or the workspace.
 *
 * Nothing here logs, or puts in an error, a link, a text or an id.
 */

/** The doc lists no such page, or the workspace shows no link previews: one answer for every case. */
export class DocLinkPreviewNotFound extends Schema.TaggedError<
  DocLinkPreviewNotFound,
  { readonly brand: unique symbol }
>()("DocLinkPreviewNotFound", {}) {}

/** The doc already lists `docMaxLinkPreviewsPerDoc` pages. */
export class DocLinkPreviewLimitReached extends Schema.TaggedError<
  DocLinkPreviewLimitReached,
  { readonly brand: unique symbol }
>()("DocLinkPreviewLimitReached", {}) {}

/** A page a doc lists, as the workspace's row of it holds it. */
export interface DocLinkPreviewPage {
  readonly id: string;
  /** The workspace whose read it is: the server's key for its pictures' cache, never answered. */
  readonly workspaceId: string;
  readonly url: string;
  /** `loading` while a first read is out, `ready` with something to show, `none` without. */
  readonly state: "loading" | "ready" | "none";
  readonly siteName: string | null;
  readonly title: string | null;
  readonly description: string | null;
  /** The page's image and its site's icon, for the server to fetch: never answered to an app. */
  readonly imageUrl: string | null;
  readonly iconUrl: string | null;
  readonly imageWidth: number | null;
  readonly imageHeight: number | null;
  readonly fetchedAt: Date | null;
  /** When the page may be read again (a day after a ready read, an hour after none). */
  readonly expiresAt: Date | null;
}

/** What {@link attachDocLinkPreview} answers: the page, and the doc's stored format now. */
export interface DocLinkPreviewAttached extends DocFormatRaised {
  readonly page: DocLinkPreviewPage;
}

const pageColumns = {
  id: linkPreviewPages.id,
  workspaceId: linkPreviewPages.workspaceId,
  url: linkPreviewPages.url,
  state: linkPreviewPages.state,
  siteName: linkPreviewPages.siteName,
  title: linkPreviewPages.title,
  description: linkPreviewPages.description,
  imageUrl: linkPreviewPages.imageUrl,
  iconUrl: linkPreviewPages.iconUrl,
  imageWidth: linkPreviewPages.imageWidth,
  imageHeight: linkPreviewPages.imageHeight,
  fetchedAt: linkPreviewPages.fetchedAt,
  expiresAt: linkPreviewPages.expiresAt,
};

/** The rows of the doc `access` names: its primary key's first two columns. */
const listedOn = (access: DocAccess) =>
  and(eq(docLinkPreviews.workspaceId, access.workspaceId), eq(docLinkPreviews.docId, access.docId));

/** The pages the doc `access` names lists, matching `where`, in its workspace, while it shows previews. */
const readListedPages = (access: DocAccess, where: SQL | undefined) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select(pageColumns)
      .from(docLinkPreviews)
      .innerJoin(
        linkPreviewPages,
        and(
          eq(linkPreviewPages.id, docLinkPreviews.pageId),
          eq(linkPreviewPages.workspaceId, docLinkPreviews.workspaceId),
        ),
      )
      .innerJoin(workspaces, eq(workspaces.id, docLinkPreviews.workspaceId))
      .where(and(listedOn(access), eq(workspaces.linkPreviews, true), where))
      .orderBy(asc(linkPreviewPages.url))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The pages the doc whose public link is `token` lists, matching `where`, as {@link readListedPages}. */
const readPublicListedPages = (token: string, where: SQL | undefined) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select(pageColumns)
      .from(docPublicLinks)
      .innerJoin(docs, docOfPublicLink)
      .innerJoin(workspaces, eq(workspaces.id, docPublicLinks.workspaceId))
      .innerJoin(
        docLinkPreviews,
        and(
          eq(docLinkPreviews.workspaceId, docPublicLinks.workspaceId),
          eq(docLinkPreviews.docId, docPublicLinks.docId),
        ),
      )
      .innerJoin(
        linkPreviewPages,
        and(
          eq(linkPreviewPages.id, docLinkPreviews.pageId),
          eq(linkPreviewPages.workspaceId, docLinkPreviews.workspaceId),
        ),
      )
      .where(and(isLivePublicLink(token), eq(workspaces.linkPreviews, true), where))
      .orderBy(asc(linkPreviewPages.url))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Lists the workspace's page of `url` on the doc `access` names, for its
 * owner or an editor ({@link DocRoleNotAllowed} otherwise, as their role
 * reads under the doc's lock), and raises the doc's stored format to
 * `docMediaFormatVersion`. The page must already have a row (the server
 * claims the read first): {@link DocLinkPreviewNotFound} when it has none
 * or the workspace's switch is off, and for a deck or workbook, which
 * lists none (`docKindListsLinkPreviews`). Listing a page the doc lists
 * already changes nothing; a new one past `docMaxLinkPreviewsPerDoc` is
 * refused with {@link DocLinkPreviewLimitReached}, counted under the
 * doc's lock.
 */
export const attachDocLinkPreview = (
  access: DocAccess,
  url: string,
): Effect.Effect<
  DocLinkPreviewAttached,
  | DocLinkPreviewNotFound
  | DocLinkPreviewLimitReached
  | DocRoleNotAllowed
  | NoDocAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canEditWithDocRole(access.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    if (!docKindListsLinkPreviews(access.docKind)) {
      return yield* new DocLinkPreviewNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockDocForEdit(tx, access);
        // Held until the listing commits (`key share`): the sweep, which
        // skips locked rows, cannot delete the page between this read and
        // the insert.
        const [page] = yield* tx
          .select(pageColumns)
          .from(linkPreviewPages)
          .innerJoin(workspaces, eq(workspaces.id, linkPreviewPages.workspaceId))
          .where(
            and(
              eq(linkPreviewPages.workspaceId, locked.workspaceId),
              eq(linkPreviewPages.url, url),
              eq(workspaces.linkPreviews, true),
            ),
          )
          .for("key share", { of: linkPreviewPages })
          .pipe(Effect.mapError(toDatabaseError));
        if (page === undefined) {
          return yield* new DocLinkPreviewNotFound();
        }
        const [listed] = yield* tx
          .select({ pageId: docLinkPreviews.pageId })
          .from(docLinkPreviews)
          .where(and(listedOn(locked), eq(docLinkPreviews.pageId, page.id)))
          .pipe(Effect.mapError(toDatabaseError));
        if (listed === undefined) {
          const [existing] = yield* tx
            .select({ pages: count() })
            .from(docLinkPreviews)
            .where(listedOn(locked))
            .pipe(Effect.mapError(toDatabaseError));
          if ((existing?.pages ?? 0) >= docMaxLinkPreviewsPerDoc) {
            return yield* new DocLinkPreviewLimitReached();
          }
          yield* tx
            .insert(docLinkPreviews)
            .values({ workspaceId: locked.workspaceId, docId: locked.docId, pageId: page.id })
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));
        }
        const format = yield* raiseDocFormatVersion(tx, locked, docMediaFormatVersion);
        return { page, ...format };
      }),
    );
  }).pipe(Effect.withSpan("attachDocLinkPreview"));

/** What {@link copyDocLinkPreviews} answers: how many pages it listed, and the target's format now. */
export interface DocLinkPreviewsCopied extends DocFormatRaised {
  readonly copied: number;
}

/** `urls` as an SQL `text[]`. */
const textArray = (urls: ReadonlyArray<string>) =>
  urls.length === 0
    ? sql`'{}'::text[]`
    : sql`array[${sql.join(
        urls.map((url) => sql`${url}`),
        sql`, `,
      )}]::text[]`;

/**
 * Lists on the doc `target` names the pages of `urls` that the doc
 * `source` names lists, for opening a version as a new doc: both in one
 * workspace, the person an editor of both ({@link DocRoleNotAllowed}
 * otherwise; the target's role is read again under its lock). A page the
 * source does not list is skipped, so a copy shows only what the original
 * did; at most `docMaxLinkPreviewsPerDoc` pages in all. Raises the
 * target's stored format to `docMediaFormatVersion` when it lists one; a
 * deck or workbook target lists none (`docKindListsLinkPreviews`). One
 * statement after the lock.
 */
export const copyDocLinkPreviews = (
  source: DocAccess,
  target: DocAccess,
  urls: ReadonlyArray<string>,
): Effect.Effect<
  DocLinkPreviewsCopied,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (source.workspaceId !== target.workspaceId || source.userId !== target.userId) {
      return yield* new NoDocAccess();
    }
    if (!canEditWithDocRole(source.docRole) || !canEditWithDocRole(target.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    const wanted = [...new Set(urls)];
    if (wanted.length === 0 || !docKindListsLinkPreviews(target.docKind)) {
      return { copied: 0, formatVersion: target.formatVersion, formatVersionUpgraded: false };
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockDocForEdit(tx, target);
        const rows = yield* tx
          .execute<{ readonly page_id: string }>(
            sql`insert into ${docLinkPreviews} (workspace_id, doc_id, page_id)
              select ${locked.workspaceId}::uuid, ${locked.docId}::uuid, listed.page_id
              from ${docLinkPreviews} as listed
              join ${linkPreviewPages} as page
                on page.id = listed.page_id and page.workspace_id = listed.workspace_id
              where listed.workspace_id = ${source.workspaceId}::uuid
                and listed.doc_id = ${source.docId}::uuid
                and page.url = any(${textArray(wanted)})
              order by page.url
              limit ${docMaxLinkPreviewsPerDoc}
              on conflict do nothing
              returning page_id`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (rows.length === 0) {
          return {
            copied: 0,
            formatVersion: locked.formatVersion,
            formatVersionUpgraded: false,
          };
        }
        const format = yield* raiseDocFormatVersion(tx, locked, docMediaFormatVersion);
        return { copied: rows.length, ...format };
      }),
    );
  }).pipe(Effect.withSpan("copyDocLinkPreviews"));

/**
 * What the server has to do before it lists the page of `url` on a doc
 * (see {@link findDocLinkPreviewWork}): nothing may be read (`off`, the
 * workspace's switch is off), the page was read and holds (`fresh`), it
 * needs a read (`read`: never read, a read lost, or expired with none
 * out), or its first read is out (`wait`).
 */
export type DocLinkPreviewWork = "off" | "fresh" | "read" | "wait";

/**
 * The work before listing the workspace's page of `url` (already
 * `linkPreviewUrlOf`'s form) on the doc `access` names, read as a
 * message's (`findLinkPreviewWork`): the switch first, so a workspace
 * that shows no previews never has a page read. One statement by primary
 * keys; it writes nothing and takes no role (the listing does).
 */
export const findDocLinkPreviewWork = (
  access: DocAccess,
  url: string,
): Effect.Effect<DocLinkPreviewWork, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{
        readonly previews_on: boolean;
        readonly state: string | null;
        readonly reading: boolean | null;
        readonly lost: boolean | null;
        readonly expired: boolean | null;
      }>(
        sql`select workspace.link_previews as previews_on, page.state,
            ${readIsOut(sql`page.fetching_since`)} as reading,
            ${readIsLost(sql`page.fetching_since`)} as lost,
            ${readHasExpired(sql`page.expires_at`)} as expired
          from ${workspaces} as workspace
          left join ${linkPreviewPages} as page
            on page.workspace_id = workspace.id and page.url = ${url}
          where workspace.id = ${access.workspaceId}::uuid`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || !row.previews_on) {
      return "off";
    }
    if (row.state === null || row.lost === true || (row.expired === true && row.reading !== true)) {
      return "read";
    }
    return row.state === "loading" && row.reading === true ? "wait" : "fresh";
  }).pipe(Effect.withSpan("findDocLinkPreviewWork"));

/**
 * The page `pageId` the doc `access` names lists, for anyone who may open
 * it (viewers too); {@link DocLinkPreviewNotFound} for any other id, or
 * while the workspace's switch is off. One statement by primary keys.
 */
export const findDocLinkPreviewPage = (
  access: DocAccess,
  pageId: string,
): Effect.Effect<DocLinkPreviewPage, DocLinkPreviewNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(pageId)) {
      return yield* new DocLinkPreviewNotFound();
    }
    const [page] = yield* readListedPages(access, eq(docLinkPreviews.pageId, pageId));
    return page ?? (yield* new DocLinkPreviewNotFound());
  }).pipe(Effect.withSpan("findDocLinkPreviewPage"));

/**
 * Every page the doc `access` names lists, by link, for anyone who may
 * open it (viewers and commenters too): what its preview blocks show.
 * Empty while the workspace's switch is off. One statement by the doc's
 * primary key; bounded by `docMaxLinkPreviewsPerDoc`.
 */
export const listDocLinkPreviewPages = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<DocLinkPreviewPage>, DatabaseError, Database> =>
  readListedPages(access, undefined).pipe(Effect.withSpan("listDocLinkPreviewPages"));

/**
 * The pages of `urls` the doc `access` names lists, for anyone who may
 * open it, by link: what the doc's preview blocks of those links show.
 * Empty while the workspace's switch is off.
 */
export const listDocLinkPreviewPagesForUrls = (
  access: DocAccess,
  urls: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<DocLinkPreviewPage>, DatabaseError, Database> =>
  urls.length === 0
    ? Effect.succeed([])
    : readListedPages(access, inArray(linkPreviewPages.url, [...new Set(urls)])).pipe(
        Effect.withSpan("listDocLinkPreviewPagesForUrls"),
      );

/**
 * The page `pageId` the doc whose public link is `token` lists, while its
 * workspace allows public links and shows link previews, or `null` for
 * anything else. The token is the capability; a token or an id not of its
 * form is never sent to Postgres.
 */
export const findPublicDocLinkPreviewPage = (
  token: string,
  pageId: string,
): Effect.Effect<DocLinkPreviewPage | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isValidDocPublicLinkToken(token) || !uuidShape.test(pageId)) {
      return null;
    }
    const [page] = yield* readPublicListedPages(token, eq(docLinkPreviews.pageId, pageId));
    return page ?? null;
  }).pipe(Effect.withSpan("findPublicDocLinkPreviewPage"));

/**
 * Every page the doc whose public link is `token` lists, by link, for the
 * public page to draw its preview blocks; empty for a token of no link,
 * or while its workspace's switches are off.
 */
export const listPublicDocLinkPreviewPages = (
  token: string,
): Effect.Effect<ReadonlyArray<DocLinkPreviewPage>, DatabaseError, Database> =>
  isValidDocPublicLinkToken(token)
    ? readPublicListedPages(token, undefined).pipe(Effect.withSpan("listPublicDocLinkPreviewPages"))
    : Effect.succeed([]);
