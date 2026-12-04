import {
  linkPreviewDescriptionMaxUnits,
  linkPreviewSiteNameMaxUnits,
  linkPreviewTitleMaxUnits,
  linkPreviewUrlsOf,
  maxLinkPreviewsPerMessage,
  previewImageSize,
} from "@zeke/shared/linkPreviewRules";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { and, eq, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { splitPeopleKey } from "./workspaces.ts";
import {
  type LinkPreviewContent,
  linkPreviewPages,
  messages,
  type StoredLinkPreview,
  workspaces,
} from "./schema.ts";

/**
 * A message's link previews as rows (`linkPreviews.ts` says the rules):
 * the stored column checked, what an edit keeps, the change stamp, the
 * freshness of a page's read, and the part of a page's one statement
 * that reads them (`selectMessages` in `messageRows.ts`).
 */

/** How long a read of a page is waited for, and a new message's preview shows as loading. */
export const loadingSeconds = 60;
const loadingInterval = sql.raw(`interval '${String(loadingSeconds)} seconds'`);

/**
 * The freshness of a page's read, as SQL over its row's columns, the one
 * rule every statement here repeats: a read is out while `fetching_since`
 * is within {@link loadingSeconds}, lost once it is older, and a settled
 * read may be read again once `expires_at` has passed.
 */
export const readIsOut = (fetchingSince: SQLWrapper) =>
  sql`(${fetchingSince} is not null and ${fetchingSince} > now() - ${loadingInterval})`;
export const readIsLost = (fetchingSince: SQLWrapper) =>
  sql`(${fetchingSince} is not null and ${fetchingSince} <= now() - ${loadingInterval})`;
export const readHasExpired = (expiresAt: SQLWrapper) =>
  sql`(${expiresAt} is not null and ${expiresAt} <= now())`;
/** Whether a message was written or edited within {@link loadingSeconds}. */
const writtenJustNow = (editedAt: SQLWrapper, createdAt: SQLWrapper) =>
  sql`(coalesce(${editedAt}, ${createdAt}) > now() - ${loadingInterval})`;

const LinkPreviewContentRow = {
  siteName: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  imageUrl: Schema.optionalKey(Schema.String),
  iconUrl: Schema.optionalKey(Schema.String),
  imageWidth: Schema.optionalKey(Schema.Number),
  imageHeight: Schema.optionalKey(Schema.Number),
};

export const StoredLinkPreviewRow = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("page"),
    url: Schema.String,
    removed: Schema.optionalKey(Schema.Literal(true)),
    skipped: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    source: Schema.Literal("slack"),
    url: Schema.String,
    removed: Schema.optionalKey(Schema.Literal(true)),
    ...LinkPreviewContentRow,
  }),
]);

const decodeStoredLinkPreviews = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.Array(StoredLinkPreviewRow)),
);

/** A row's stored previews, read raw: checked, a row that does not match is a defect. */
export const storedLinkPreviewsOfRow = (raw: unknown): ReadonlyArray<StoredLinkPreview> | null =>
  decodeStoredLinkPreviews(raw ?? null);

/** The parts of a preview's content, in the one order equality reads them. */
const contentParts = [
  "siteName",
  "title",
  "description",
  "imageUrl",
  "iconUrl",
  "imageWidth",
  "imageHeight",
] as const satisfies ReadonlyArray<keyof LinkPreviewContent>;

/** Whether two stored previews say the same, part by part. */
const samePreview = (left: StoredLinkPreview, right: StoredLinkPreview) => {
  if (left.url !== right.url || left.removed !== right.removed) {
    return false;
  }
  if (left.source === "page") {
    return right.source === "page" && left.skipped === right.skipped;
  }
  return right.source === "slack" && contentParts.every((part) => left[part] === right[part]);
};

/** Whether two lists of stored previews (`null` for none) say the same, preview by preview. */
export const sameLinkPreviews = (
  left: ReadonlyArray<StoredLinkPreview> | null,
  right: ReadonlyArray<StoredLinkPreview> | null,
): boolean => {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((preview, index) => samePreview(preview, b[index]!));
};

