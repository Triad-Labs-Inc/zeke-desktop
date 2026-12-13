import { type RetentionChoice, retentionForever } from "@zeke/shared/messageRetention";
import { type LinkPreviewPicture, maxLinkPreviewsPerMessage } from "@zeke/shared/linkPreviewRules";
import {
  canChangeLinkPreviews,
  canRemoveLinkPreview,
  type LinkPreviewRefusal,
} from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
  uuidArray,
} from "./Database.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import { lockChannelRow } from "./channelRowLock.ts";
import {
  type ChannelMessage,
  checkCanRead,
  selectMessages,
  toChannelMessage,
} from "./messageRows.ts";
import {
  docLinkPreviews,
  type LinkPreviewContent,
  linkPreviewPages,
  messages,
  type StoredLinkPreview,
  workspaces,
} from "./schema.ts";
import {
  readHasExpired,
  readIsLost,
  readIsOut,
  stampLinkPreviews,
  storedLinkPreviewsOfRow,
} from "./linkPreviewRows.ts";
import {
  iconVersionOf,
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Link previews (`linkPreviewRules.ts` in `@zeke/shared` holds the limits,
 * `apps/server/src/linkPreviews` fetches).
 *
 * - A message keeps its previews in `messages.link_previews`
 *   ({@link StoredLinkPreview}): the first three different links of its
 *   text (`linkPreviewUrlsOf`), written by the send's own insert and by an
 *   edit's own update, so a message without links costs no statement more;
 *   or, for a message from Slack, Slack's own unfurls, written by the
 *   Slack writer. An edit keeps the previews of the links it keeps (a
 *   removed one stays removed) and drops the others'; a delete clears
 *   them.
 * - What the server read of a page is the workspace's
 *   `link_preview_pages` row of the link, shared by every message of the
 *   workspace that links it, never by another workspace's. Reads take it
 *   in the page's one statement, only for a row with previews
 *   ({@link linkPreviewsOf}), with the workspace's switch.
 * - After a send or an edit, the server reads the pages in the background,
 *   acting for nobody on our own rows (the `place` ids of the message it
 *   just wrote): {@link findLinkPreviewWork} says what to read,
 *   {@link claimLinkPreviewPages} takes the reads no one else is making,
 *   {@link saveLinkPreviewPage} keeps each result, and
 *   {@link finishLinkPreviews} stamps the message with the channel's next
 *   change under the channel lock, so apps read it again quietly. A link
 *   the person's limit did not let through is marked `skipped` on that
 *   message alone.
 * - A preview is `loading` while its page's first read is out (a minute at
 *   most), or, with no row at all, for a minute after the message was
 *   written or edited; after that, nothing shows. So a read that was lost
 *   (a crash, a timeout) never leaves a placeholder for good.
 * - The author's "Remove preview" and "Show previews"
 *   ({@link setLinkPreviewRemoved}) change the message like a reaction
 *   does: the channel's next change, under the channel lock, and nothing
 *   else (no text, `edited_at` or `edit_id`).
 * - The workspace's switch ({@link setWorkspaceLinkPreviews}, owners and
 *   admins): off, reads answer no preview and the server reads no page.
 *
 * Nothing here logs, or puts in an error, a link, a text or an id.
 */

/** `urls` as an SQL `text[]`. */
const textArray = (urls: ReadonlyArray<string>) =>
  urls.length === 0
    ? sql`'{}'::text[]`
    : sql`array[${sql.join(
        urls.map((url) => sql`${url}`),
        sql`, `,
      )}]::text[]`;

// ---------------------------------------------------------------------------
// The workspace's switch.

/** What {@link setWorkspaceLinkPreviews} answers: the workspace, and whether the switch moved. */
export interface WorkspaceLinkPreviewsSet {
  readonly workspace: WorkspaceOfMember;
  readonly changed: boolean;
}

