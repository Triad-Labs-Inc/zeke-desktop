import type {
  DocFolder as DocFolderRow,
  DocSharedEvent,
  DocShareTarget,
  WorkspaceMember,
} from "@zeke/db";
import {
  ArrangeRequest,
  CreateDocFolderRequest,
  CreateDocRequest,
  Doc,
  docChannelMembersQueryName,
  DocDeleted,
  DocDetails,
  DocFolder,
  DocFolderDeleted,
  DocList,
  DocLiveChecked,
  InvalidWorkspaceRequest,
  MoveDocRequest,
  RenameDocFolderRequest,
  RenameDocRequest,
  SetDocPublicLinkRequest,
  ShareDocRequest,
  UnshareDocRequest,
} from "@zeke/shared/Server";
import { docMaxPresenceNameLength } from "@zeke/shared/docSyncProtocol";
import { DateTime, Effect } from "effect";
import { captureMemberEvent } from "./analytics/Analytics.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Channels } from "./Channels.ts";
import { Conversations } from "./Conversations.ts";
import { DocRooms } from "./DocRooms.ts";
import { routeDocComments } from "./docCommentRoutes.ts";
import { routeDocImages } from "./docImageRoutes.ts";
import { routeDocLinkPreviews } from "./docLinkPreviewRoutes.ts";
import { createDocFromRequest, seededCreateMaxBodySize } from "./docSeeding.ts";
import { routeDocAgentRuns } from "./docAgentRunRoutes.ts";
import { routeDocVersions } from "./docVersionRoutes.ts";
import { toDoc, toDocDetails } from "./docWire.ts";
import { Docs } from "./Docs.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { Push } from "./Push.ts";
import {
  bearerDocAccessWithSession,
  requestedDocKinds,
  requireWebSocketUpgrade,
  signedInMember,
  signedInMemberAndDoc,
} from "./signedInRequests.ts";
import {
  arrangeDoc,
  invalidArrangeRequest,
  moveDocToSpace,
  setDocSpaceFolder,
} from "./spaceRoutes.ts";
import { tellDocAccessChanged, tellDocsDeleted } from "./tellDocRooms.ts";
import { tellInboxChanged } from "./tellOwnRooms.ts";
import { tellArranged, tellDocCardPosted, tellDocsChanged } from "./tellRooms.ts";

/**
 * The routes of a workspace's docs and of a person's doc folders, under
 * `/api/workspaces/<id>` (the paths are in `Docs.ts` of `@zeke/shared`):
 *
 * - `GET docs`, `POST docs`: the person's docs and folders; a new Private doc.
 * - `GET`, `PATCH` and `DELETE docs/<docId>`: one doc with its access
 *   list; renaming it; deleting it.
 * - `PUT docs/<docId>/folder`: moving it into or out of a folder.
 * - `PUT docs/<docId>/space`: moving it into a Space, or between Spaces
 *   (`spaceRoutes.ts`).
 * - `PUT docs/<docId>/space-folder`: moving a Space's document into or out
 *   of the Space's folders, and `PUT docs/<docId>/position`: putting a doc
 *   after another item of the place it is in (`spaceRoutes.ts`).
 * - `POST docs/<docId>/share` and `…/unshare`: its access list. A new
 *   entry also posts a doc card in the channel, or in the one-to-one with
 *   the person ({@link postCardFor}).
 * - `POST docs/<docId>/make-private`: every entry removed at once, the doc
 *   taken out of its Space, and the public link turned off.
 * - `POST docs/<docId>/public-link`: the doc's public link on or off (its
 *   owner and editors). When someone other than the owner turns it on, or
 *   a link they turned on goes (off, Private, deleted), the owner's Inbox
 *   hears `InboxChanged`; turning it on also queues the owner's push. The
 *   public page itself is `publicDocPage.ts`.
 * - `docs/<docId>/comments…`: the doc's comments (`docCommentRoutes.ts`).
 * - `docs/<docId>/agent-runs…`: what agents changed in a Space's prose
 *   doc or whiteboard (`docAgentRunRoutes.ts`).
 * - `docs/<docId>/versions…`: the doc's kept versions (`docVersionRoutes.ts`).
 * - `docs/<docId>/images…`: the doc's images (`docImageRoutes.ts`).
 * - `docs/<docId>/link-previews…`: the doc's link previews (`docLinkPreviewRoutes.ts`).
 * - `POST doc-folders`, `PATCH` and `DELETE doc-folders/<folderId>`, and
 *   `PUT doc-folders/<folderId>/position`.
 * - `GET docs/<docId>/live` with `Upgrade: websocket`: the doc's live
 *   connection; the answer is its room's 101. `POST docs/<docId>/live/check`
 *   hands the room the person's role read again, and answers it. Both take
 *   the session from a bearer token only, never a cookie, as the
 *   workspace's live routes do (`withoutCookies`).
 *
 * Every route checks in the order of `workspaceRoutes.ts`: sign-in, then
 * membership, then (for a route that names one doc) the doc check
 * (`Docs.accessOf`) and that the client can open the doc's kind
 * (`requestedDocKinds`), then the body. A list, like an open, holds
 * `slides` and `sheets` only for a client that names them. So someone who
 * may not see a doc gets 404 `DocNotFound` whatever their body holds.
 * Deleting skips the doc check: an owner or admin may delete a Shared doc
 * they have no role on, and `Docs.delete` answers `DocNotFound` itself for
 * a Private doc of someone else and a doc of a kind the client did not name.
 *
 * Each write then tells the room `DocsChanged` for exactly the people who
 * had or have the doc; a folder, and a doc while it is Private, are its
 * owner's alone, so only they hear of them. A change of the access list
 * also tells the doc's room everyone's role now, and a delete closes it
 * (`tellDocRooms.ts`).
 */

