import {
  CreateWorkspaceRequest,
  InvalidWorkspaceRequest,
  RenameWorkspaceRequest,
  SetWorkspaceLinkPreviewsRequest,
  Workspace,
  WorkspaceList,
  WorkspaceStorage,
  workspaceNameMaxLength,
  workspacesPath,
} from "@zeke/shared/Server";
import { Effect } from "effect";
import { Analytics } from "./analytics/Analytics.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { routeChannels } from "./channelRoutes.ts";
import { routeConversations } from "./conversationRoutes.ts";
import { routeDocs } from "./docRoutes.ts";
import { routeEmoji } from "./emojiRoutes.ts";
import { routeWorkspaceInvites } from "./inviteRoutes.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
  toWorkspace,
} from "./jsonRoutes.ts";
import { routeLive } from "./liveRoutes.ts";
import { changeMember, leave, listMembers, removeMember } from "./memberRoutes.ts";
import { routeWorkspaceRetention } from "./messageRetentionRoutes.ts";
import { routePublicDocLinkSettings } from "./publicDocLinkSettingsRoutes.ts";
import { routeWorkspaceSlack } from "./slack/slackRoutes.ts";
import { Slack } from "./Slack.ts";
import { tellNotesChanged, tellWorkspaceDeleted } from "./tellRooms.ts";
import { tellDocsDeleted } from "./tellDocRooms.ts";
import { routeWorkspaceInbox } from "./inboxRoutes.ts";
import { routeWorkspaceDrafts } from "./draftRoutes.ts";
import { routeWorkspaceSaved } from "./savedItemRoutes.ts";
import { routeWorkspaceSearch } from "./searchRoutes.ts";
import { routeSpaces } from "./spaceRoutes.ts";
import { routeWorkspaceThreads } from "./threadRoutes.ts";
import { routeWhiteboardCards } from "./whiteboardCardRoutes.ts";
import { routeWorkspaceIcon } from "./workspaceIconRoutes.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The routes under `/api/workspaces`:
 *
 * - `GET /api/workspaces`: the signed-in person's workspaces.
 * - `POST /api/workspaces` with `{ "name": "…" }`: creates one, with them as
 *   its owner.
 * - `PATCH /api/workspaces/<id>` with `{ "name": "…" }`: renames one; owners
 *   only.
 * - `DELETE /api/workspaces/<id>`: permanently deletes one; owners and admins
 *   only. Carries no body (`content-type: application/json`) and answers the
 *   signed-in person's remaining `WorkspaceList`.
 * - `PUT /api/workspaces/<id>/link-previews` with `{ "on": <boolean> }`:
 *   turns its "Show link previews" on or off; owners and admins only
 *   (403 `WorkspaceActionNotAllowed` for anyone else). Answers the
 *   `Workspace` with its switch. A change tells everyone in the workspace
 *   `MembersChanged`, so their apps load the workspaces again, and reads
 *   answer previews, or none, from then on.
 * - `PUT /api/workspaces/<id>/message-retention` and
 *   `GET <id>/message-retention/estimate?keep=`: its "Keep messages"
 *   (`messageRetentionRoutes.ts`).
 * - `GET`, `PUT` and `DELETE /api/workspaces/<id>/icon`: its picture
 *   (`workspaceIconRoutes.ts`).
 * - `GET /api/workspaces/<id>/storage`: how much of its file storage its
 *   files hold, against its pool (`storagePool.ts` in `@zeke/shared`);
 *   owners and admins only (403 `WorkspaceActionNotAllowed` for anyone
 *   else). Answers `WorkspaceStorage`.
 * - The member routes (`memberRoutes.ts`): `GET <id>/members`,
 *   `PATCH` and `DELETE <id>/members/<userId>`, `POST <id>/leave`.
 * - The invite routes (`inviteRoutes.ts`): `GET` and `POST <id>/invites`,
 *   `POST <id>/invites/email`, `POST <id>/invites/<inviteId>/resend`,
 *   `DELETE <id>/invites/<inviteId>`.
 * - The channel routes (`channelRoutes.ts`): everything under
 *   `<id>/channels` and `<id>/public-channels`, and
 *   `GET <id>/channel-sequences` (`messageRoutes.ts`).
 * - The thread routes (`threadRoutes.ts`): `GET <id>/threads`, the
 *   threads the person follows across the workspace.
 * - The Inbox routes (`inboxRoutes.ts`): `GET <id>/inbox`,
 *   `POST <id>/inbox/read` and `POST <id>/inbox/mark-all-read`.
 * - The search route (`searchRoutes.ts`): `GET <id>/search`.
 * - The saved item routes (`savedItemRoutes.ts`): `GET <id>/saved`,
 *   `GET <id>/saved/due-count`, `PATCH` and `DELETE <id>/saved/<savedItemId>`
 *   (saving a message is under its channel's messages, as its pin is:
 *   `pinRoutes.ts`).
 * - The draft routes (`draftRoutes.ts`): `GET <id>/drafts` and
 *   `DELETE <id>/drafts/<draftId>` (saving one is under its channel).
 * - The conversation routes (`conversationRoutes.ts`): everything under
 *   `<id>/conversations`, and `GET <id>/conversation-candidates`.
 * - The live routes (`liveRoutes.ts`): `GET <id>/live`, the WebSocket, and
 *   `POST <id>/live/check`.
 * - The Slack routes (`slack/slackRoutes.ts`): `GET <id>/slack`,
 *   `POST <id>/slack/connect`, `<id>/slack/disconnect`,
 *   `<id>/slack/account/disconnect` and `<id>/slack/refresh`,
 *   `GET <id>/slack/people` and `PUT <id>/slack/people/<personId>/match`.
 * - The custom emoji routes (`emojiRoutes.ts`): everything under
 *   `<id>/emoji`, the import from Slack included.
 * - The doc routes (`docRoutes.ts`): everything under `<id>/docs` and
 *   `<id>/doc-folders`.
 * - The whiteboard card routes (`whiteboardCardRoutes.ts`): `POST
 *   <id>/whiteboard-cards` and `GET
 *   <id>/whiteboard-cards/<slides|sheets>/<docId>`.
 * - The public doc links in Settings (`publicDocLinkSettingsRoutes.ts`):
 *   `GET` and `PATCH <id>/public-doc-links`, `DELETE
 *   <id>/public-doc-links/<docId>`.
 *
 * Success is 200, never 201: the desktop app reads a success's body only
 * from a 200. A refusal (400, 403, 404, 409) must carry its tagged JSON
 * body (`answerFailures`), or the desktop app takes it for a proxy's page.
 *
 * Every route checks in the same order: sign-in first, then membership of
 * the workspace the path names (`Workspaces.memberOf`), then (for a route
 * that names a channel) the channel check, then the body, then the role. So
 * a person who is not a member gets 404 whatever their body holds, and
 * learns nothing about the workspace.
 */

