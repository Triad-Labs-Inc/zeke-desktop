import { DateTime, Schema } from "effect";
import { grantableRoles } from "./workspacePermissions.ts";
import { WorkspaceRole, workspacePath } from "./Workspaces.ts";

/**
 * The server path for a workspace's members: `GET` lists them. Each value
 * is percent-encoded into its own segment, as in `workspacePath`.
 */
export const workspaceMembersPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/members`;

/**
 * The server path for one member: `PATCH` changes their role or a guest's
 * end date, `DELETE` removes them.
 */
export const workspaceMemberPath = (workspaceId: string, userId: string) =>
  `${workspaceMembersPath(workspaceId)}/${encodeURIComponent(userId)}`;

/** The server path where the signed-in person leaves a workspace: `POST`. */
export const leaveWorkspacePath = (workspaceId: string) => `${workspacePath(workspaceId)}/leave`;

/** The server path where the workspace owner transfers ownership to another member: `POST`. */
export const transferOwnershipPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/transfer-ownership`;

/**
 * A role an invite or a role change can give: `admin`, `member` or `guest`,
 * never `owner`. See `workspacePermissions.ts` for who may give which.
 */
export const GrantableRole = Schema.Literals(grantableRoles);

export type GrantableRole = typeof GrantableRole.Type;

/**
 * Whether a date-time's year is 1 through 9999: the years Postgres can
 * store, and the ones an ISO 8601 string writes with four digits.
 */
const hasStorableYear = (dateTime: DateTime.Utc) => {
  const year = DateTime.getPartUtc(dateTime, "year");
  return year >= 1 && year <= 9999;
};

/**
 * A guest's end date in a request, as an ISO 8601 string. A year Postgres
 * cannot store ({@link hasStorableYear}) is refused here, so the server
 * answers 400 for it rather than failing to write it.
 */
export const GuestAccessEndsAt = Schema.DateTimeUtcFromString.check(
  Schema.makeFilter((dateTime: DateTime.Utc) =>
    hasStorableYear(dateTime) ? undefined : "The year must be 1 through 9999.",
  ),
);

/**
 * The fields of a person in a workspace, as the members list shows them.
 * The desktop window's `MemberView` spreads them too.
 */
export const memberFields = {
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  /**
   * When a guest's access ends, or `null`: always `null` for other roles. A
   * date in the past means the guest can no longer reach the workspace; the
   * owner and admins still see them, to extend or remove them.
   */
  accessEndsAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  joinedAt: Schema.DateTimeUtcFromString,
};

/** A person in a workspace, as the members list shows them. */
export const Member = Schema.TaggedStruct("Member", memberFields);

export type Member = typeof Member.Type;

/**
 * `GET /api/workspaces/<id>/members`: everyone in the workspace, the owner
 * first, then admins, members and guests, each group by when they joined.
 */
export const MemberList = Schema.TaggedStruct("MemberList", {
  members: Schema.Array(Member),
});

export type MemberList = typeof MemberList.Type;

/**
 * The JSON body of `PATCH /api/workspaces/<id>/members/<userId>`: exactly
 * one change, either `{ "role": … }` or `{ "accessEndsAt": … }`, where
 * `null` clears a guest's end date. Changing a guest to another role clears
 * their end date. To make someone a guest with an end date, send the role
 * first, then the date.
 */
export const ChangeMemberRequest = Schema.Struct({
  role: Schema.optionalKey(GrantableRole),
  accessEndsAt: Schema.optionalKey(Schema.NullOr(GuestAccessEndsAt)),
}).check(
  Schema.makeFilter((body) =>
    "role" in body === "accessEndsAt" in body
      ? "Send exactly one change: a role or an end date."
      : undefined,
  ),
);

export type ChangeMemberRequest = typeof ChangeMemberRequest.Type;

/**
 * The person is not in this workspace (any more). The server answers 404.
 * Only the owner and admins ever get it: for anyone else the role check
 * comes first.
 */
export class MemberNotFound extends Schema.TaggedError<
  MemberNotFound,
  { readonly brand: unique symbol }
>()("MemberNotFound", { message: Schema.String }) {}

/**
 * The JSON body of `POST /api/workspaces/<id>/transfer-ownership`: the userId
 * of the active non-guest member who will become the new workspace owner.
 */
export const TransferOwnershipRequest = Schema.Struct({
  userId: Schema.String.check(
    Schema.makeFilter((value) =>
      value.trim().length > 0 ? undefined : "Send a non-empty userId.",
    ),
  ),
});

export type TransferOwnershipRequest = typeof TransferOwnershipRequest.Type;

/**
 * `POST /api/workspaces/<id>/transfer-ownership`: both updated members, with
 * the previous owner now `admin` and the target now `owner`.
 */
export const OwnershipTransferred = Schema.TaggedStruct("OwnershipTransferred", {
  previousOwner: Member,
  newOwner: Member,
});

export type OwnershipTransferred = typeof OwnershipTransferred.Type;
