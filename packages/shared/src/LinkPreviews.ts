import { Schema } from "effect";
import { previewAddressMaxLength } from "./linkPreviewAddresses.ts";
import {
  linkPreviewDescriptionMaxLength,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxLength,
  linkPreviewTitleMaxLength,
  maxLinkPreviewsPerMessage,
} from "./linkPreviewRules.ts";

/**
 * The Schemas of link previews on the wire (`linkPreviewRules.ts` holds
 * the limits and the paths; `apps/server/src/linkPreviews` fetches).
 */

/**
 * One preview of a message, under it: only in an answer by position
 * (`messagesByPositionPath` and the rest), at most
 * {@link maxLinkPreviewsPerMessage} per message, in the order of the
 * message's links.
 *
 * - `position` names the preview for its picture
 *   (`linkPreviewPicturePath`) and stays its own when another of the
 *   message's previews is removed: positions can have gaps.
 * - `url` is the link the preview is of, as the message's text links it
 *   (a bare domain as `https://`); the card opens it through `safeLinkUrl`
 *   like any link.
 * - `state`: `loading` while the server is still reading the page (the
 *   window draws a still placeholder in the card's shape; the message
 *   changes again, quietly, when it is done), `ready` when it has
 *   something to show. A link with no preview (none could be read, the
 *   person's limit was reached, the author removed it, the workspace's
 *   switch is off) is simply not here: the window shows just the link.
 *   An app reading a state it does not know refuses the page, so a new
 *   state needs a new key.
 * - `source`: `page` for a page the server read, `slack` for Slack's own
 *   unfurl of a message from Slack (the window says "Preview from Slack").
 * - The texts are plain text, never markup: entities decoded, tags
 *   removed, spaces collapsed, invisible and direction characters
 *   dropped, cut to their limits. Each is missing when the page had none.
 * - `hasImage` and `hasIcon` say whether the server can try to serve the
 *   page's image and the site's icon; the picture may still fail (the
 *   window then keeps the image's box with Try again). `imageWidth` and
 *   `imageHeight` are what the page claimed, for the box's shape only.
 */
export const LinkPreview = Schema.Struct({
  position: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThan(maxLinkPreviewsPerMessage),
  ),
  url: Schema.String.check(Schema.isMaxLength(previewAddressMaxLength)),
  state: Schema.Literals(["loading", "ready"]),
  source: Schema.Literals(["page", "slack"]),
  siteName: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(linkPreviewSiteNameMaxLength * 2)),
  ),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(linkPreviewTitleMaxLength * 2))),
  description: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(linkPreviewDescriptionMaxLength * 2)),
  ),
  hasImage: Schema.Boolean,
  hasIcon: Schema.Boolean,
  imageWidth: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(linkPreviewImageMaxSide),
    ),
  ),
  imageHeight: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(linkPreviewImageMaxSide),
    ),
  ),
});

export type LinkPreview = typeof LinkPreview.Type;

/** A message's previews on the wire: see {@link LinkPreview}. */
export const LinkPreviews = Schema.Array(LinkPreview).check(
  Schema.isMaxLength(maxLinkPreviewsPerMessage),
);

/** The JSON body of `removeLinkPreviewPath`: the link whose preview goes, as the preview names it. */
export const RemoveLinkPreviewRequest = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(previewAddressMaxLength)),
});

export type RemoveLinkPreviewRequest = typeof RemoveLinkPreviewRequest.Type;

/** The JSON body of `showLinkPreviewsPath`: an empty object. */
export const ShowLinkPreviewsRequest = Schema.Struct({});

export type ShowLinkPreviewsRequest = typeof ShowLinkPreviewsRequest.Type;

/** The JSON body of `workspaceLinkPreviewsPath`: whether the workspace shows link previews. */
export const SetWorkspaceLinkPreviewsRequest = Schema.Struct({ on: Schema.Boolean });

export type SetWorkspaceLinkPreviewsRequest = typeof SetWorkspaceLinkPreviewsRequest.Type;
