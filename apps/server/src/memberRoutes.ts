import type { WorkspaceMember, WorkspaceMemberDetails } from "@zeke/db";
import {
  ChangeMemberRequest,
  InvalidWorkspaceRequest,
  Member,
  MemberList,
  OwnershipTransferred,
  TransferOwnershipRequest,
  WorkspaceList,
} from "@zeke/shared";
import { canManageMembers } from "@zeke/shared/workspacePermissions";
import { DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import {
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
  toWorkspace,
} from "./jsonRoutes.ts";
import { Members } from "./Members.ts";
import { Slack } from "./Slack.ts";
import {
  docIdsBeforeChange,
  tellDocRolesOfUser,
  tellDocsDeleted,
  tellSpacesSettled,
} from "./tellDocRooms.ts";
import { tellAccessEnded, tellNotesChanged } from "./tellRooms.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The member routes, under `/api/workspaces/<id>`; `workspaceRoutes.ts`
 * matches the paths. Each checks sign-in, then `Workspaces.memberOf`, then
 * the body, then the role (inside the write, in `@zeke/db`).
 *
 * - `GET members`: everyone in the workspace. Every role may
 *   (`canSeeMembers`).
 * - `PATCH members/<userId>` with `{ "role": … }` or `{ "accessEndsAt": … }`:
 *   answers the changed `Member`.
 * - `DELETE members/<userId>`: answers the `MemberList` without them.
 * - `POST leave`: answers the person's `WorkspaceList` without it.
 *
 * `DELETE` and `leave` carry no body but still need
 * `content-type: application/json` (see `jsonRoutes.ts`).
 *
 * After every write, the workspace's room hears of it (`tellRooms.ts`):
 * a removed or departed person's connections close, and everyone reloads
 * the members. A removed or departed person's Slack tokens are revoked at
 * Slack in the background (`Slack.revokeQueuedSoon`); the hourly sweep
 * tries again whatever that misses. The docs the person had are read
 * before the write, and each doc's room hears their role after it
 * (`tellDocRooms.ts`), so an open doc closes at once. A Space the
 * departure deleted or gave a new editor tells its people and its
 * documents' rooms too (`tellSpacesSettled`).
 */

const encodeMember = HttpServerResponse.schemaJson(Member);
const encodeMemberList = HttpServerResponse.schemaJson(MemberList);
const encodeOwnershipTransferred = HttpServerResponse.schemaJson(OwnershipTransferred);
const encodeWorkspaceList = HttpServerResponse.schemaJson(WorkspaceList);

const invalidTransferOwnershipRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "userId": "<member user id>" }.',
});

const invalidChangeRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON with exactly one change: { "role": "admin" | "member" | "guest" } or { "accessEndsAt": "<ISO date-time>" | null }.',
});

/**
 * The docs `targetUserId` has, read before a change `member` makes to
 * them; none when `member` may not manage people, whose write is refused
 * anyway, so their request reads nothing more.
 */
const docIdsBeforeManaging = (member: WorkspaceMember, targetUserId: string) =>
  canManageMembers(member.role)
    ? docIdsBeforeChange(member, targetUserId)
    : Effect.succeed<ReadonlyArray<string>>([]);

const toMember = (member: WorkspaceMemberDetails): Member => ({
  _tag: "Member",
  userId: member.userId,
  name: member.name,
  email: member.email,
  image: member.image,
  role: member.role,
  accessEndsAt: member.accessEndsAt === null ? null : DateTime.fromDateUnsafe(member.accessEndsAt),
  joinedAt: DateTime.fromDateUnsafe(member.joinedAt),
});

/** A workspace's members, as a response. */
const memberListResponse = (members: ReadonlyArray<WorkspaceMemberDetails>) =>
  encodeMemberList({ _tag: "MemberList", members: members.map(toMember) }, privateResponse);

/** `GET /api/workspaces/<id>/members`. */
export const listMembers = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const members = yield* (yield* Members).list(member);
    return yield* memberListResponse(members);
  });

/** `PATCH /api/workspaces/<id>/members/<userId>`. */
export const changeMember = (rawWorkspaceId: string, targetUserId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(ChangeMemberRequest, invalidChangeRequest);
    const members = yield* Members;
    const docIds = yield* docIdsBeforeManaging(member, targetUserId);
    const changed =
      body.role !== undefined
        ? yield* members.changeRole(member, targetUserId, body.role)
        : yield* members.setAccessEnd(
            member,
            targetUserId,
            body.accessEndsAt == null ? null : DateTime.toDate(body.accessEndsAt),
          );
    // A guest who became a member is now in "general" too.
    yield* tellNotesChanged(member, [targetUserId], { membersChanged: true });
    yield* tellDocRolesOfUser(member, targetUserId, docIds);
    return yield* encodeMember(toMember(changed), privateResponse);
  });

/** `DELETE /api/workspaces/<id>/members/<userId>`. */
export const removeMember = (rawWorkspaceId: string, targetUserId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const members = yield* Members;
    const docIds = yield* docIdsBeforeManaging(member, targetUserId);
    const departure = yield* members.remove(member, targetUserId);
    yield* (yield* Slack).revokeQueuedSoon(departure.slackTokens);
    yield* tellAccessEnded(member, targetUserId);
    yield* tellDocRolesOfUser(member, targetUserId, docIds);
    yield* tellSpacesSettled(member, departure.spaces, departure.spaceMemberUserIds);
    yield* tellDocsDeleted(departure.droppedPublishDocIds);
    return yield* memberListResponse(yield* members.list(member));
  });

/** `POST /api/workspaces/<id>/leave`. */
export const leave = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    yield* requireJsonContentType;
    const docIds = yield* docIdsBeforeChange(member, member.userId);
    const departure = yield* (yield* Members).leave(member);
    yield* (yield* Slack).revokeQueuedSoon(departure.slackTokens);
    yield* tellAccessEnded(member, member.userId);
    yield* tellDocRolesOfUser(member, member.userId, docIds);
    yield* tellSpacesSettled(member, departure.spaces, departure.spaceMemberUserIds);
    yield* tellDocsDeleted(departure.droppedPublishDocIds);
    const remaining = yield* workspaces.list(user);
    return yield* encodeWorkspaceList(
      { _tag: "WorkspaceList", workspaces: remaining.map(toWorkspace) },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/transfer-ownership`. */
export const transferOwnership = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const member = yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(TransferOwnershipRequest, invalidTransferOwnershipRequest);
    const transferred = yield* (yield* Members).transferOwnership(member, body.userId);
    yield* tellNotesChanged(member, [member.userId, body.userId], { membersChanged: true });
    return yield* encodeOwnershipTransferred(
      {
        _tag: "OwnershipTransferred",
        previousOwner: toMember(transferred.previousOwner),
        newOwner: toMember(transferred.newOwner),
      },
      privateResponse,
    );
  });