/**
 * Turns the workspace's "Show link previews" on or off, for an owner or
 * admin (`canChangeLinkPreviews`, asked of the actor's row locked and read
 * again), else {@link WorkspaceRoleNotAllowed}. One statement after the
 * lock; `changed` says whether it moved.
 */
export const setWorkspaceLinkPreviews = (
  member: WorkspaceMember,
  on: boolean,
): Effect.Effect<
  WorkspaceLinkPreviewsSet,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canChangeLinkPreviews(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [row] = yield* tx
          .execute<{
            readonly id: string;
            readonly name: string;
            readonly message_retention: RetentionChoice | null;
            readonly public_doc_links_enabled: boolean;
            readonly icon_version: number | null;
            readonly changed: boolean;
          }>(
            sql`with before as (
                select link_previews from ${workspaces} where id = ${member.workspaceId}::uuid
              )
              update ${workspaces} set link_previews = ${on}
              where id = ${member.workspaceId}::uuid
              returning id, name, message_retention, public_doc_links_enabled,
                ${iconVersionOf} as icon_version,
                (select link_previews from before) <> ${on} as changed`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          // The actor's row was locked, and a member row exists only with its workspace.
          return yield* Effect.die(new Error("A workspace vanished while setting its previews."));
        }
        return {
          workspace: {
            id: row.id,
            name: row.name,
            role: actor.role,
            linkPreviews: on,
            messageRetention: row.message_retention ?? retentionForever,
            publicDocLinksEnabled: row.public_doc_links_enabled,
            iconVersion: row.icon_version,
          },
          changed: row.changed,
        };
      }),
    );
  }).pipe(Effect.withSpan("setWorkspaceLinkPreviews"));

// ---------------------------------------------------------------------------
// The author's Remove preview and Show previews.

/**
 * The message is not a message of this channel that shows previews: an
 * unknown id, an id that is not a uuid, another channel's message, or a
 * deleted one. One error for all, as for an edit.
 */
export class LinkPreviewMessageNotFound extends Schema.TaggedError<
  LinkPreviewMessageNotFound,
  { readonly brand: unique symbol }
>()("LinkPreviewMessageNotFound", {}) {}

/** The person may not change this message's previews (`canRemoveLinkPreview`), and why. */
export class LinkPreviewNotRemovable extends Schema.TaggedError<
  LinkPreviewNotRemovable,
  { readonly brand: unique symbol }
>()("LinkPreviewNotRemovable", {
  reason: Schema.Literals([
    "not-author",
    "from-slack",
    "not-text",
  ] satisfies ReadonlyArray<LinkPreviewRefusal>),
}) {}

/** What {@link setLinkPreviewRemoved} answers. */
export interface LinkPreviewsSet {
  /** The message as it is now, read after the commit. */
  readonly message: ChannelMessage;
  /** The change it took, or `null` when nothing changed: the room is told only then. */
  readonly change: number | null;
}

/**
 * The author's "Remove preview" of the link `url` (its previews of that
 * link are marked removed, for everyone), or with `url: null` "Show
 * previews" (every removed preview of the message comes back), in one
 * transaction after `lockChannel`. Checked in this order: a message that
 * is not one of this channel, or deleted, fails with
 * {@link LinkPreviewMessageNotFound}; a history line, someone else's
 * message (owners and admins included) and a message from Slack fail with
 * {@link LinkPreviewNotRemovable}; an author who may no longer post there
 * fails with {@link WorkspaceRoleNotAllowed}, as for an edit. A request
 * that changes nothing (a link with no preview, or one already removed)
 * takes no change number. Nothing goes to Slack.
 */
