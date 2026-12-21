import type { SpaceDetails as SpaceDetailsRow, SpaceSummary as SpaceSummaryRow } from "@zeke/db";
import {
  CreateSpaceDocRequest,
  CreateSpaceRequest,
  Doc,
  DocDetails,
  InvalidWorkspaceRequest,
  MoveDocToSpaceRequest,
  SetSpaceMemberRequest,
  SpaceDeleted,
  SpaceDetails,
  SpaceDocList,
  SpaceLeft,
  SpaceList,
  SpaceSummary,
  UpdateSpaceRequest,
} from "@zeke/shared";
import { canEditWithDocRole } from "@zeke/shared/docRules";
import { DateTime, Effect } from "effect";
import { captureMemberEvent } from "./analytics/Analytics.ts";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Docs } from "./Docs.ts";
import { createDocFromRequest, seededCreateMaxBodySize } from "./docSeeding.ts";
import { toDoc, toDocDetails } from "./docWire.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { requestedDocKinds, signedInMember, signedInMemberAndDoc } from "./signedInRequests.ts";
import { publishToSpaceRoute, routeSpacePublishRequest } from "./spacePublish.ts";
import { spaceActionNotAllowed, Spaces } from "./Spaces.ts";
import { tellDocAccessChanged, tellDocsDeleted, tellSpaceChanged } from "./tellDocRooms.ts";
import { tellInboxChanged } from "./tellOwnRooms.ts";
import { tellDocsChanged, tellSpaceMembershipChanged, tellSpacesChanged } from "./tellRooms.ts";

/**
 * The routes of a workspace's Spaces, under `/api/workspaces/<id>` (the
 * paths are in `Spaces.ts` of `@zeke/shared`):
 *
 * - `GET spaces`, `POST spaces`: the Spaces the person is in; a new Space.
 * - `GET`, `PATCH` and `DELETE spaces/<spaceId>`: one Space with its
 *   members; renaming or describing it; deleting it.
 * - `GET spaces/<spaceId>/docs`, `POST spaces/<spaceId>/docs`: its
 *   documents, of the kinds the client names (prose docs only when it names
 *   none); a new document in it.
 * - `POST spaces/<spaceId>/members`, `DELETE spaces/<spaceId>/members/<userId>`:
 *   adding a member or changing their role; removing one.
 * - `POST spaces/<spaceId>/leave`: leaving it.
 * - `POST spaces/<spaceId>/publish`: publishing a copy of a document into
 *   it under a client's request id (`spacePublish.ts`), and
 *   `POST spaces/<spaceId>/publish/<requestId>/images/<slotId>` staging
 *   its images first; `DELETE spaces/<spaceId>/publish/<requestId>`
 *   dropping an unfinished one.
 * - `PUT docs/<docId>/space` ({@link moveDocToSpace}, routed by
 *   `docRoutes.ts`): moving a doc into a Space, or between Spaces.
 *
 * Every route checks sign-in, then membership and the Space check in one
 * query (`Spaces.accessForUser`), then the body; moving a doc starts with
 * the doc check instead and then checks the Space its body names
 * (`Spaces.accessOf`). So someone not in a Space gets 404 `SpaceNotFound`
 * whatever their body holds, workspace owners and admins included.
 *
 * A write that changes who has the Space's documents tells the room
 * `DocsChanged` for the people whose lists changed, and the documents'
 * rooms everyone's role now (`tellDocRooms.ts`); the rooms' check
 * deadline remains the guarantee. Every write that changes a Space or its
 * members also tells `SpacesChanged` to the people in it (or just taken
 * out of it), never to a workspace owner or admin who is not; a change of
 * its documents only changes docs lists (`DocsChanged`), which the desktop
 * reads a Space's documents from.
 */

const encodeSpaceList = HttpServerResponse.schemaJson(SpaceList);
const encodeSpaceDetails = HttpServerResponse.schemaJson(SpaceDetails);
const encodeSpaceDeleted = HttpServerResponse.schemaJson(SpaceDeleted);
const encodeSpaceLeft = HttpServerResponse.schemaJson(SpaceLeft);
const encodeSpaceDocList = HttpServerResponse.schemaJson(SpaceDocList);
const encodeDoc = HttpServerResponse.schemaJson(Doc);
const encodeDocDetails = HttpServerResponse.schemaJson(DocDetails);

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "name": "…", "description": "…", "members": { "userIds": ["…"], "role": "edit" } }; the description and members are optional.',
});

const invalidUpdateRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "name": "…" } or { "description": null }.',
});

const invalidCreateDocRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "title": "…", "kind": "doc", "seed": { "snapshot": "<base64>" } }; each is optional.',
});

const invalidMemberRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "userId": "…", "role": "view" }, with a role of "view", "comment" or "edit".',
});

const invalidMoveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "spaceId": "…" }.',
});

const spaceFieldsOf = (space: SpaceSummaryRow) => ({
  id: space.id,
  name: space.name,
  description: space.description,
  createdBy: space.createdBy,
  role: space.role,
  canDelete: space.canDelete,
  memberCount: space.memberCount,
  createdAt: DateTime.fromDateUnsafe(space.createdAt),
  updatedAt: DateTime.fromDateUnsafe(space.updatedAt),
});

const toSpaceSummary = (space: SpaceSummaryRow): SpaceSummary => ({
  _tag: "SpaceSummary",
  ...spaceFieldsOf(space),
});

const toSpaceDetails = (space: SpaceDetailsRow): SpaceDetails => ({
  _tag: "SpaceDetails",
  ...spaceFieldsOf(space),
  members: space.members,
});

/** Sign-in, then membership and the Space check in one query. */
const signedInMemberAndSpace = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    return yield* (yield* Spaces).accessForUser(user, rawWorkspaceId, rawSpaceId);
  });

/** `GET /api/workspaces/<id>/spaces`. */
const listSpaces = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const spaces = yield* (yield* Spaces).list(member);
    return yield* encodeSpaceList(
      { _tag: "SpaceList", spaces: spaces.map(toSpaceSummary) },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/spaces`. */
const createSpace = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(CreateSpaceRequest, invalidCreateRequest);
    const created = yield* (yield* Spaces).create(member, body);
    // Its creator's other devices and its first members list it.
    yield* tellSpaceMembershipChanged(member, created.affectedUserIds);
    yield* captureMemberEvent(member, "space_created", {
      member_count: created.affectedUserIds.length,
    });
    return yield* encodeSpaceDetails(toSpaceDetails(created.space), privateResponse);
  });

/** `GET /api/workspaces/<id>/spaces/<spaceId>`. */
const readSpace = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    const space = yield* (yield* Spaces).get(access);
    return yield* encodeSpaceDetails(toSpaceDetails(space), privateResponse);
  });

/** `PATCH /api/workspaces/<id>/spaces/<spaceId>`. */
const updateSpace = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    const body = yield* decodeJsonBody(UpdateSpaceRequest, invalidUpdateRequest);
    const updated = yield* (yield* Spaces).update(access, body);
    // Its members, and nobody else: who has its documents did not change.
    yield* tellSpacesChanged(member.workspaceId, updated.affectedUserIds);
    return yield* encodeSpaceDetails(toSpaceDetails(updated.space), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/spaces/<spaceId>`. */
const deleteSpace = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    yield* requireJsonContentType;
    const deleted = yield* (yield* Spaces).delete(access);
    // Its documents are Private to their owners now: the others lose them.
    yield* tellSpaceChanged(member, deleted);
    yield* tellDocsDeleted(deleted.droppedPublishDocIds);
    return yield* encodeSpaceDeleted({ _tag: "SpaceDeleted", id: deleted.id }, privateResponse);
  });

/** `GET /api/workspaces/<id>/spaces/<spaceId>/docs`. */
const listSpaceDocs = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    const docs = yield* (yield* Spaces).listDocs(access, yield* requestedDocKinds);
    return yield* encodeSpaceDocList(
      { _tag: "SpaceDocList", docs: docs.map(toDoc) },
      privateResponse,
    );
  });

/**
 * `POST /api/workspaces/<id>/spaces/<spaceId>/docs`: empty, or started
 * from a seed (`docSeeding.ts`), read before the doc is created.
 */
const createSpaceDoc = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    // Checked again under the Space's lock; checked first here so a viewer
    // never has a seed decoded.
    if (!canEditWithDocRole(access.spaceRole)) {
      return yield* spaceActionNotAllowed;
    }
    const body = yield* decodeJsonBody(CreateSpaceDocRequest, invalidCreateDocRequest, {
      maxBodySize: seededCreateMaxBodySize,
    });
    const spaces = yield* Spaces;
    const { seed, ...fields } = body;
    const created = yield* createDocFromRequest(member, fields.kind, seed, (start) =>
      spaces.createDoc(access, { ...fields, ...start }),
    );
    yield* tellDocsChanged(member.workspaceId, created.affectedUserIds);
    yield* captureMemberEvent(member, "doc_created", {
      doc_kind: created.doc.kind,
      in_space: true,
      seeded: seed !== undefined,
    });
    return yield* encodeDoc(toDoc(created.doc), privateResponse);
  });