const encodeDoc = HttpServerResponse.schemaJson(Doc);
const encodeDocDetails = HttpServerResponse.schemaJson(DocDetails);
const encodeDocList = HttpServerResponse.schemaJson(DocList);
const encodeDocDeleted = HttpServerResponse.schemaJson(DocDeleted);
const encodeDocFolder = HttpServerResponse.schemaJson(DocFolder);
const encodeDocFolderDeleted = HttpServerResponse.schemaJson(DocFolderDeleted);
const encodeDocLiveChecked = HttpServerResponse.schemaJson(DocLiveChecked);

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "title": "…", "folderId": null, "kind": "doc", "seed": { "snapshot": "<base64>" } }; each is optional.',
});

const invalidRenameRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "title": "…" }.',
});

const invalidMoveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "folderId": "…" }, or { "folderId": null } for no folder.',
});

const invalidShareRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "target": { "kind": "user", "userId": "…" }, "role": "view" }, with a target of kind "user" or "channel" and a role of "view", "comment" or "edit".',
});

const invalidUnshareRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "target": { "kind": "channel", "channelId": "…" } }.',
});

const invalidFolderRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "name": "…" }.',
});

const invalidPublicLinkRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "enabled": true }.',
});

const toDocFolder = (folder: DocFolderRow): DocFolder => ({
  _tag: "DocFolder",
  id: folder.id,
  name: folder.name,
  position: folder.position,
  createdAt: DateTime.fromDateUnsafe(folder.createdAt),
  updatedAt: DateTime.fromDateUnsafe(folder.updatedAt),
});

/** `GET /api/workspaces/<id>/docs`. */
const listDocs = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const listed = yield* (yield* Docs).list(member, yield* requestedDocKinds);
    return yield* encodeDocList(
      {
        _tag: "DocList",
        docs: listed.docs.map(toDoc),
        folders: listed.folders.map(toDocFolder),
      },
      privateResponse,
    );
  });

/**
 * `POST /api/workspaces/<id>/docs`: empty, or started from a seed
 * (`docSeeding.ts`), read before the doc is created.
 */
const createDoc = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(CreateDocRequest, invalidCreateRequest, {
      maxBodySize: seededCreateMaxBodySize,
    });
    const docs = yield* Docs;
    const { seed, ...fields } = body;
    const { doc } = yield* createDocFromRequest(member, fields.kind, seed, (start) =>
      Effect.map(docs.create(member, { ...fields, ...start }), (created) => ({ doc: created })),
    );
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    yield* captureMemberEvent(member, "doc_created", {
      doc_kind: doc.kind,
      in_space: false,
      seeded: seed !== undefined,
    });
    return yield* encodeDoc(toDoc(doc), privateResponse);
  });