/** One preview as a read shows it: see `LinkPreview` in `@zeke/shared`. */
export interface LinkPreviewDetails {
  readonly position: number;
  readonly url: string;
  readonly state: "loading" | "ready";
  readonly source: "page" | "slack";
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

/**
 * A page row's previews as JSON, for the page's one statement: each
 * stored preview with its position, and for a `page` preview the
 * workspace's row of the link (one lookup by its primary key) as its
 * state, whether its read is out, and its content; and whether the
 * message was written or edited within the minute. `null` for a row with
 * none, a deleted one, or when the workspace's switch is off (one lookup
 * of the workspace by its primary key, which Postgres runs once per
 * statement). Only a row with previews runs any of it (the `case`).
 */
export const linkPreviewsOf = (
  page: {
    readonly linkPreviews: SQLWrapper;
    readonly deletedAt: SQLWrapper;
    readonly editedAt: SQLWrapper;
    readonly createdAt: SQLWrapper;
  },
  workspaceId: string,
) => sql<unknown>`case when ${page.linkPreviews} is null or ${page.deletedAt} is not null then null
  when not exists (
    select 1 from ${workspaces} as previews_workspace
    where previews_workspace.id = ${workspaceId}::uuid and previews_workspace.link_previews
  ) then null
  else (
    select json_agg(json_build_object(
        'position', item.position - 1,
        'item', item.value,
        'pageState', fetched.state,
        'readOut', coalesce(${readIsOut(sql`fetched.fetching_since`)}, false),
        'writtenJustNow', ${writtenJustNow(page.editedAt, page.createdAt)},
        'content', json_strip_nulls(json_build_object(
          'siteName', fetched.site_name,
          'title', fetched.title,
          'description', fetched.description,
          'imageUrl', fetched.image_url,
          'iconUrl', fetched.icon_url,
          'imageWidth', fetched.image_width,
          'imageHeight', fetched.image_height)))
      order by item.position)
    from jsonb_array_elements(${page.linkPreviews}) with ordinality as item(value, position)
    left join ${linkPreviewPages} as fetched
      on item.value ->> 'source' = 'page'
      and fetched.workspace_id = ${workspaceId}::uuid
      and fetched.url = item.value ->> 'url'
  ) end`;

const ReadPreviewRow = Schema.Struct({
  position: Schema.Int,
  item: StoredLinkPreviewRow,
  pageState: Schema.NullOr(Schema.Literals(["loading", "ready", "none"])),
  readOut: Schema.Boolean,
  writtenJustNow: Schema.Boolean,
  content: Schema.Struct(LinkPreviewContentRow),
});

const decodeReadPreviews = Schema.decodeUnknownSync(Schema.NullOr(Schema.Array(ReadPreviewRow)));

/** `text` when it is a non-empty string within `maxUnits` UTF-16 units, else `undefined`. */
const shownText = (text: string | undefined, maxUnits: number) =>
  text === undefined || text === "" || text.length > maxUnits ? undefined : text;

/** The one shape of a ready preview, from its content (a page's read or Slack's unfurl). */
const readyPreview = (
  base: { readonly position: number; readonly url: string },
  source: "page" | "slack",
  content: LinkPreviewContent,
): LinkPreviewDetails => {
  const siteName = shownText(content.siteName, linkPreviewSiteNameMaxUnits);
  const title = shownText(content.title, linkPreviewTitleMaxUnits);
  const description = shownText(content.description, linkPreviewDescriptionMaxUnits);
  const hasImage = content.imageUrl !== undefined;
  const size = hasImage ? previewImageSize(content.imageWidth, content.imageHeight) : undefined;
  return {
    ...base,
    state: "ready",
    source,
    ...(siteName === undefined ? {} : { siteName }),
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    hasImage,
    hasIcon: content.iconUrl !== undefined,
    ...(size === undefined ? {} : { imageWidth: size.width, imageHeight: size.height }),
  };
};

/**
 * The previews a read shows, from {@link linkPreviewsOf}'s JSON: in order,
 * without the removed ones, the skipped ones, and those with nothing to
 * show (a read that gave none, or a read lost or never made); `loading`
 * while a first read is out, or with no read yet for a minute after the
 * message was written.
 */
export const decodeLinkPreviews = (raw: unknown): ReadonlyArray<LinkPreviewDetails> =>
  (decodeReadPreviews(raw ?? null) ?? []).flatMap((row): ReadonlyArray<LinkPreviewDetails> => {
    const { item } = row;
    if (item.removed === true || item.url.length > linkUrlMaxLength) {
      return [];
    }
    const base = { position: row.position, url: item.url };
    if (item.source === "slack") {
      return [readyPreview(base, "slack", item)];
    }
    if (item.skipped === true) {
      return [];
    }
    const loading =
      row.pageState === "loading" ? row.readOut : row.pageState === null && row.writtenJustNow;
    if (loading) {
      return [{ ...base, state: "loading", source: "page", hasImage: false, hasIcon: false }];
    }
    return row.pageState === "ready" ? [readyPreview(base, "page", row.content)] : [];
  });

/**
 * The links of `text` that get a preview in `channel` (`linkPreviewUrlsOf`),
 * or none in someone's notes: a conversation whose people key names only
 * that single Zeke user (`splitPeopleKey`, never a count of rows, and never
 * a DM with a Slack-only participant). What a person keeps for themselves
 * is often a one-time link saved for later, so it is shown as the link it
 * is and never read. Decided by the send and the edit from the channel row
 * they locked.
 */
export const linkPreviewUrlsIn = (
  channel: { readonly peopleKey: string | null },
  text: string,
): ReadonlyArray<string> => {
  if (channel.peopleKey !== null) {
    const people = splitPeopleKey(channel.peopleKey);
    if (people.userIds.length === 1 && people.slackPersonIds.length === 0) {
      return [];
    }
  }
  return linkPreviewUrlsOf(text);
};

/** A message's previews as stored for its text's links: one `page` preview per link, `null` for none. */
export const storedLinkPreviewsOf = (
  urls: ReadonlyArray<string>,
): ReadonlyArray<StoredLinkPreview> | null =>
  urls.length === 0
    ? null
    : urls.slice(0, maxLinkPreviewsPerMessage).map((url) => ({ source: "page" as const, url }));

/**
 * A message's previews after an edit to a text with links `urls`: the
 * preview it had of a link it keeps stays as it was (removed stays
 * removed, Slack's stays Slack's), but for a `skipped` mark, which goes so
 * the server may read it this time; each new link gets a new one.
 */
export const editedLinkPreviews = (
  before: ReadonlyArray<StoredLinkPreview> | null,
  urls: ReadonlyArray<string>,
): ReadonlyArray<StoredLinkPreview> | null => {
  if (urls.length === 0) {
    return null;
  }
  return urls.slice(0, maxLinkPreviewsPerMessage).map((url): StoredLinkPreview => {
    const kept = before?.find((preview) => preview.url === url);
    if (kept === undefined) {
      return { source: "page", url };
    }
    if (kept.source === "page") {
      return kept.removed === true
        ? { source: "page", url, removed: true }
        : { source: "page", url };
    }
    return kept;
  });
};

/**
 * Gives message `place.messageId` the previews `linkPreviews` (a list, or
 * an SQL expression over the row's own column) and the channel's next
 * change, nothing else (no text, `edited_at` or `edit_id`), inside a
 * write that holds the channel's lock. Only while `onlyIf` (when given)
 * holds of the row; answers the change, `null` when the row did not
 * match. The one stamp of a change of previews: the author's Remove and
 * Show, the end of the server's reads, a change of Slack's unfurls.
 */
export const stampLinkPreviews = (
  tx: Transaction,
  place: { readonly workspaceId: string; readonly channelId: string; readonly messageId: string },
  linkPreviews: ReadonlyArray<StoredLinkPreview> | null | SQL,
  onlyIf?: SQL,
) =>
  tx
    .update(messages)
    .set({
      linkPreviews,
      change: sql`${latestChangeOf(place.workspaceId, place.channelId)} + 1`,
    })
    .where(
      and(
        eq(messages.workspaceId, place.workspaceId),
        eq(messages.channelId, place.channelId),
        eq(messages.id, place.messageId),
        onlyIf,
      ),
    )
    .returning({ change: messages.change })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.change ?? null),
    );