const encodeWorkspace = HttpServerResponse.schemaJson(Workspace);
const encodeWorkspaceList = HttpServerResponse.schemaJson(WorkspaceList);
const encodeWorkspaceStorage = HttpServerResponse.schemaJson(WorkspaceStorage);

const invalidNameRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…" } with a name of 1 to ${workspaceNameMaxLength} characters: at least one visible, and no control characters, line separators or text direction controls.`,
});

/** Whether a request path belongs to the workspace routes. */
export const isWorkspacesPath = (pathname: string) =>
  pathname === workspacesPath || pathname.startsWith(`${workspacesPath}/`);

/** `GET /api/workspaces`. */
const listWorkspaces = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const workspaces = yield* (yield* Workspaces).list(user);
  return yield* encodeWorkspaceList(
    { _tag: "WorkspaceList", workspaces: workspaces.map(toWorkspace) },
    privateResponse,
  );
});

/** `POST /api/workspaces`. */
const createWorkspace = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(CreateWorkspaceRequest, invalidNameRequest);
  const workspace = yield* (yield* Workspaces).create(user, body.name);
  yield* (yield* Analytics).capture({
    distinctId: user.id,
    workspaceId: workspace.id,
    event: "workspace_created",
  });
  return yield* encodeWorkspace(toWorkspace(workspace), privateResponse);
});

/** `PATCH /api/workspaces/<id>`. */
const renameWorkspace = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(RenameWorkspaceRequest, invalidNameRequest);
    const workspace = yield* workspaces.rename(member, body.name);
    return yield* encodeWorkspace(toWorkspace(workspace), privateResponse);
  });

/** `DELETE /api/workspaces/<id>`. */
const deleteWorkspace = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const deleted = yield* workspaces.delete(member);
    yield* (yield* Slack).revokeQueuedSoon(deleted.revokedSlackTokens);
    yield* tellWorkspaceDeleted(member.workspaceId, deleted.memberUserIds);
    yield* tellDocsDeleted(deleted.docIds);
    const remaining = yield* workspaces.list(user);
    return yield* encodeWorkspaceList(
      { _tag: "WorkspaceList", workspaces: remaining.map(toWorkspace) },
      privateResponse,
    );
  });

const invalidLinkPreviewsRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "on": true } or { "on": false }.',
});

