import type { WorkspacePublicDocLinksRead } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  SetWorkspacePublicDocLinksRequest,
  WorkspacePublicDocLinks,
} from "@zeke/shared/Server";
import { DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Docs } from "./Docs.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellInboxChanged } from "./tellOwnRooms.ts";
import { tellDocsChanged, tellNotesChanged } from "./tellRooms.ts";

/**
 * The workspace's public doc links in Settings, for its owner and admins
 * (403 `WorkspaceActionNotAllowed` for anyone else). Each answers
 * `WorkspacePublicDocLinks`: the switch and every doc with a link on, by
 * title, never a doc's text or a link's address.
 *
 * - `GET <id>/public-doc-links`: reads them.
 * - `PATCH <id>/public-doc-links` with `{ "enabled": <boolean> }`: turns
 *   public links on or off for the workspace; off turns every link off at
 *   once. A change tells everyone `MembersChanged`, so their apps load the
 *   workspaces again.
 * - `DELETE <id>/public-doc-links/<docId>`: turns one doc's link off,
 *   without the doc check, so an owner or admin turns off a link on a doc
 *   they cannot read. 404 `PublicDocLinkNotFound` for every doc without a
 *   link, a Private one or none at all.
 *
 * Turning links off tells the docs' people `DocsChanged`, and each owner
 * whose Inbox showed a link someone else turned on `InboxChanged`.
 */

const encodeLinks = HttpServerResponse.schemaJson(WorkspacePublicDocLinks);

const invalidSwitchRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "enabled": true } or { "enabled": false }.',
});

const linksResponse = (read: WorkspacePublicDocLinksRead) =>
  encodeLinks(
    {
      _tag: "WorkspacePublicDocLinks",
      enabled: read.enabled,
      links: read.links.map((link) => ({
        docId: link.docId,
        title: link.title,
        enabledByUserId: link.enabledByUserId,
        enabledByName: link.enabledByName,
        enabledAt: DateTime.fromDateUnsafe(link.enabledAt),
      })),
    },
    privateResponse,
  );

/** `GET /api/workspaces/<id>/public-doc-links`. */
const listLinks = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* linksResponse(yield* (yield* Docs).listPublicLinks(member));
  });

/** `PATCH /api/workspaces/<id>/public-doc-links`. */
const setSwitch = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(SetWorkspacePublicDocLinksRequest, invalidSwitchRequest);
    const set = yield* (yield* Docs).setPublicLinksEnabled(member, body.enabled);
    if (set.changed) {
      // As for "Show link previews": everyone's apps load the workspaces again.
      yield* tellNotesChanged(member, [], { membersChanged: true });
    }
    yield* tellDocsChanged(member.workspaceId, set.affectedDocAudienceUserIds);
    for (const ownerId of set.affectedOwnerInboxUserIds) {
      yield* tellInboxChanged({ workspaceId: member.workspaceId, userId: ownerId });
    }
    return yield* linksResponse(set.read);
  });

/** `DELETE /api/workspaces/<id>/public-doc-links/<docId>`. */
const revokeLink = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const revoked = yield* (yield* Docs).revokePublicLink(member, rawDocId);
    yield* tellDocsChanged(member.workspaceId, revoked.affectedUserIds);
    if (revoked.ownerInboxChanged) {
      yield* tellInboxChanged({ workspaceId: member.workspaceId, userId: revoked.ownerId });
    }
    return yield* linksResponse(revoked.read);
  });

/** The routes under `/api/workspaces/<id>/public-doc-links`, by the segments after it. */
export const routePublicDocLinkSettings = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [docId, ...rest] = segments;
  if (docId === undefined) {
    if (method === "GET") return answerFailures(listLinks(workspaceId));
    if (method === "PATCH") return answerFailures(setSwitch(workspaceId));
    return undefined;
  }
  if (rest.length > 0) {
    return undefined;
  }
  return method === "DELETE"
    ? answerFailures(revokeLink(workspaceId, decodeSegment(docId)))
    : undefined;
};