export const setLinkPreviewRemoved = (
  access: ChannelAccess,
  input: { readonly messageId: string; readonly url: string | null },
): Effect.Effect<
  LinkPreviewsSet,
  | NotAWorkspaceMember
  | NoChannelAccess
  | ChannelArchived
  | LinkPreviewMessageNotFound
  | LinkPreviewNotRemovable
  | WorkspaceRoleNotAllowed
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const change = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!uuidShape.test(input.messageId)) {
          return yield* new LinkPreviewMessageNotFound();
        }
        const [row] = yield* tx
          .select({
            kind: messages.kind,
            authorUserId: messages.authorUserId,
            slackAuthorId: messages.slackAuthorId,
            deletedAt: messages.deletedAt,
            linkPreviews: messages.linkPreviews,
          })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, access.workspaceId),
              eq(messages.channelId, access.channelId),
              eq(messages.id, input.messageId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined || row.deletedAt !== null) {
          return yield* new LinkPreviewMessageNotFound();
        }
        if (row.kind !== "text") {
          return yield* new LinkPreviewNotRemovable({ reason: "not-text" });
        }
        const isAuthor = row.authorUserId === actor.userId;
        const fromSlack = row.slackAuthorId !== null;
        if (
          !canRemoveLinkPreview({
            isAuthor,
            isInChannel: actor.isInChannel,
            isArchived: channel.isArchived,
            fromSlack,
          })
        ) {
          // Why, in the order the rule reads it: Slack's, someone else's, an
          // archived channel, or an author who may no longer post there.
          if (fromSlack || !isAuthor) {
            return yield* new LinkPreviewNotRemovable({
              reason: fromSlack ? "from-slack" : "not-author",
            });
          }
          return yield* channel.isArchived ? new ChannelArchived() : new WorkspaceRoleNotAllowed();
        }
        const before = storedLinkPreviewsOfRow(row.linkPreviews) ?? [];
        const after = before.map((preview): StoredLinkPreview => {
          if (input.url === null) {
            if (preview.removed !== true) {
              return preview;
            }
            const { removed: _removed, ...shown } = preview;
            return shown;
          }
          return preview.url === input.url && preview.removed !== true
            ? { ...preview, removed: true }
            : preview;
        });
        if (after.every((preview, index) => preview === before[index])) {
          return null;
        }
        return yield* stampLinkPreviews(
          tx,
          {
            workspaceId: access.workspaceId,
            channelId: access.channelId,
            messageId: input.messageId,
          },
          after,
        );
      }),
    );
    const [saved] = yield* selectMessages(drizzle, access, eq(messages.id, input.messageId)).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (saved === undefined) {
      // Only the deletion of its channel or workspace deletes a message row.
      return yield* new LinkPreviewMessageNotFound();
    }
    return { message: yield* toChannelMessage(drizzle, access, saved), change };
  }).pipe(Effect.withSpan("setLinkPreviewRemoved"));

// ---------------------------------------------------------------------------
// The server's reads of pages, for nobody, on our own rows.

/** The message whose previews the server reads: ids it just wrote, from our rows. */
export interface LinkPreviewPlace {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
}

/** What {@link findLinkPreviewWork} found to do for a message. */
export interface LinkPreviewWork {
  /** Its links whose page has never been read, or may be read again (expired, or a read lost). */
  readonly toRead: ReadonlyArray<string>;
  /** Its links whose first read someone else is making now. */
  readonly beingRead: ReadonlyArray<string>;
  /** Of `toRead`, the links whose page was read before: they show what that read gave meanwhile. */
  readonly settled: ReadonlyArray<string>;
}

/** No work: the switch is off, the message is gone, or it has no page to read. */
const noWork: LinkPreviewWork = { toRead: [], beingRead: [], settled: [] };

/**
 * What the server has to read for the message at `place`: nothing when
 * the workspace's switch is off or the message is deleted; else, of its
 * `page` previews not removed or skipped, the links whose row is missing,
 * expired with no read out, or whose read was lost (`toRead`), and those
 * whose first read is out (`beingRead`). Two statements, each by primary
 * keys.
 */
