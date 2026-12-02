import type { WorkspaceInviteDetails } from "@zeke/db";
import {
  AcceptedInvite,
  acceptInvitePath,
  CreatedInvite,
  CreateInviteRequest,
  InvalidWorkspaceRequest,
  type Invite,
  InviteCodeRequest,
  InviteList,
  InvitePreview,
  invitePreviewPath,
} from "@zeke/shared";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Invites } from "./Invites.ts";
import {
  answerFailures,
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
  toWorkspace,
} from "./jsonRoutes.ts";
import { tellInviteAccepted, tellSlackChanged } from "./tellRooms.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The invite routes.
 *
 * Under `/api/workspaces/<id>` (`workspaceRoutes.ts` matches the paths), for
 * the owner and admins; each checks sign-in, then `Workspaces.memberOf`,
 * then the body, then the role:
 *
 * - `GET invites`: the live links.
 * - `POST invites` with `{ "role": …, "guestAccessEndsAt"?: … }`: answers
 *   the `CreatedInvite` with its whole `link`, shown only this once.
 * - `DELETE invites/<inviteId>`: answers the `InviteList` without it. No
 *   body, but `content-type: application/json` (see `jsonRoutes.ts`).
 *
 * Under `/api/invites`, starting from a code:
 *
 * - `POST preview` with `{ "code": … }`: what the invite is for. No sign-in:
 *   the invite page calls it before anyone signs in.
 * - `POST accept` with `{ "code": … }`: the signed-in person joins.
 *
 * A code that is unknown, expired, revoked or used up gets one answer from
 * both: 404 with the body of `inviteNotFound` in `Invites.ts`. Only an
 * active member of the invite's workspace who accepts its code gets 200
 * `alreadyMember: true` instead, whatever state the link is in.
 */

const encodeInviteList = HttpServerResponse.schemaJson(InviteList);
const encodeCreatedInvite = HttpServerResponse.schemaJson(CreatedInvite);
const encodeInvitePreview = HttpServerResponse.schemaJson(InvitePreview);
const encodeAcceptedInvite = HttpServerResponse.schemaJson(AcceptedInvite);

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "role": "admin" | "member" | "guest" }, with "guestAccessEndsAt": "<ISO date-time>" only for a guest.',
});

const invalidCodeRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "code": "…" } with the invite code.',
});

/** The fields of an invite, as the `Invite` Schema's values. */
const toInviteFields = (invite: WorkspaceInviteDetails) => ({
  id: invite.id,
  role: invite.role,
  createdAt: DateTime.fromDateUnsafe(invite.createdAt),
  expiresAt: DateTime.fromDateUnsafe(invite.expiresAt),
  guestAccessEndsAt:
    invite.guestAccessEndsAt === null ? null : DateTime.fromDateUnsafe(invite.guestAccessEndsAt),
  createdByName: invite.createdByName,
  ...(invite.slackPersonId === null ? {} : { forSlackPerson: true as const }),
});

const toInvite = (invite: WorkspaceInviteDetails): Invite => ({
  _tag: "Invite",
  ...toInviteFields(invite),
});

const inviteListResponse = (invites: ReadonlyArray<WorkspaceInviteDetails>) =>
  encodeInviteList({ _tag: "InviteList", invites: invites.map(toInvite) }, privateResponse);

/** `GET /api/workspaces/<id>/invites`. */
export const listInvites = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    return yield* inviteListResponse(yield* (yield* Invites).list(member));
  });

/**
 * A link made for a Slack person (Settings › Slack › Members) was made,
 * revoked or spent: that person's row says Invited, or no longer does, so
 * the apps showing the tab load it again. No link of a channel changed.
 * Every change to such a link tells it here, from the row the write read.
 */
const tellSlackPersonInvite = (workspaceId: string, slackPersonId: string | null) =>
  slackPersonId === null ? Effect.void : tellSlackChanged(workspaceId, false);

/** `POST /api/workspaces/<id>/invites`. */
export const createInvite = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(CreateInviteRequest, invalidCreateRequest);
    const { invite, link } = yield* (yield* Invites).create(member, {
      role: body.role,
      guestAccessEndsAt:
        body.guestAccessEndsAt == null ? null : DateTime.toDate(body.guestAccessEndsAt),
      slackPersonId: body.slackPersonId ?? null,
    });
    yield* tellSlackPersonInvite(member.workspaceId, invite.slackPersonId);
    return yield* encodeCreatedInvite(
      { _tag: "CreatedInvite", ...toInviteFields(invite), link },
      privateResponse,
    );
  });

/** `DELETE /api/workspaces/<id>/invites/<inviteId>`. */
export const revokeInvite = (rawWorkspaceId: string, rawInviteId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const invites = yield* Invites;
    const { slackPersonId } = yield* invites.revoke(member, rawInviteId);
    yield* tellSlackPersonInvite(member.workspaceId, slackPersonId);
    return yield* inviteListResponse(yield* invites.list(member));
  });

/** `POST /api/invites/preview`. */
const previewInvite = Effect.gen(function* () {
  const body = yield* decodeJsonBody(InviteCodeRequest, invalidCodeRequest);
  const preview = yield* (yield* Invites).preview(body.code);
  return yield* encodeInvitePreview({ _tag: "InvitePreview", ...preview }, privateResponse);
});

/** `POST /api/invites/accept`. */
const acceptInvite = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(InviteCodeRequest, invalidCodeRequest);
  const accepted = yield* (yield* Invites).accept(user, body.code);
  if (!accepted.alreadyMember) {
    yield* tellInviteAccepted(user, accepted.workspace.id);
    yield* tellSlackPersonInvite(accepted.workspace.id, accepted.slackPersonId);
  }
  return yield* encodeAcceptedInvite(
    {
      _tag: "AcceptedInvite",
      workspace: toWorkspace(accepted.workspace),
      alreadyMember: accepted.alreadyMember,
    },
    privateResponse,
  );
});

/** Whether a request path is one of the two `/api/invites` routes. */
export const isInvitesPath = (pathname: string) =>
  pathname === invitePreviewPath || pathname === acceptInvitePath;

/**
 * Answers a request whose path {@link isInvitesPath} accepted. Both routes
 * are `POST`; any other method is a 404 before sign-in is checked.
 */
export const handleInvitesRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);
  if (request.method === "POST") {
    if (pathname === invitePreviewPath) {
      return yield* answerFailures(previewInvite);
    }
    if (pathname === acceptInvitePath) {
      return yield* answerFailures(acceptInvite);
    }
  }
  return HttpServerResponse.text("Not found", { status: 404 });
});