/** `GET /api/workspaces/<id>/docs/<docId>`. */
const readDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.originalUrl).searchParams;
    const docs = yield* Docs;
    const details = yield* docs.get(access, {
      includeChannelMembers: query.get(docChannelMembersQueryName) === "1",
    });
    return yield* encodeDocDetails(toDocDetails(details, docs.publicDocUrl), privateResponse);
  });

/** `PATCH /api/workspaces/<id>/docs/<docId>`. */
const renameDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(RenameDocRequest, invalidRenameRequest);
    const renamed = yield* (yield* Docs).rename(access, body.title);
    yield* tellDocsChanged(member.workspaceId, renamed.affectedUserIds);
    return yield* encodeDoc(toDoc(renamed.doc), privateResponse);
  });

/** `PUT /api/workspaces/<id>/docs/<docId>/folder`. */
const moveDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(MoveDocRequest, invalidMoveRequest);
    const doc = yield* (yield* Docs).move(access, body.folderId);
    // The folder is its owner's alone: nobody else's list changed.
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDoc(toDoc(doc), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/docs/<docId>`. */
const deleteDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const kinds = yield* requestedDocKinds;
    const deleted = yield* (yield* Docs).delete(member, rawDocId, kinds);
    // An admin deleting a Shared doc may not have had it themselves.
    yield* tellDocsChanged(member.workspaceId, [
      ...new Set([...deleted.affectedUserIds, member.userId]),
    ]);
    if (deleted.ownerInboxChanged) {
      yield* tellInboxChanged({ workspaceId: member.workspaceId, userId: deleted.ownerId });
    }
    yield* tellDocsDeleted([deleted.id]);
    return yield* encodeDocDeleted({ _tag: "DocDeleted", id: deleted.id }, privateResponse);
  });

/**
 * Posts the card of a doc just shared: in the channel, or in the sharer's
 * one-to-one with the person, opened (or made) here. The share already
 * committed, so nothing here fails the request: a channel the sharer is
 * not in, or any other refusal, is logged and skipped.
 */
const postCardFor = (member: WorkspaceMember, target: DocShareTarget, card: DocSharedEvent) =>
  Effect.gen(function* () {
    const channelId =
      target.kind === "channel"
        ? target.channelId
        : (yield* (yield* Conversations).start(member, [target.userId])).conversation.id;
    const channelAccess = yield* (yield* Channels).accessTo(member, channelId);
    const posted = yield* (yield* Docs).postCard(channelAccess, card);
    yield* tellDocCardPosted(channelAccess, posted);
  }).pipe(
    Effect.catchCause(() => Effect.logWarning("Posting a doc card failed; the share stands.")),
  );

/** `POST /api/workspaces/<id>/docs/<docId>/share`. */
const shareDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(ShareDocRequest, invalidShareRequest);
    const docs = yield* Docs;
    const changed = yield* docs.share(access, body);
    yield* tellDocsChanged(member.workspaceId, changed.affectedUserIds);
    yield* tellDocAccessChanged(access, changed.affectedUserIds);
    if (changed.added) {
      yield* postCardFor(member, body.target, {
        docId: changed.doc.id,
        title: changed.doc.title,
        role: body.role,
      });
    }
    return yield* encodeDocDetails(toDocDetails(changed.doc, docs.publicDocUrl), privateResponse);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/make-private`. */
const makeDocPrivate = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    yield* requireJsonContentType;
    const docs = yield* Docs;
    const changed = yield* docs.makePrivate(access);
    yield* tellDocsChanged(member.workspaceId, changed.affectedUserIds);
    yield* tellDocAccessChanged(access, changed.affectedUserIds);
    if (changed.ownerInboxChanged) {
      yield* tellInboxChanged(member);
    }
    return yield* encodeDocDetails(toDocDetails(changed.doc, docs.publicDocUrl), privateResponse);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/unshare`. */
const unshareDoc = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(UnshareDocRequest, invalidUnshareRequest);
    const docs = yield* Docs;
    const changed = yield* docs.unshare(access, body.target);
    yield* tellDocsChanged(member.workspaceId, changed.affectedUserIds);
    yield* tellDocAccessChanged(access, changed.affectedUserIds);
    return yield* encodeDocDetails(toDocDetails(changed.doc, docs.publicDocUrl), privateResponse);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/public-link`. */
const setPublicLink = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndDoc(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(SetDocPublicLinkRequest, invalidPublicLinkRequest);
    const docs = yield* Docs;
    const changed = yield* docs.setPublicLink(access, body.enabled);
    if (changed.changed) {
      yield* tellDocsChanged(member.workspaceId, changed.affectedUserIds);
    }
    if (changed.notifyOwner) {
      yield* tellInboxChanged({ workspaceId: member.workspaceId, userId: changed.ownerId });
      if (body.enabled) {
        // Someone else turned it on: the owner's phone hears of it too.
        yield* (yield* Push).docPublicLinkTurnedOn(access, access.userId);
      }
    }
    return yield* encodeDocDetails(toDocDetails(changed.doc, docs.publicDocUrl), privateResponse);
  });

