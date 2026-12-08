import type { StoredLinkPreview } from "@zeke/db";
import { publicWebAddress } from "@zeke/shared/linkPreviewAddresses";
import {
  linkPreviewDescriptionMaxLength,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
  maxLinkPreviewsPerMessage,
  previewImageSize,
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

/** An `http(s)` address that passes `safeLinkUrl`, else `undefined`. */
const httpLinkOf = (link: unknown): string | undefined => {
  if (typeof link !== "string") {
    return undefined;
  }
  const url = safeLinkUrl(link);
  return url !== undefined && /^https?:/.test(url) ? url : undefined;
};

const isSlackFlagTrue = (value: unknown): boolean => value === true || value === 1;

/**
 * Whether `raw` is a Slack link/message/app unfurl attachment rather than a
 * standalone bot/webhook attachment: shared with `slackMessageBody.ts` so
 * link previews and Slack permalink unfurls are never duplicated into the
 * message body or treated as text edits on `message_changed`.
 *
 * Each marker field is checked independently so a quirky sibling field (such
 * as a numeric `0`/`1` boolean flag) can never defeat unfurl detection and
 * cause `isSlackUnfurlAttachment` to disagree with `slackLinkPreviewsOf`.
 */
export const isSlackUnfurlAttachment = (raw: unknown): boolean => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  return (
    isSlackFlagTrue(Reflect.get(raw, "is_msg_unfurl")) ||
    isSlackFlagTrue(Reflect.get(raw, "is_app_unfurl")) ||
    httpLinkOf(Reflect.get(raw, "from_url")) !== undefined ||
    httpLinkOf(Reflect.get(raw, "original_url")) !== undefined ||
    httpLinkOf(Reflect.get(raw, "app_unfurl_url")) !== undefined
  );
};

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
    const url = httpLinkOf(attachment.from_url) ?? httpLinkOf(attachment.original_url);
    if (url === undefined || previews.some((kept) => kept.url === url)) {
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
    const size =
      imageUrl === undefined
        ? undefined
        : fullImage === undefined
          ? previewImageSize(attachment.thumb_width, attachment.thumb_height)
          : previewImageSize(attachment.image_width, attachment.image_height);
    const iconUrl = pictureOf(attachment.service_icon);
    previews.push({
      source: "slack",
      url,
      ...(siteName === null ? {} : { siteName }),
      ...(title === null ? {} : { title }),
      ...(description === null ? {} : { description }),
      ...(imageUrl === undefined ? {} : { imageUrl }),
      ...(iconUrl === undefined ? {} : { iconUrl }),
      ...(size === undefined ? {} : { imageWidth: size.width, imageHeight: size.height }),
    });
  }
  return previews.length === 0 ? null : previews;
};