export const findLinkPreviewWork = (
  place: LinkPreviewPlace,
): Effect.Effect<LinkPreviewWork, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(place.messageId)) {
      return noWork;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ linkPreviews: messages.linkPreviews, on: workspaces.linkPreviews })
      .from(messages)
      .innerJoin(workspaces, eq(workspaces.id, messages.workspaceId))
      .where(
        and(
          eq(messages.workspaceId, place.workspaceId),
          eq(messages.channelId, place.channelId),
          eq(messages.id, place.messageId),
          sql`${messages.deletedAt} is null`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || !row.on) {
      return noWork;
    }
    const urls = (storedLinkPreviewsOfRow(row.linkPreviews) ?? []).flatMap((preview) =>
      preview.source === "page" && preview.removed !== true && preview.skipped !== true
        ? [preview.url]
        : [],
    );
    if (urls.length === 0) {
      return noWork;
    }
    const rows = yield* drizzle
      .execute<{
        readonly url: string;
        readonly state: string;
        readonly reading: boolean;
        readonly lost: boolean;
        readonly expired: boolean;
      }>(
        sql`select url, state,
            ${readIsOut(linkPreviewPages.fetchingSince)} as reading,
            ${readIsLost(linkPreviewPages.fetchingSince)} as lost,
            ${readHasExpired(linkPreviewPages.expiresAt)} as expired
          from ${linkPreviewPages}
          where workspace_id = ${place.workspaceId}::uuid and url = any(${textArray(urls)})`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byUrl = new Map(rows.map((found) => [found.url, found]));
    const toRead: Array<string> = [];
    const beingRead: Array<string> = [];
    const settled: Array<string> = [];
    for (const url of urls) {
      const found = byUrl.get(url);
      if (found === undefined || found.lost || (found.expired && !found.reading)) {
        toRead.push(url);
        if (found !== undefined && found.state !== "loading") {
          settled.push(url);
        }
      } else if (found.state === "loading" && found.reading) {
        beingRead.push(url);
      }
    }
    return { toRead, beingRead, settled };
  }).pipe(Effect.withSpan("findLinkPreviewWork"));

/**
 * Takes the reads of `urls` in the workspace: a link with no row gets one
 * (`loading`), and a row expired with no read out, or whose read was
 * lost, is marked as being read again, keeping what it shows meanwhile.
 * Answers the links this call took; a link another read took first is
 * left out. One statement.
 */
export const claimLinkPreviewPages = (
  workspaceId: string,
  urls: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (urls.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly url: string }>(
        sql`insert into ${linkPreviewPages} as page (workspace_id, url, state, fetching_since)
          select ${workspaceId}::uuid, claimed.url, 'loading', now()
          from unnest(${textArray(urls)}) as claimed(url)
          on conflict (workspace_id, url) do update set fetching_since = now()
          where ${readIsLost(sql`page.fetching_since`)}
            or (page.fetching_since is null and ${readHasExpired(sql`page.expires_at`)})
          returning page.url`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.url);
  }).pipe(Effect.withSpan("claimLinkPreviewPages"));

/** How long a read is kept before a new message may read the page again. */
const readyLifetime = sql.raw("interval '1 day'");
const noneLifetime = sql.raw("interval '1 hour'");

/**
 * Keeps the read of `url` (`page`, or `null` for nothing to show) on the
 * workspace's row and ends its read. A read that found nothing over a row
 * that showed a preview keeps the preview, to be tried again in an hour:
 * one failed read never takes a preview away from every message. One
 * statement.
 */
export const saveLinkPreviewPage = (
  workspaceId: string,
  url: string,
  page: LinkPreviewContent | null,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const statement =
      page === null
        ? sql`update ${linkPreviewPages} set
            state = case when state = 'ready' then 'ready' else 'none' end,
            fetching_since = null, fetched_at = now(), expires_at = now() + ${noneLifetime}
          where workspace_id = ${workspaceId}::uuid and url = ${url}`
        : sql`update ${linkPreviewPages} set
            state = 'ready', fetching_since = null, fetched_at = now(),
            expires_at = now() + ${readyLifetime},
            site_name = ${page.siteName ?? null}, title = ${page.title ?? null},
            description = ${page.description ?? null}, image_url = ${page.imageUrl ?? null},
            icon_url = ${page.iconUrl ?? null}, image_width = ${page.imageWidth ?? null},
            image_height = ${page.imageHeight ?? null}
          where workspace_id = ${workspaceId}::uuid and url = ${url}`;
    yield* drizzle.execute(statement).pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("saveLinkPreviewPage"));

