import type { DocLinkPreviewPage } from "@zeke/db";
import {
  type DocLinkPreview,
  DocLinkPreviewResolved,
  InvalidWorkspaceRequest,
  ResolveDocLinkPreviewRequest,
} from "@zeke/shared";
import { canEditWithDocRole } from "@zeke/shared/docRules";
import { linkPreviewPictures } from "@zeke/shared/linkPreviewPictures";
import { type LinkPreviewPicture, linkPreviewUrlOf } from "@zeke/shared/linkPreviewRules";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocMedia, docLinkPreviewNotFound } from "./DocMedia.ts";
import { docActionNotAllowed, Docs } from "./Docs.ts";
import { downloadHeaders } from "./files/fileBodies.ts";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { LinkPreviews } from "./LinkPreviews.ts";
import { Rooms } from "./Rooms.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellDocFormatRaised } from "./tellDocRooms.ts";

/**
 * The routes of one doc's link previews, under
 * `/api/workspaces/<id>/docs/<docId>/link-previews`
 * (`docLinkPreviewsResolvePath` and `docLinkPreviewPicturePath` in
 * `@zeke/shared`):
 *
 * - `POST resolve` with `{ "url": "…" }` (JSON, the CSRF rule): its owner
 *   and editors only. The link must be one a message's preview would read
 *   (`linkPreviewUrlOf`: a public web address, never Zeke's own, never a
 *   one-time link), else 400. With the workspace's "Show link previews"
 *   off, nothing is fetched and it answers the one 404
 *   `DocLinkPreviewNotFound`; so it does when the editor's limit of page
 *   reads let no read through and the workspace never read the page.
 *   Otherwise the page is read as a message's is (`LinkPreviews.readDocPage`:
 *   every address checked, at most one read per page and workspace at a
 *   time), listed on the doc (`DocMedia.attachLinkPreview`, which raises
 *   the doc's stored format), and answered as `DocLinkPreviewResolved`;
 *   a raised format tells older apps at once (`tellDocFormatRaised`).
 * - `GET <pageId>/image` and `GET <pageId>/icon`: the picture of a page
 *   the doc lists, for anyone who may open the doc, fetched by the server
 *   (`LinkPreviews.pictureAt`) with its kind read from its bytes and the
 *   downloads' headers; the one 404 `DocLinkPreviewNotFound` for a page
 *   the doc does not list, whatever the workspace's messages hold, and
 *   for anything that cannot be served.
 *
 * Every route checks sign-in, then membership, then the doc check
 * (`Docs.accessOf`). Nothing here logs a link, a text or an id.
 */

const encodeResolved = HttpServerResponse.schemaJson(DocLinkPreviewResolved);

const invalidResolveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "url": "https://…" } naming the link to preview.',
});

const noPreviewForLink = new InvalidWorkspaceRequest({
  message: "This link can't have a preview.",
});

/** Sign-in, membership, then the doc check for the doc the path names. */
const signedInDocAccess = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* (yield* Docs).accessOf(member, rawDocId);
  });

/**
 * A listed page as the apps get it: its texts, whether its pictures can
 * be tried, never the pictures' addresses on the other site.
 */
export const toDocLinkPreview = (page: DocLinkPreviewPage): DocLinkPreview => ({
  pageId: page.id,
  url: page.url,
  state: page.state,
  ...(page.siteName === null ? {} : { siteName: page.siteName }),
  ...(page.title === null ? {} : { title: page.title }),
  ...(page.description === null ? {} : { description: page.description }),
  hasImage: page.state === "ready" && page.imageUrl !== null,
  hasIcon: page.state === "ready" && page.iconUrl !== null,
  ...(page.imageWidth === null || page.imageHeight === null
    ? {}
    : { imageWidth: page.imageWidth, imageHeight: page.imageHeight }),
});

/** The address on the other site of a listed page's picture, when it is ready to try. */
export const pictureAddressOf = (page: DocLinkPreviewPage, picture: LinkPreviewPicture) =>
  page.state !== "ready" ? null : picture === "image" ? page.imageUrl : page.iconUrl;

/** `POST /api/workspaces/<id>/docs/<docId>/link-previews/resolve`. */
const resolvePreview = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(ResolveDocLinkPreviewRequest, invalidResolveRequest);
    if (!canEditWithDocRole(access.docRole)) {
      return yield* docActionNotAllowed;
    }
    const url = linkPreviewUrlOf(body.url);
    if (url === undefined) {
      return yield* noPreviewForLink;
    }
    const read = yield* (yield* LinkPreviews).readDocPage(access, url, yield* Rooms);
    if (read === "off") {
      return yield* docLinkPreviewNotFound;
    }
    const attached = yield* (yield* DocMedia).attachLinkPreview(access, url);
    yield* tellDocFormatRaised(access, attached);
    return yield* encodeResolved(
      {
        _tag: "DocLinkPreviewResolved",
        preview: toDocLinkPreview(attached.page),
        formatVersion: attached.formatVersion,
      },
      privateResponse,
    );
  });

/** `GET /api/workspaces/<id>/docs/<docId>/link-previews/<pageId>/<image|icon>`. */
const previewPicture = (
  rawWorkspaceId: string,
  rawDocId: string,
  rawPageId: string,
  picture: LinkPreviewPicture,
) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const page = yield* (yield* DocMedia).linkPreviewPage(access, rawPageId);
    const address = pictureAddressOf(page, picture);
    if (address === null) {
      return yield* docLinkPreviewNotFound;
    }
    const found = yield* (yield* LinkPreviews).pictureAt(access, picture, address, yield* Rooms);
    if (Option.isNone(found)) {
      return yield* docLinkPreviewNotFound;
    }
    return HttpServerResponse.uint8Array(found.value.bytes, {
      status: 200,
      contentType: fileContentTypes[found.value.kind],
      headers: downloadHeaders,
    });
  });

/**
 * The route for `rest`, the segments after `docs/<docId>/link-previews`,
 * with its failures answered, or `undefined` when there is none.
 */
export const routeDocLinkPreviews = (
  method: string,
  workspaceId: string,
  docId: string,
  rest: ReadonlyArray<string>,
) => {
  const [first, second, ...more] = rest;
  if (more.length > 0 || first === undefined) {
    return undefined;
  }
  if (first === "resolve" && second === undefined) {
    return method === "POST" ? answerFailures(resolvePreview(workspaceId, docId)) : undefined;
  }
  const picture = linkPreviewPictures.find((candidate) => candidate === second);
  if (picture === undefined || method !== "GET") {
    return undefined;
  }
  return answerFailures(previewPicture(workspaceId, docId, decodeSegment(first), picture));
};
