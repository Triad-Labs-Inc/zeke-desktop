import { linkPreviewPictures } from "./linkPreviewPictures.ts";
import type { LinkPreviewPicture } from "./linkPreviewRules.ts";
import { uuidPattern } from "./uuids.ts";
import { parseZekeFileUrl } from "./zekeFileUrl.ts";

/**
 * Link previews in docs, in a file with no Effect import. A doc's preview
 * block names a page the server read (`link_preview_pages`, shared by the
 * workspace's messages) by its `pageId`; the doc's own list of pages
 * (`doc_link_previews` in `packages/db`) is what lets someone who may open
 * the doc, or anyone with its public link, see that page's texts and
 * pictures. The texts and limits are a message preview's
 * (`linkPreviewRules.ts`).
 */

/**
 * The most pages one doc may list. Removing a preview block from the text
 * keeps its page listed (an undo brings the block back), so this bounds
 * what an editor can add to the list.
 */
export const docMaxLinkPreviewsPerDoc = 1000;

/**
 * The host of a doc link preview's picture in the app's scheme. The main
 * process answers it with the account's token from
 * `GET …/docs/<docId>/link-previews/<pageId>/<image|icon>`
 * (`docLinkPreviewPicturePath` in `docUrls.ts`):
 *
 * `zeke-file://doc-link-preview/<accountId>/<workspaceId>/<docId>/<pageId>/<image|icon>`
 *
 * Anything after the path (a `?attempt=2` for Try again) is ignored.
 */
export const docLinkPreviewPictureHost = "doc-link-preview";

/** The ids that name one picture of one doc's link preview, as the window has them. */
export interface DocLinkPreviewPicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly pageId: string;
  readonly picture: LinkPreviewPicture;
}

/** The address of the picture at `place`. */
export const docLinkPreviewPictureUrl = (place: DocLinkPreviewPicturePlace) =>
  `zeke-file://${docLinkPreviewPictureHost}/${[
    place.accountId,
    place.workspaceId,
    place.docId,
    place.pageId,
  ]
    .map(encodeURIComponent)
    .join("/")}/${place.picture}`;

/**
 * {@link docLinkPreviewPictureUrl}'s address read back, or `undefined` for
 * anything else: another scheme or host, a part missing or extra, an
 * account id that is not one, another id that is not a UUID, or a picture
 * that is neither `image` nor `icon`.
 */
export const readDocLinkPreviewPictureUrl = (
  address: string,
): DocLinkPreviewPicturePlace | undefined => {
  const read = parseZekeFileUrl(address, docLinkPreviewPictureHost, 4);
  const [workspaceId = "", docId = "", pageId = "", name = ""] = read?.parts ?? [];
  const picture = linkPreviewPictures.find((candidate) => candidate === name);
  if (
    read === undefined ||
    picture === undefined ||
    ![workspaceId, docId, pageId].every((id) => uuidPattern.test(id))
  ) {
    return undefined;
  }
  return { accountId: read.accountId, workspaceId, docId, pageId, picture };
};