/**
 * Of `urls`, the links of the workspace whose first read is still out
 * (`loading`, read within the minute): what a message waits for. One
 * statement by primary keys.
 */
export const linkPreviewPagesBeingRead = (
  workspaceId: string,
  urls: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (urls.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly url: string }>(
        sql`select url from ${linkPreviewPages}
          where workspace_id = ${workspaceId}::uuid and url = any(${textArray(urls)})
            and state = 'loading' and ${readIsOut(linkPreviewPages.fetchingSince)}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.url);
  }).pipe(Effect.withSpan("linkPreviewPagesBeingRead"));

/** What {@link finishLinkPreviews} did: the change it gave the message, and the channel's visibility. */
export interface LinkPreviewsFinished {
  readonly change: number;
  readonly visibility: "public" | "private";
}

/**
 * Ends the server's reads for the message at `place`: marks its previews
 * of `skipped` links skipped, and gives it the channel's next change,
 * under the channel's lock (taken first), so apps read it again. Only
 * while it is not deleted and still has a `page` preview of one of
 * `urls` (an edit meanwhile may have dropped them): `null` otherwise.
 */
export const finishLinkPreviews = (
  place: LinkPreviewPlace,
  input: { readonly urls: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
): Effect.Effect<LinkPreviewsFinished | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (input.urls.length === 0 || !uuidShape.test(place.messageId)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx: Transaction) =>
      Effect.gen(function* () {
        const visibility = yield* lockChannelRow(tx, place.workspaceId, place.channelId);
        if (visibility === null) {
          return null;
        }
        const skipped = textArray(input.skipped);
        const change = yield* stampLinkPreviews(
          tx,
          place,
          sql`(
            select jsonb_agg(case
                when item.value ->> 'source' = 'page' and item.value ->> 'url' = any(${skipped})
                  then item.value || '{"skipped": true}'::jsonb
                else item.value end
              order by item.position)
            from jsonb_array_elements(${messages.linkPreviews}) with ordinality as item(value, position)
          )`,
          sql`${messages.deletedAt} is null
            and ${messages.linkPreviews} is not null
            and exists (
              select 1 from jsonb_array_elements(${messages.linkPreviews}) as kept(value)
              where kept.value ->> 'source' = 'page'
                and kept.value ->> 'url' = any(${textArray(input.urls)})
            )`,
        );
        return change === null ? null : { change, visibility };
      }),
    );
  }).pipe(Effect.withSpan("finishLinkPreviews"));

// ---------------------------------------------------------------------------
// The sweep of pages no message links any more.

/** How many rows of `link_preview_pages` one sweep looks at, at most. */
export const linkPreviewPagesPerSweep = 500;

/** What {@link sweepLinkPreviewPages} did. */
export interface LinkPreviewPagesSwept {
  /** Rows deleted: expired, linked by no message of their workspace and listed by no doc. */
  readonly removed: number;
  /** Rows looked at and kept, since a message still links them or a doc lists them. */
  readonly kept: number;
}

/**
 * What {@link sweepLinkPreviewPages} sets in its transaction before its
 * statement: no sequential scan. Postgres guesses that `@>` matches about
 * one message in a hundred, so for an `exists` it expects a sequential
 * scan to find one after a hundred rows and prefers it to the index; but
 * a page is linked by a handful of messages, and a page no message links
 * (what the sweep is for) would walk the whole table, once per row looked
 * at. Exported, with the statement, for the plan test.
 */
export const sweepLinkPreviewPagesSettings = sql`set local enable_seqscan = off`;

/**
 * Statement 1 of {@link sweepLinkPreviewPages}: locks up to `limit` expired
 * candidate pages with `FOR UPDATE SKIP LOCKED` and returns their ids.
 * Locking in its own statement ensures statement 2 ({@link sweepLinkPreviewPagesStatement})
 * starts with a fresh READ COMMITTED snapshot taken *after* the locks are
 * held, so any `attachDocLinkPreview` (which takes `FOR KEY SHARE` before
 * inserting into `doc_link_previews`) or message write that committed before
 * the lock was acquired is visible when judging whether each page is linked.
 */
export const sweepLinkPreviewPagesLockStatement = (
  options: { readonly limit?: number; readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
) => {
  const ofWorkspaces =
    options.onlyWorkspaceIds === undefined
      ? sql``
      : sql`and page.workspace_id = any(${textArray(
          options.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
        )}::uuid[])`;
  return sql`select page.id from ${linkPreviewPages} as page
            where coalesce(page.expires_at, page.fetching_since) < now() - interval '1 day'
              and (page.fetching_since is null or page.fetching_since < now() - interval '1 day')
              ${ofWorkspaces}
            order by page.sweep_checked_at asc nulls first
            limit ${options.limit ?? linkPreviewPagesPerSweep}
            for update skip locked`;
};

/**
 * Statement 2 of {@link sweepLinkPreviewPages}: judges the already-locked
 * `candidateIds` under a fresh snapshot, deletes unlinked pages and stamps
 * `sweep_checked_at` on linked ones. Exported for its plan test.
 */
export const sweepLinkPreviewPagesStatement = (candidateIds: ReadonlyArray<string>) =>
  sql`with candidates as materialized (
            select page.workspace_id, page.url, page.id from ${linkPreviewPages} as page
            where page.id = any(${uuidArray(candidateIds)})
          ),
          judged as materialized (
            select candidate.workspace_id, candidate.url, exists (
                select 1 from ${messages} as message
                where message.link_previews is not null
                  and message.link_previews @> jsonb_build_array(
                    jsonb_build_object('source', 'page', 'url', candidate.url))
                  and message.workspace_id = candidate.workspace_id
              ) or exists (
                select 1 from ${docLinkPreviews} as listed
                where listed.page_id = candidate.id
                  and listed.workspace_id = candidate.workspace_id
              ) as linked
            from candidates as candidate
          ),
          removed as (
            delete from ${linkPreviewPages} as page using judged
            where page.workspace_id = judged.workspace_id and page.url = judged.url
              and not judged.linked
            returning 1
          ),
          kept as (
            update ${linkPreviewPages} as page set sweep_checked_at = now() from judged
            where page.workspace_id = judged.workspace_id and page.url = judged.url
              and judged.linked
            returning 1
          )
          select (select count(*)::int from removed) as removed,
            (select count(*)::int from kept) as kept`;

/**
 * The hourly sweep of `link_preview_pages`, acting for nobody on our own
 * rows: of at most `limit` rows that expired over a day ago (or whose
 * first read was lost over a day ago) and have no read out, those looked
 * at longest ago first (`link_preview_pages_sweep_idx`), it locks candidates
 * with `for update skip locked`, then in a second statement (with a fresh
 * snapshot while keeping the locks, so an `attachDocLinkPreview` that just
 * committed cannot be missed) deletes the ones no message of their workspace
 * links (`messages_link_previews_idx`, whose condition it repeats) and no
 * doc lists (`doc_link_previews_page_id_idx`), and stamps the others'
 * `sweep_checked_at`, so the next run looks at others. A message that links
 * one later reads the page again, as for a page never read.
 * `onlyWorkspaceIds` keeps it to those workspaces' rows: tests share one
 * Postgres, and one test's sweep must not take another's.
 */
export const sweepLinkPreviewPages = (
  options: { readonly limit?: number; readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<LinkPreviewPagesSwept, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* tx.execute<{ readonly id: string }>(
          sweepLinkPreviewPagesLockStatement(options),
          "objects",
        );
        if (locked.length === 0) {
          return { removed: 0, kept: 0 };
        }
        yield* tx.execute(sweepLinkPreviewPagesSettings);
        const [row] = yield* tx.execute<{ readonly removed: number; readonly kept: number }>(
          sweepLinkPreviewPagesStatement(locked.map((candidate) => candidate.id)),
          "objects",
        );
        return { removed: row?.removed ?? 0, kept: row?.kept ?? 0 };
      }).pipe(Effect.mapError(toDatabaseError)),
    );
  }).pipe(Effect.withSpan("sweepLinkPreviewPages"));

// ---------------------------------------------------------------------------
// The pictures.

/**
 * The address of the picture of the preview at `position` of message
 * `messageId`, for someone who may read the channel (`checkCanRead`):
 * its page's image or its site's icon, from the workspace's row of the
 * link or from Slack's unfurl. `null` for anything not shown: an id that
 * is not a message of this channel, a deleted message, a position with no
 * preview, a removed or skipped one, one not ready, one with no such
 * picture, or the workspace's switch off. One statement.
 */
export const findLinkPreviewPicture = (
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    readonly position: number;
    readonly picture: LinkPreviewPicture;
  },
): Effect.Effect<string | null, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    if (
      !uuidShape.test(input.messageId) ||
      !Number.isSafeInteger(input.position) ||
      input.position < 0 ||
      input.position >= maxLinkPreviewsPerMessage
    ) {
      return null;
    }
    // A whole number checked above, written into the statement: `->` takes
    // an integer or a text, and a parameter of no type is neither.
    const position = sql.raw(String(input.position));
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{
        readonly item: unknown;
        readonly image_url: string | null;
        readonly icon_url: string | null;
        readonly state: string | null;
      }>(
        sql`select message.link_previews -> ${position} as item,
            page.image_url, page.icon_url, page.state
          from ${messages} as message
          join ${workspaces} as workspace on workspace.id = message.workspace_id
          left join ${linkPreviewPages} as page
            on message.link_previews -> ${position} ->> 'source' = 'page'
            and page.workspace_id = message.workspace_id
            and page.url = message.link_previews -> ${position} ->> 'url'
          where message.workspace_id = ${access.workspaceId}::uuid
            and message.channel_id = ${access.channelId}::uuid
            and message.id = ${input.messageId}::uuid
            and message.deleted_at is null
            and workspace.link_previews`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.item === null || row.item === undefined) {
      return null;
    }
    const [item] = storedLinkPreviewsOfRow([row.item]) ?? [];
    if (item === undefined || item.removed === true) {
      return null;
    }
    if (item.source === "slack") {
      return (input.picture === "image" ? item.imageUrl : item.iconUrl) ?? null;
    }
    if (item.skipped === true || row.state !== "ready") {
      return null;
    }
    return input.picture === "image" ? row.image_url : row.icon_url;
  }).pipe(Effect.withSpan("findLinkPreviewPicture"));

/** For tests: the workspace's rows of `urls`, as stored. */
export const readLinkPreviewPagesForTests = (workspaceId: string, urls: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select()
      .from(linkPreviewPages)
      .where(
        and(
          eq(linkPreviewPages.workspaceId, workspaceId),
          inArray(linkPreviewPages.url, [...urls]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * For tests: moves the workspace's row of `url` back in time, as a read
 * that expired, was lost, or (`state`) ended some way.
 */
export const setLinkPreviewPageForTests = (
  workspaceId: string,
  url: string,
  row: {
    readonly state?: "loading" | "ready" | "none";
    readonly expiresAt?: Date | null;
    readonly fetchingSince?: Date | null;
  },
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(linkPreviewPages)
      .set(row)
      .where(and(eq(linkPreviewPages.workspaceId, workspaceId), eq(linkPreviewPages.url, url)))
      .pipe(Effect.mapError(toDatabaseError));
  });
