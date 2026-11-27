import { Schema } from "effect";
import { grantableRoles } from "./workspacePermissions.ts";
import { WorkspaceRole, workspacePath } from "./Workspaces.ts";

/** The server path for a workspace's members: `GET` lists them. */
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

/**
 * A role an invite or a role change can give: `admin`, `member` or `guest`,
 * never `owner`. See `workspacePermissions.ts` for who may give which.
 */
export const GrantableRole = Schema.Literals(grantableRoles);

export type GrantableRole = typeof GrantableRole.Type;

/** A person in a workspace, as the members list shows them. */
export const Member = Schema.TaggedStruct("Member", {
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
});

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
  accessEndsAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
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
