import type { StoredLinkPreview } from "@zeke/db";
import { publicWebAddress } from "@zeke/shared/linkPreviewAddresses";
import {
  linkPreviewDescriptionMaxLength,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
  maxLinkPreviewsPerMessage,
} from "@zeke/shared/linkPreviewRules";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { Option, Schema } from "effect";
import { plainPreviewText } from "./previewText.ts";

/**
 * A message from Slack's link previews: Slack's own unfurls, read from the
 * message's legacy `attachments`
 * (https://docs.slack.dev/messaging/unfurling-links-in-messages), never
 * fetched again. An attachment counts as an unfurl only with the link it
 * unfurls (`from_url`, or `original_url`); its card's link must pass
 * `safeLinkUrl` as an `http(s)` address. At most three, for different
 * links, in Slack's order.
 *
 * Slack's text is hostile: `title`, `text` and `service_name` lose Slack's
 * link markup (`<url|label>` keeps its label), then go through the same
 * cleaning as a page's (`plainPreviewText`). The picture (`image_url`,
 * else `thumb_url`) and the icon (`service_icon`) are kept only when the
 * address rule allows them (`publicWebAddress`); the picture route
 * fetches them with the same rules as a page's, and never answers their
 * address.
 */

const optionalText = Schema.optional(Schema.NullOr(Schema.String));
const optionalNumber = Schema.optional(Schema.NullOr(Schema.Number));

/** What is read of an attachment. */
const SlackAttachment = Schema.Struct({
  from_url: optionalText,
  original_url: optionalText,
  title: optionalText,
  text: optionalText,
  service_name: optionalText,
  service_icon: optionalText,
  image_url: optionalText,
  image_width: optionalNumber,
  image_height: optionalNumber,
  thumb_url: optionalText,
  thumb_width: optionalNumber,
  thumb_height: optionalNumber,
});

const decodeAttachment = Schema.decodeUnknownOption(SlackAttachment);

/** Slack's link markup, `<target|label>` and `<target>`, read as its label or target. */
const slackLink = /<([^<>|]*)\|([^<>]*)>|<([^<>|]*)>/g;

/** `text` with Slack's link markup read as plain words. */
const withoutSlackLinks = (text: string) =>
  text.replace(
    slackLink,
    (_whole, _target: string, label: string | undefined, bare: string | undefined) =>
      label ?? (bare !== undefined && /^[a-z]+:/i.test(bare) ? bare : ""),
  );

/** A text of Slack's as a preview keeps it. */
const slackText = (text: string | null | undefined, maxLength: number) =>
  text === null || text === undefined
    ? null
    : plainPreviewText(withoutSlackLinks(text.slice(0, maxLength * 16)), maxLength);

/** A claimed size within the files' bound, else nothing. */
const sizeOf = (size: number | null | undefined) =>
  size !== null &&
  size !== undefined &&
  Number.isSafeInteger(size) &&
  size >= 1 &&
  size <= linkPreviewImageMaxSide
    ? size
    : undefined;

/** A picture's address when the rule allows it, else nothing. */
const pictureOf = (address: string | null | undefined) =>
  address === null || address === undefined ? undefined : publicWebAddress(address);

/** The link previews of a Slack message's `attachments`: see the top of this file; `null` for none. */
export const slackLinkPreviewsOf = (
  attachments: ReadonlyArray<unknown> | null | undefined,
): ReadonlyArray<StoredLinkPreview> | null => {
  const previews: Array<StoredLinkPreview> = [];
  for (const raw of attachments ?? []) {
    if (previews.length === maxLinkPreviewsPerMessage) {
      break;
    }
    const decoded = decodeAttachment(raw);
    if (Option.isNone(decoded)) {
      continue;
    }
    const attachment = decoded.value;
    const link = attachment.from_url ?? attachment.original_url ?? null;
    const url = link === null ? undefined : safeLinkUrl(link);
    if (url === undefined || !/^https?:/.test(url) || previews.some((kept) => kept.url === url)) {
      continue;
    }
    const title = slackText(attachment.title, linkPreviewTitleMaxLength);
    const description = slackText(attachment.text, linkPreviewDescriptionMaxLength);
    if (title === null && description === null) {
      continue;
    }
    const siteName = slackText(attachment.service_name, linkPreviewSiteNameMaxLength);
    const fullImage = pictureOf(attachment.image_url);
    const imageUrl = fullImage ?? pictureOf(attachment.thumb_url);
    const width = sizeOf(fullImage === undefined ? attachment.thumb_width : attachment.image_width);
    const height = sizeOf(
      fullImage === undefined ? attachment.thumb_height : attachment.image_height,
    );
    const iconUrl = pictureOf(attachment.service_icon);
    previews.push({
      source: "slack",
      url,
      ...(siteName === null ? {} : { siteName }),
      ...(title === null ? {} : { title }),
      ...(description === null ? {} : { description }),
      ...(imageUrl === undefined ? {} : { imageUrl }),
      ...(iconUrl === undefined ? {} : { iconUrl }),
      ...(imageUrl === undefined || width === undefined || height === undefined
        ? {}
        : { imageWidth: width, imageHeight: height }),
    });
  }
  return previews.length === 0 ? null : previews;
};
