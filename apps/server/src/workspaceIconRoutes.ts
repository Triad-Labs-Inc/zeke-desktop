import { Workspace } from "@zeke/shared/Server";
import { workspaceIconContentTypeOf, workspaceIconMaxBytes } from "@zeke/shared/workspaceIcons";
import { canChangeWorkspaceIcon } from "@zeke/shared/workspacePermissions";
import { Effect, Option } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { declaredLength, requestBody, requireOctetStream } from "./fileRoutes.ts";
import { readAtMost } from "./files/fileBodies.ts";
import {
  answerFailures,
  privateResponse,
  requireJsonContentType,
  toWorkspace,
} from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellNotesChanged } from "./tellRooms.ts";
import { workspaceIconRefusalOf } from "./workspaceIconBytes.ts";
import { workspaceActionNotAllowed, Workspaces } from "./Workspaces.ts";

/**
 * A workspace's picture, at `/api/workspaces/<id>/icon`
 * (`workspaceIconPath` in `@zeke/shared/workspaceIcons`):
 *
 * - `GET`: the picture, to every member; 404 `WorkspaceIconNotFound`
 *   while it has none. With `?v=<iconVersion>` naming the current
 *   picture, the answer is kept for a year (a new picture is a new
 *   version); without it, or with an older one, it is checked every time.
 * - `PUT` with the raw bytes, at most `workspaceIconMaxBytes`, and
 *   `content-type: application/octet-stream` (the CSRF rule of raw bytes,
 *   as a custom emoji's): replaces it; owners and admins only, asked
 *   before the body is read. The bytes must be a PNG, JPEG or WebP by
 *   their own first bytes (`workspaceIconOf`), whatever the request says;
 *   anything else is 400 `WorkspaceIconRefused`.
 * - `DELETE`, no body, `content-type: application/json`: removes it, and
 *   connecting Slack no longer brings one back; owners and admins only.
 *
 * Both answer the `Workspace`; a change tells everyone in it
 * `MembersChanged`, so their apps load the workspaces again. Every route
 * checks sign-in, then membership (a non-member gets the one 404
 * `WorkspaceNotFound`), then the request's content type, then the role.
 * The store and the rows are `Workspaces`'.
 *
 * A picture is served by the kind read from its bytes when it was stored,
 * with `nosniff` and a sandboxing Content Security Policy that allows
 * nothing. Nothing here logs an id or a byte.
 */

const encodeWorkspace = HttpServerResponse.schemaJson(Workspace);

/** `GET …/icon`. */
const readIcon = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const icon = yield* (yield* Workspaces).icon(member);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const asked = new URL(request.originalUrl).searchParams.get("v");
    return HttpServerResponse.raw(icon.body, {
      status: 200,
      headers: {
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
        "cross-origin-resource-policy": "same-origin",
        "cache-control":
          asked === String(icon.version)
            ? "private, max-age=31536000, immutable, no-transform"
            : "private, no-cache, no-transform",
        "content-type": workspaceIconContentTypeOf(icon.kind),
        "content-disposition": `inline; filename="icon.${icon.kind}"`,
      },
    });
  });

/** `PUT …/icon`. */
const replaceIcon = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireOctetStream;
    // Before a byte is read: a member's 5 MB never reach the Worker's
    // memory. The write asks again of the locked row.
    if (!canChangeWorkspaceIcon(member.role)) {
      return yield* workspaceActionNotAllowed;
    }
    const declared = yield* declaredLength;
    if (declared !== undefined && declared > workspaceIconMaxBytes) {
      return yield* workspaceIconRefusalOf("too-large");
    }
    const body = yield* requestBody;
    if (Option.isNone(body)) {
      return yield* workspaceIconRefusalOf("too-large");
    }
    const bytes = yield* readAtMost(body.value, workspaceIconMaxBytes);
    if (Option.isNone(bytes)) {
      return yield* workspaceIconRefusalOf("too-large");
    }
    const workspace = yield* (yield* Workspaces).setIcon(member, bytes.value);
    // Nobody's channels changed: the room only tells everyone the
    // workspace changed, and their apps load the workspaces again.
    yield* tellNotesChanged(member, [], { membersChanged: true });
    return yield* encodeWorkspace(toWorkspace(workspace), privateResponse);
  });

/** `DELETE …/icon`. */
const removeIcon = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const cleared = yield* (yield* Workspaces).clearIcon(member);
    if (cleared.changed) {
      yield* tellNotesChanged(member, [], { membersChanged: true });
    }
    return yield* encodeWorkspace(toWorkspace(cleared.workspace), privateResponse);
  });

/** The route for `method` on `…/icon`, with its failures answered, or `undefined`. */
export const routeWorkspaceIcon = (method: string, rawWorkspaceId: string) => {
  if (method === "GET") return answerFailures(readIcon(rawWorkspaceId));
  if (method === "PUT") return answerFailures(replaceIcon(rawWorkspaceId));
  if (method === "DELETE") return answerFailures(removeIcon(rawWorkspaceId));
  return undefined;
};