/** Sign-in with a bearer token only, then membership and doc access in one query. */
const bearerDocAccess = bearerDocAccessWithSession;

/** `GET /api/workspaces/<id>/docs/<docId>/live`. */
/**
 * The name the doc's others see: at most `docMaxPresenceNameLength` UTF-16
 * units (what a presence frame allows), cut between code points so an
 * emoji is never split.
 */
const presenceNameOf = (name: string) => {
  let kept = "";
  for (const char of name.trim()) {
    if (kept.length + char.length > docMaxPresenceNameLength) {
      break;
    }
    kept += char;
  }
  return kept;
};

const openDocLive = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { session, access } = yield* bearerDocAccess(rawWorkspaceId, rawDocId);
    const notUpgrade = yield* requireWebSocketUpgrade;
    if (notUpgrade !== undefined) {
      return notUpgrade;
    }
    return yield* (yield* DocRooms).connect({
      workspaceId: access.workspaceId,
      docId: access.docId,
      userId: access.userId,
      userName: presenceNameOf(session.user.name),
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt.getTime(),
      role: access.docRole,
      formatVersion: access.formatVersion,
      readAtMicros: access.readAtMicros,
      spaceId: access.spaceId,
      kind: access.docKind,
    });
  });

/** `POST /api/workspaces/<id>/docs/<docId>/live/check`. */
const checkDocLive = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { session, access } = yield* bearerDocAccess(rawWorkspaceId, rawDocId);
    yield* requireJsonContentType;
    yield* (yield* DocRooms).check(access.docId, {
      userId: access.userId,
      sessionId: session.sessionId,
      sessionExpiresAt: session.expiresAt.getTime(),
      role: access.docRole,
      readAtMicros: access.readAtMicros,
      formatVersion: access.formatVersion,
      spaceId: access.spaceId,
    });
    return yield* encodeDocLiveChecked(
      { _tag: "DocLiveChecked", role: access.docRole, formatVersion: access.formatVersion },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/doc-folders`. */
const createFolder = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(CreateDocFolderRequest, invalidFolderRequest);
    const folder = yield* (yield* Docs).createFolder(member, body.name);
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDocFolder(toDocFolder(folder), privateResponse);
  });

/** `PATCH /api/workspaces/<id>/doc-folders/<folderId>`. */
const renameFolder = (rawWorkspaceId: string, rawFolderId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(RenameDocFolderRequest, invalidFolderRequest);
    const folder = yield* (yield* Docs).renameFolder(member, rawFolderId, body.name);
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDocFolder(toDocFolder(folder), privateResponse);
  });

/** `PUT /api/workspaces/<id>/doc-folders/<folderId>/position`. */
const arrangeFolder = (rawWorkspaceId: string, rawFolderId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(ArrangeRequest, invalidArrangeRequest);
    const arranged = yield* (yield* Docs).arrangeFolder(member, rawFolderId, body.after);
    yield* tellArranged(member.workspaceId, arranged);
    return yield* encodeDocFolder(toDocFolder(arranged.folder), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/doc-folders/<folderId>`. */
const deleteFolder = (rawWorkspaceId: string, rawFolderId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const movedDocIds = yield* (yield* Docs).deleteFolder(member, rawFolderId);
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDocFolderDeleted(
      { _tag: "DocFolderDeleted", id: rawFolderId.toLowerCase(), movedDocIds },
      privateResponse,
    );
  });

