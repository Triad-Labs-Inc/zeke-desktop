import type { WorkspaceInviteDetails } from "@zeke/db";
import {
  AcceptedInvite,
  acceptInvitePath,
  CreatedInvite,
  CreateInviteRequest,
  EmailInvitesSent,
  InvalidWorkspaceRequest,
  type Invite,
  InviteCodeRequest,
  InviteList,
  InvitePreview,
  InviteResent,
  invitePreviewPath,
  maxEmailInvitesPerBatch,
  SendEmailInvitesRequest,
  SendSlackInvitesRequest,
  SlackInvitesSent,
} from "@zeke/shared/Server";
import { ByteSize, DateTime, Effect } from "effect";
import { Analytics, captureMemberEvent } from "./analytics/Analytics.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Invites } from "./Invites.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
  toWorkspace,
} from "./jsonRoutes.ts";
import { Rooms } from "./Rooms.ts";
import { Slack } from "./Slack.ts";
import { tellInviteAccepted, tellSlackChanged } from "./tellRooms.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The invite routes.
 *
 * Under `/api/workspaces/<id>` (`workspaceRoutes.ts` matches the paths), for
 * the owner and admins; each checks sign-in, then `Workspaces.memberOf`,
 * then the body, then the role:
 *
 * - `GET invites`: the live links and email invites, with `emailEnabled`.
 * - `POST invites` with `{ "role": …, "guestAccessEndsAt"?: … }`: answers
 *   the `CreatedInvite` with its whole `link`, shown only this once.
 * - `POST invites/email` with `{ "emails": […], "role": …, "guestAccessEndsAt"?: … }`:
 *   sends single-use email invites and answers `EmailInvitesSent`.
 * - `POST invites/slack` with `{ "people": [{ "slackPersonId": …, "role": …, "guestAccessEndsAt"?: … }] }`:
 *   sends single-use email invites to Slack roster people and answers `SlackInvitesSent`.
 * - `POST invites/<inviteId>/resend`: revokes the old live email invite,
 *   sends a fresh single-use link, and answers `InviteResent`.
 * - `POST invites/<inviteId>/regenerate`: revokes a live copyable link and
 *   makes one like it in the same write; answers the `CreatedInvite`, as
 *   `POST invites` does.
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
const encodeEmailInvitesSent = HttpServerResponse.schemaJson(EmailInvitesSent);
const encodeSlackInvitesSent = HttpServerResponse.schemaJson(SlackInvitesSent);
const encodeInviteResent = HttpServerResponse.schemaJson(InviteResent);
const encodeInvitePreview = HttpServerResponse.schemaJson(InvitePreview);
const encodeAcceptedInvite = HttpServerResponse.schemaJson(AcceptedInvite);

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "role": "admin" | "member" | "guest" }, with "guestAccessEndsAt": "<ISO date-time>" only for a guest.',
});

const invalidSendEmailRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "emails": ["name@example.com"], "role": "admin" | "member" | "guest" } with 1 to ${maxEmailInvitesPerBatch} valid email addresses, and "guestAccessEndsAt": "<ISO date-time>" only for a guest.`,
});

const invalidSendSlackRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "people": [{ "slackPersonId": "…", "role": "admin" | "member" | "guest" }] } with 1 to ${maxEmailInvitesPerBatch} people, and "guestAccessEndsAt": "<ISO date-time>" only for a guest.`,
});

const invalidCodeRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "code": "…" } with the invite code.',
});

/** Max JSON body size for a batch of up to 50 email addresses. */
const sendEmailMaxBodySize = ByteSize.kibibytes(32);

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
  ...(invite.email === null ? {} : { email: invite.email }),
});

const toInvite = (invite: WorkspaceInviteDetails): Invite => ({
  _tag: "Invite",
  ...toInviteFields(invite),
});

const inviteListResponse = (
  invites: ReadonlyArray<WorkspaceInviteDetails>,
  emailEnabled: boolean,
) =>
  encodeInviteList(
    { _tag: "InviteList", invites: invites.map(toInvite), emailEnabled },
    privateResponse,
  );

/** `GET /api/workspaces/<id>/invites`. */
export const listInvites = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const invites = yield* Invites;
    return yield* inviteListResponse(yield* invites.list(member), invites.emailEnabled);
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
    yield* captureMemberEvent(member, "invite_created", {
      role: body.role,
      guest_access_ends: body.guestAccessEndsAt != null,
      for_slack_person: body.slackPersonId != null,
    });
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
    return yield* inviteListResponse(yield* invites.list(member), invites.emailEnabled);
  });