/** `POST /api/workspaces/<id>/spaces/<spaceId>/members`. */
const setSpaceMember = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    const body = yield* decodeJsonBody(SetSpaceMemberRequest, invalidMemberRequest);
    const set = yield* (yield* Spaces).setMember(access, body);
    yield* tellSpaceChanged(member, set);
    return yield* encodeSpaceDetails(toSpaceDetails(set.space), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/spaces/<spaceId>/members/<userId>`. */
const removeSpaceMember = (rawWorkspaceId: string, rawSpaceId: string, rawUserId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    yield* requireJsonContentType;
    const removed = yield* (yield* Spaces).removeMember(access, rawUserId);
    yield* tellSpaceChanged(member, removed);
    yield* tellDocsDeleted(removed.droppedPublishDocIds);
    return yield* encodeSpaceDetails(toSpaceDetails(removed.space), privateResponse);
  });

/** `POST /api/workspaces/<id>/spaces/<spaceId>/leave`. */
const leaveSpace = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndSpace(rawWorkspaceId, rawSpaceId);
    yield* requireJsonContentType;
    const left = yield* (yield* Spaces).leave(access);
    yield* tellSpaceChanged(member, left);
    yield* tellDocsDeleted(left.droppedPublishDocIds);
    return yield* encodeSpaceLeft({ _tag: "SpaceLeft", id: left.spaceId }, privateResponse);
  });

/**
 * `PUT /api/workspaces/<id>/docs/<docId>/space`: the doc check (with the
 * client's kinds) first, then the Space the body names, checked as the
 * person's own membership, never trusted.
 */
export const moveDocToSpace = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(MoveDocToSpaceRequest, invalidMoveRequest);
    const spaces = yield* Spaces;
    const space = yield* spaces.accessOf(member, body.spaceId);
    const moved = yield* spaces.moveDoc(access, space);
    yield* tellDocsChanged(member.workspaceId, moved.affectedUserIds);
    // Everyone who had it or has it now: the old Space's members who are
    // not in the new one lose it, those in both take the new Space's role.
    yield* tellDocAccessChanged(access, moved.changedUserIds, { moved: true });
    if (moved.ownerInboxChanged) {
      yield* tellInboxChanged(member);
    }
    const docs = yield* Docs;
    return yield* encodeDocDetails(toDocDetails(moved.doc, docs.publicDocUrl), privateResponse);
  });

/**
 * The route for `segments` under `/api/workspaces/<id>/` that start with
 * `spaces`, with its failures answered, or `undefined` when there is none.
 */
export const routeSpaces = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [, rawSpace, action, rawItem, ...rest] = segments;
  if (action === "publish" && rawSpace !== undefined && rawItem !== undefined) {
    return routeSpacePublishRequest(method, workspaceId, decodeSegment(rawSpace), rawItem, rest);
  }
  if (rest.length > 0) {
    return undefined;
  }
  if (rawSpace === undefined) {
    if (method === "GET") return answerFailures(listSpaces(workspaceId));
    if (method === "POST") return answerFailures(createSpace(workspaceId));
    return undefined;
  }
  const spaceId = decodeSegment(rawSpace);
  if (action === undefined) {
    if (method === "GET") return answerFailures(readSpace(workspaceId, spaceId));
    if (method === "PATCH") return answerFailures(updateSpace(workspaceId, spaceId));
    if (method === "DELETE") return answerFailures(deleteSpace(workspaceId, spaceId));
    return undefined;
  }
  if (action === "docs" && rawItem === undefined) {
    if (method === "GET") return answerFailures(listSpaceDocs(workspaceId, spaceId));
    if (method === "POST") return answerFailures(createSpaceDoc(workspaceId, spaceId));
    return undefined;
  }
  if (action === "members") {
    if (rawItem === undefined) {
      return method === "POST" ? answerFailures(setSpaceMember(workspaceId, spaceId)) : undefined;
    }
    return method === "DELETE"
      ? answerFailures(removeSpaceMember(workspaceId, spaceId, decodeSegment(rawItem)))
      : undefined;
  }
  if (action === "leave" && rawItem === undefined) {
    return method === "POST" ? answerFailures(leaveSpace(workspaceId, spaceId)) : undefined;
  }
  if (action === "publish" && rawItem === undefined) {
    return method === "POST"
      ? answerFailures(publishToSpaceRoute(workspaceId, spaceId))
      : undefined;
  }
  return undefined;
};
