import {
  linkPreviewDescriptionMaxLength,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
  maxLinkPreviewsPerMessage,
} from "@zeke/shared/linkPreviewRules";
import { previewAddressMaxLength } from "@zeke/shared/linkPreviewAddresses";
import { type SQLWrapper, sql } from "drizzle-orm";
import { Schema } from "effect";
import { linkPreviewPages, type StoredLinkPreview, workspaces } from "./schema.ts";

/**
 * Reading a message's link previews (`linkPreviews.ts` says the rules):
 * the stored column checked, and the part of a page's one statement that
 * reads them (`selectMessages` in `messageRows.ts`).
 */

/** How long a read of a page is waited for, and a new message's preview shows as loading. */
export const loadingSeconds = 60;
export const loadingInterval = sql.raw(`interval '${String(loadingSeconds)} seconds'`);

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
    siteName: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    imageUrl: Schema.optionalKey(Schema.String),
    iconUrl: Schema.optionalKey(Schema.String),
    imageWidth: Schema.optionalKey(Schema.Number),
    imageHeight: Schema.optionalKey(Schema.Number),
  }),
]);

const decodeStoredLinkPreviews = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.Array(StoredLinkPreviewRow)),
);

/** A row's stored previews, read raw: checked, a row that does not match is a defect. */
export const storedLinkPreviewsOfRow = (raw: unknown): ReadonlyArray<StoredLinkPreview> | null =>
  decodeStoredLinkPreviews(raw ?? null);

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
 * workspace's row of the link (one lookup by its primary key) with
 * whether its read is still fresh, and whether the message was written or
 * edited within the minute. `null` for a row with none, a deleted one, or
 * when the workspace's switch is off (one lookup of the workspace by its
 * primary key, which Postgres runs once per statement). Only a row with
 * previews runs any of it (the `case`).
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
        'readFresh', coalesce(fetched.fetching_since > now() - ${loadingInterval}, false),
        'messageFresh', coalesce(${page.editedAt}, ${page.createdAt}) > now() - ${loadingInterval},
        'siteName', fetched.site_name,
        'title', fetched.title,
        'description', fetched.description,
        'hasImage', fetched.image_url is not null,
        'hasIcon', fetched.icon_url is not null,
        'imageWidth', fetched.image_width,
        'imageHeight', fetched.image_height)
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
  readFresh: Schema.Boolean,
  messageFresh: Schema.Boolean,
  siteName: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  hasImage: Schema.Boolean,
  hasIcon: Schema.Boolean,
  imageWidth: Schema.NullOr(Schema.Number),
  imageHeight: Schema.NullOr(Schema.Number),
});

const decodeReadPreviews = Schema.decodeUnknownSync(Schema.NullOr(Schema.Array(ReadPreviewRow)));

/** `text` when it is a non-empty string within `maxLength` UTF-16 units, else nothing. */
const shownText = (key: string, text: string | null | undefined, maxLength: number) =>
  text === null || text === undefined || text === "" || text.length > maxLength
    ? {}
    : { [key]: text };

/** A claimed image size within the files' bound, else nothing. */
const shownSize = (key: string, size: number | null | undefined) =>
  size === null ||
  size === undefined ||
  !Number.isSafeInteger(size) ||
  size < 1 ||
  size > linkPreviewImageMaxSide
    ? {}
    : { [key]: size };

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
    if (item.removed === true || item.url.length > previewAddressMaxLength) {
      return [];
    }
    const base = { position: row.position, url: item.url };
    if (item.source === "slack") {
      return [
        {
          ...base,
          state: "ready",
          source: "slack",
          ...shownText("siteName", item.siteName, linkPreviewSiteNameMaxLength * 2),
          ...shownText("title", item.title, linkPreviewTitleMaxLength * 2),
          ...shownText("description", item.description, linkPreviewDescriptionMaxLength * 2),
          hasImage: item.imageUrl !== undefined,
          hasIcon: item.iconUrl !== undefined,
          ...(item.imageUrl === undefined ? {} : shownSize("imageWidth", item.imageWidth)),
          ...(item.imageUrl === undefined ? {} : shownSize("imageHeight", item.imageHeight)),
        },
      ];
    }
    if (item.skipped === true) {
      return [];
    }
    const loading =
      row.pageState === "loading" ? row.readFresh : row.pageState === null && row.messageFresh;
    if (loading) {
      return [{ ...base, state: "loading", source: "page", hasImage: false, hasIcon: false }];
    }
    if (row.pageState !== "ready") {
      return [];
    }
    return [
      {
        ...base,
        state: "ready",
        source: "page",
        ...shownText("siteName", row.siteName, linkPreviewSiteNameMaxLength * 2),
        ...shownText("title", row.title, linkPreviewTitleMaxLength * 2),
        ...shownText("description", row.description, linkPreviewDescriptionMaxLength * 2),
        hasImage: row.hasImage,
        hasIcon: row.hasIcon,
        ...(row.hasImage ? shownSize("imageWidth", row.imageWidth) : {}),
        ...(row.hasImage ? shownSize("imageHeight", row.imageHeight) : {}),
      },
    ];
  });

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