/** `POST /api/workspaces/<id>/invites/email`. */
export const sendEmailInvites = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(SendEmailInvitesRequest, invalidSendEmailRequest, {
      maxBodySize: sendEmailMaxBodySize,
    });
    const invites = yield* Invites;
    const rooms = yield* Rooms;
    const outcome = yield* invites.sendByEmail(
      member,
      {
        emails: body.emails,
        role: body.role,
        guestAccessEndsAt:
          body.guestAccessEndsAt == null ? null : DateTime.toDate(body.guestAccessEndsAt),
      },
      (count) => rooms.admitEmailInvites(member.workspaceId, count),
    );
    const live = yield* invites.list(member);
    return yield* encodeEmailInvitesSent(
      {
        _tag: "EmailInvitesSent",
        sent: outcome.sent.map(toInvite),
        alreadyMembers: [...outcome.alreadyMembers],
        failed: [...outcome.failed],
        invites: live.map(toInvite),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/invites/slack`. */
export const sendSlackInvites = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(SendSlackInvitesRequest, invalidSendSlackRequest, {
      maxBodySize: sendEmailMaxBodySize,
    });
    const invites = yield* Invites;
    const rooms = yield* Rooms;
    const outcome = yield* invites.sendToSlackPeople(
      member,
      {
        people: body.people.map((person) => ({
          slackPersonId: person.slackPersonId,
          role: person.role,
          guestAccessEndsAt:
            person.guestAccessEndsAt == null ? null : DateTime.toDate(person.guestAccessEndsAt),
        })),
      },
      (count) => rooms.admitEmailInvites(member.workspaceId, count),
    );
    if (outcome.sent.length > 0) {
      yield* tellSlackChanged(member.workspaceId, false);
    }
    const live = yield* invites.list(member);
    return yield* encodeSlackInvitesSent(
      {
        _tag: "SlackInvitesSent",
        sent: outcome.sent.map(toInvite),
        alreadyMembers: [...outcome.alreadyMembers],
        noEmail: [...outcome.noEmail],
        duplicateEmail: [...outcome.duplicateEmail],
        failed: [...outcome.failed],
        invites: live.map(toInvite),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/invites/<inviteId>/resend`. */
export const resendInvite = (rawWorkspaceId: string, rawInviteId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const invites = yield* Invites;
    const rooms = yield* Rooms;
    const invite = yield* invites.resend(
      member,
      rawInviteId,
      rooms.admitEmailInvites(member.workspaceId, 1),
    );
    yield* tellSlackPersonInvite(member.workspaceId, invite.slackPersonId);
    const live = yield* invites.list(member);
    return yield* encodeInviteResent(
      {
        _tag: "InviteResent",
        invite: toInvite(invite),
        invites: live.map(toInvite),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/invites/<inviteId>/regenerate`. */
export const regenerateInvite = (rawWorkspaceId: string, rawInviteId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const { invite, link } = yield* (yield* Invites).regenerate(member, rawInviteId);
    return yield* encodeCreatedInvite(
      { _tag: "CreatedInvite", ...toInviteFields(invite), link },
      privateResponse,
    );
  });

/** Matches routes under `/api/workspaces/<workspaceId>/invites`. */
export const routeWorkspaceInvites = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [first, second, ...rest] = segments;
  if (rest.length > 0) {
    return undefined;
  }
  if (first === undefined) {
    if (method === "GET") return answerFailures(listInvites(workspaceId));
    if (method === "POST") return answerFailures(createInvite(workspaceId));
    return undefined;
  }
  if (second === undefined) {
    if (first === "email" && method === "POST") {
      return answerFailures(sendEmailInvites(workspaceId));
    }
    if (first === "slack" && method === "POST") {
      return answerFailures(sendSlackInvites(workspaceId));
    }
    if (method === "DELETE") {
      return answerFailures(revokeInvite(workspaceId, decodeSegment(first)));
    }
    return undefined;
  }
  if (second === "resend" && method === "POST") {
    return answerFailures(resendInvite(workspaceId, decodeSegment(first)));
  }
  if (second === "regenerate" && method === "POST") {
    return answerFailures(regenerateInvite(workspaceId, decodeSegment(first)));
  }
  return undefined;
};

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
    yield* (yield* Slack).matchJoinedMember(accepted.workspace.id, user.id);
  }
  yield* (yield* Analytics).capture({
    distinctId: user.id,
    workspaceId: accepted.workspace.id,
    event: "invite_accepted",
    properties: { already_member: accepted.alreadyMember },
  });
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
