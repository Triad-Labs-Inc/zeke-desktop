import { DocImageUploaded, InvalidWorkspaceRequest } from "@zeke/shared";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { canEditWithDocRole } from "@zeke/shared/docRules";
import { Effect, Option } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocMedia, docImageRefusalOf } from "./DocMedia.ts";
import { docActionNotAllowed, Docs } from "./Docs.ts";
import { declaredLength, requestBody, requireOctetStream } from "./fileRoutes.ts";
import { readAtMost } from "./files/fileBodies.ts";
import { answerFailures, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellDocFormatRaised } from "./tellDocRooms.ts";

/**
 * The routes of one doc's images, under
 * `/api/workspaces/<id>/docs/<docId>/images` (`docImagesPath` and
 * `docImagePath` in `@zeke/shared`):
 *
 * - `POST images`: the image's raw bytes, at most `docImageMaxBytes`, with
 *   `content-type: application/octet-stream` (a page on another site
 *   cannot send that type without a CORS preflight, which the server
 *   never grants: the CSRF rule of raw bytes, as a custom emoji's). Its
 *   owner and editors only, asked before a byte is read. The kind and
 *   size are read from the bytes (`DocMedia.addImage`): PNG, JPEG, GIF or
 *   WebP, never SVG or HTML. Answers `DocImageUploaded` with the doc's
 *   stored format now; when the image raised it, the doc's room tells
 *   older apps at once (`tellDocFormatRaised`).
 * - `GET images/<imageId>`: the bytes, for anyone who may open the doc
 *   (viewers too), with the kind stored when it was added, `nosniff`, a
 *   sandboxing policy that allows nothing, `same-origin` for other sites'
 *   pages, and `private, max-age=31536000, immutable`: an image's id names
 *   one image for ever (a new image is a new id). An image of another doc,
 *   or being removed, is the one 404 `DocImageNotFound`.
 *
 * Every route checks sign-in, then membership, then the doc check
 * (`Docs.accessOf`: `DocNotFound` for every doc the person may not see).
 * Nothing here logs an id or a byte.
 */

const encodeUploaded = HttpServerResponse.schemaJson(DocImageUploaded);

const bytesMissing = new InvalidWorkspaceRequest({
  message: "Send the image as the body, with content-type: application/octet-stream.",
});

/** Sign-in, membership, then the doc check for the doc the path names. */
const signedInDocAccess = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* (yield* Docs).accessOf(member, rawDocId);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/images`. */
const uploadImage = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    yield* requireOctetStream;
    // Before a byte is read: a viewer's 25 MB never reach the Worker's
    // memory. The write asks again under the doc's lock.
    if (!canEditWithDocRole(access.docRole)) {
      return yield* docActionNotAllowed;
    }
    const declared = yield* declaredLength;
    if (declared !== undefined && declared > docImageMaxBytes) {
      return yield* docImageRefusalOf("too-large");
    }
    const body = yield* requestBody;
    if (Option.isNone(body)) {
      return yield* bytesMissing;
    }
    const bytes = yield* readAtMost(body.value, docImageMaxBytes);
    if (Option.isNone(bytes)) {
      return yield* docImageRefusalOf("too-large");
    }
    if (bytes.value.length === 0) {
      return yield* bytesMissing;
    }
    const created = yield* (yield* DocMedia).addImage(access, bytes.value);
    yield* tellDocFormatRaised(access, created);
    const { image } = created;
    return yield* encodeUploaded(
      {
        _tag: "DocImageUploaded",
        image: {
          _tag: "DocImage",
          id: image.id,
          docId: image.docId,
          contentType: image.mimeType,
          size: image.size,
          width: image.width,
          height: image.height,
        },
        formatVersion: created.formatVersion,
      },
      privateResponse,
    );
  });

/** The file name extension each stored content type is answered with. */
const extensionOf = (contentType: string) => contentType.slice("image/".length);

/** `GET /api/workspaces/<id>/docs/<docId>/images/<imageId>`. */
const readImage = (rawWorkspaceId: string, rawDocId: string, rawImageId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const { image, body } = yield* (yield* DocMedia).image(access, rawImageId);
    return HttpServerResponse.raw(body, {
      status: 200,
      headers: {
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "private, max-age=31536000, immutable, no-transform",
        "content-type": image.mimeType,
        "content-disposition": `inline; filename="image.${extensionOf(image.mimeType)}"`,
        "content-length": String(image.size),
      },
    });
  });

/**
 * The route for `rest`, the segments after `docs/<docId>/images`, with its
 * failures answered, or `undefined` when there is none.
 */
export const routeDocImages = (
  method: string,
  workspaceId: string,
  docId: string,
  rest: ReadonlyArray<string>,
) => {
  const [rawImageId, ...more] = rest;
  if (rawImageId === undefined) {
    return method === "POST" ? answerFailures(uploadImage(workspaceId, docId)) : undefined;
  }
  if (more.length > 0) {
    return undefined;
  }
  return method === "GET"
    ? answerFailures(readImage(workspaceId, docId, decodeSegment(rawImageId)))
    : undefined;
};