/**
 * The route for `segments` under `/api/workspaces/<id>/` that start with
 * `docs` or `doc-folders`, with its failures answered, or `undefined`
 * when there is none.
 */
export const routeDocs = (method: string, workspaceId: string, segments: ReadonlyArray<string>) => {
  const [collection, rawItem, action, ...rest] = segments;
  const item = rawItem === undefined ? undefined : decodeSegment(rawItem);
  if (collection === "docs" && item !== undefined && action === "live") {
    if (rest.length === 0) {
      return method === "GET" ? answerFailures(openDocLive(workspaceId, item)) : undefined;
    }
    if (rest.length === 1 && rest[0] === "check") {
      return method === "POST" ? answerFailures(checkDocLive(workspaceId, item)) : undefined;
    }
    return undefined;
  }
  if (collection === "docs" && item !== undefined && action === "comments") {
    return routeDocComments(method, workspaceId, item, rest);
  }
  if (collection === "docs" && item !== undefined && action === "agent-runs") {
    return routeDocAgentRuns(method, workspaceId, item, rest);
  }
  if (collection === "docs" && item !== undefined && action === "versions") {
    return routeDocVersions(method, workspaceId, item, rest);
  }
  if (collection === "docs" && item !== undefined && action === "images") {
    return routeDocImages(method, workspaceId, item, rest);
  }
  if (collection === "docs" && item !== undefined && action === "link-previews") {
    return routeDocLinkPreviews(method, workspaceId, item, rest);
  }
  if (rest.length > 0) {
    return undefined;
  }
  if (collection === "docs") {
    if (item === undefined) {
      if (method === "GET") return answerFailures(listDocs(workspaceId));
      if (method === "POST") return answerFailures(createDoc(workspaceId));
      return undefined;
    }
    if (action === undefined) {
      if (method === "GET") return answerFailures(readDoc(workspaceId, item));
      if (method === "PATCH") return answerFailures(renameDoc(workspaceId, item));
      if (method === "DELETE") return answerFailures(deleteDoc(workspaceId, item));
      return undefined;
    }
    if (action === "folder") {
      return method === "PUT" ? answerFailures(moveDoc(workspaceId, item)) : undefined;
    }
    if (action === "space") {
      return method === "PUT" ? answerFailures(moveDocToSpace(workspaceId, item)) : undefined;
    }
    if (action === "space-folder") {
      return method === "PUT" ? answerFailures(setDocSpaceFolder(workspaceId, item)) : undefined;
    }
    if (action === "position") {
      return method === "PUT" ? answerFailures(arrangeDoc(workspaceId, item)) : undefined;
    }
    if (action === "share") {
      return method === "POST" ? answerFailures(shareDoc(workspaceId, item)) : undefined;
    }
    if (action === "unshare") {
      return method === "POST" ? answerFailures(unshareDoc(workspaceId, item)) : undefined;
    }
    if (action === "make-private") {
      return method === "POST" ? answerFailures(makeDocPrivate(workspaceId, item)) : undefined;
    }
    if (action === "public-link") {
      return method === "POST" ? answerFailures(setPublicLink(workspaceId, item)) : undefined;
    }
    return undefined;
  }
  if (collection === "doc-folders" && item !== undefined && action === "position") {
    return method === "PUT" ? answerFailures(arrangeFolder(workspaceId, item)) : undefined;
  }
  if (collection === "doc-folders" && action === undefined) {
    if (item === undefined) {
      return method === "POST" ? answerFailures(createFolder(workspaceId)) : undefined;
    }
    if (method === "PATCH") return answerFailures(renameFolder(workspaceId, item));
    if (method === "DELETE") return answerFailures(deleteFolder(workspaceId, item));
    return undefined;
  }
  return undefined;
};