/** `PUT /api/workspaces/<id>/link-previews`. */
const setLinkPreviews = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(SetWorkspaceLinkPreviewsRequest, invalidLinkPreviewsRequest);
    const set = yield* workspaces.setLinkPreviews(member, body.on);
    if (set.changed) {
      // Nobody's channels changed: the room only tells everyone the
      // workspace changed, and their apps load the workspaces again.
      yield* tellNotesChanged(member, [], { membersChanged: true });
    }
    return yield* encodeWorkspace(toWorkspace(set.workspace), privateResponse);
  });

/** `GET /api/workspaces/<id>/storage`. */
const readStorage = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    const storage = yield* workspaces.storage(member);
    return yield* encodeWorkspaceStorage(
      {
        _tag: "WorkspaceStorage",
        usedBytes: storage.usedBytes,
        limitBytes: storage.limitBytes,
        members: storage.members,
      },
      privateResponse,
    );
  });

/**
 * The route for a path under `/api/workspaces/`, split into its segments,
 * with its failures answered, or `undefined` when there is none. Every
 * segment must be non-empty, so a trailing slash or a double slash matches
 * nothing.
 */
const routeUnderWorkspace = (method: string, segments: ReadonlyArray<string>) => {
  if (segments.some((segment) => segment === "")) {
    return undefined;
  }
  const [workspaceId = "", ...underWorkspace] = segments;
  const [collection, item, ...rest] = underWorkspace;
  // The channel routes go deeper than the others, so they match their own
  // segments.
  if (
    collection === "channels" ||
    collection === "public-channels" ||
    collection === "channel-sequences"
  ) {
    return routeChannels(method, workspaceId, underWorkspace);
  }
  if (collection === "conversations" || collection === "conversation-candidates") {
    return routeConversations(method, workspaceId, underWorkspace);
  }
  if (collection === "docs" || collection === "doc-folders") {
    return routeDocs(method, workspaceId, underWorkspace);
  }
  if (collection === "spaces") {
    return routeSpaces(method, workspaceId, underWorkspace);
  }
  if (collection === "slack") {
    return routeWorkspaceSlack(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "emoji") {
    return routeEmoji(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "message-retention") {
    return routeWorkspaceRetention(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "invites") {
    return routeWorkspaceInvites(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "inbox") {
    return routeWorkspaceInbox(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "saved") {
    return routeWorkspaceSaved(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "drafts") {
    return routeWorkspaceDrafts(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "whiteboard-cards") {
    return routeWhiteboardCards(method, workspaceId, underWorkspace.slice(1));
  }
  if (collection === "public-doc-links") {
    return routePublicDocLinkSettings(method, workspaceId, underWorkspace.slice(1));
  }
  if (rest.length > 0) {
    return undefined;
  }
  if (collection === undefined) {
    if (method === "PATCH") return answerFailures(renameWorkspace(workspaceId));
    if (method === "DELETE") return answerFailures(deleteWorkspace(workspaceId));
    return undefined;
  }
  if (collection === "link-previews" && item === undefined) {
    return method === "PUT" ? answerFailures(setLinkPreviews(workspaceId)) : undefined;
  }
  if (collection === "threads" && item === undefined) {
    return routeWorkspaceThreads(method, workspaceId);
  }
  if (collection === "search" && item === undefined) {
    return routeWorkspaceSearch(method, workspaceId);
  }
  if (collection === "storage" && item === undefined) {
    return method === "GET" ? answerFailures(readStorage(workspaceId)) : undefined;
  }
  if (collection === "icon" && item === undefined) {
    return routeWorkspaceIcon(method, workspaceId);
  }
  if (collection === "live") {
    return routeLive(method, workspaceId, item);
  }
  if (collection === "leave" && item === undefined) {
    return method === "POST" ? answerFailures(leave(workspaceId)) : undefined;
  }
  if (collection === "members") {
    if (item === undefined) {
      return method === "GET" ? answerFailures(listMembers(workspaceId)) : undefined;
    }
    const userId = decodeSegment(item);
    if (method === "PATCH") return answerFailures(changeMember(workspaceId, userId));
    if (method === "DELETE") return answerFailures(removeMember(workspaceId, userId));
    return undefined;
  }
  return undefined;
};

/**
 * Answers a request whose path {@link isWorkspacesPath} accepted. A method
 * or path these routes do not serve is a 404, like every unknown route,
 * before sign-in is checked.
 */
export const handleWorkspacesRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);

  if (pathname === workspacesPath) {
    if (request.method === "GET") {
      return yield* answerFailures(listWorkspaces);
    }
    if (request.method === "POST") {
      return yield* answerFailures(createWorkspace);
    }
  } else {
    const segments = pathname.slice(`${workspacesPath}/`.length).split("/");
    const route = routeUnderWorkspace(request.method, segments);
    if (route !== undefined) {
      return yield* route;
    }
  }

  return HttpServerResponse.text("Not found", { status: 404 });
});
