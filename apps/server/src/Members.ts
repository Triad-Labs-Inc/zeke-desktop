import {
  type AuditContext,
  changeMemberRole,
  type Database,
  leaveWorkspace,
  listWorkspaceMembers,
  removeWorkspaceMember,
  setGuestAccessEnd,
  type WorkspaceDeparture,
  type WorkspaceMember,
  type WorkspaceMemberDetails,
} from "@zeke/db";
import {
  type GrantableRole,
  type InvalidWorkspaceRequest,
  MemberNotFound,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import { emitSecurityLog } from "./securityLog.ts";
import {
  databaseFailures,
  invalidGuestAccessEnd,
  runOn,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "./Workspaces.ts";

/** The person is not in this workspace. `Channels.ts` answers it too. */
export const memberNotFound = new MemberNotFound({
  message: "This person is not a member of this workspace.",
});

/** The ways a change to another member can fail. */
type ChangeFailure =
  WorkspaceNotFound | WorkspaceActionNotAllowed | MemberNotFound | WorkspacesUnavailable;

/**
 * The people in a workspace. The routes in `memberRoutes.ts` use this
 * service after `Workspaces.memberOf`; `Server.ts` picks the implementation,
 * and tests provide their own.
 *
 * The rules are in `@zeke/shared/workspacePermissions`, and `@zeke/db` asks
 * them inside each write, so a role checked here is the role the person has
 * at that moment.
 */
export class Members extends Context.Service<
  Members,
  {
    /** Everyone in the member's workspace, for the roles `canSeeMembers` allows. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<WorkspaceMemberDetails>,
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Changes another person's role. */
    readonly changeRole: (
      member: WorkspaceMember,
      targetUserId: string,
      role: GrantableRole,
      audit?: AuditContext,
    ) => Effect.Effect<WorkspaceMemberDetails, ChangeFailure>;

    /**
     * Sets or clears a guest's end date. Fails with
     * `InvalidWorkspaceRequest` when the person is not a guest or the date
     * is not in the future.
     */
    readonly setAccessEnd: (
      member: WorkspaceMember,
      targetUserId: string,
      endsAt: Date | null,
    ) => Effect.Effect<WorkspaceMemberDetails, ChangeFailure | InvalidWorkspaceRequest>;

    /**
     * Removes another person from the workspace. Answers the revocation
     * queue's rows of the Slack tokens that left with them, for
     * `Slack.revokeQueuedSoon`, and the Spaces the departure deleted or gave
     * a new editor, for `tellSpacesAfterDeparture`.
     */
    readonly remove: (
      member: WorkspaceMember,
      targetUserId: string,
      audit?: AuditContext,
    ) => Effect.Effect<WorkspaceDeparture, ChangeFailure>;

    /** The member leaves the workspace. The owner cannot. Answers as {@link remove} does. */
    readonly leave: (
      member: WorkspaceMember,
      audit?: AuditContext,
    ) => Effect.Effect<
      WorkspaceDeparture,
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Members") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer: every member route asks `Workspaces.memberOf` first,
   * which already answers that on such a server.
   */
  static readonly unavailable = Members.of({
    list: () => Effect.fail(workspacesUnavailable),
    changeRole: () => Effect.fail(workspacesUnavailable),
    setAccessEnd: () => Effect.fail(workspacesUnavailable),
    remove: () => Effect.fail(workspacesUnavailable),
    leave: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);

    return Members.of({
      list: (member) =>
        run(listWorkspaceMembers(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      changeRole: (member, targetUserId, role, audit) =>
        run(changeMemberRole(member, targetUserId, role, audit)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
          }),
          Effect.tap(() =>
            emitSecurityLog({
              actorId: member.userId,
              workspaceId: member.workspaceId,
              targetResourceId: targetUserId,
              action: "member.role_changed",
              outcome: "success",
              correlationId: audit?.correlationId,
              metadata: {
                newRole: role,
                privilegeEscalation: role === "admin",
              },
            }),
          ),
        ),

      setAccessEnd: (member, targetUserId, endsAt) =>
        run(setGuestAccessEnd(member, targetUserId, endsAt)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
            InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
          }),
        ),

      remove: (member, targetUserId, audit) =>
        run(removeWorkspaceMember(member, targetUserId, audit)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
          }),
          Effect.tap(() =>
            emitSecurityLog({
              actorId: member.userId,
              workspaceId: member.workspaceId,
              targetResourceId: targetUserId,
              action: "member.removed",
              outcome: "success",
              correlationId: audit?.correlationId,
            }),
          ),
        ),

      leave: (member, audit) =>
        run(leaveWorkspace(member, audit)).pipe(
          Effect.catchTags(writeFailures),
          Effect.tap(() =>
            emitSecurityLog({
              actorId: member.userId,
              workspaceId: member.workspaceId,
              targetResourceId: member.userId,
              action: "member.left",
              outcome: "success",
              correlationId: audit?.correlationId,
            }),
          ),
        ),
    });
  };
}
