import {
  changeMemberRole,
  type Database,
  leaveWorkspace,
  listWorkspaceMembers,
  type RemovedSlackToken,
  removeWorkspaceMember,
  setGuestAccessEnd,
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
     * Removes another person from the workspace. Answers their Slack
     * tokens that left with them, encrypted, for `Slack.revokeRemovedTokens`.
     */
    readonly remove: (
      member: WorkspaceMember,
      targetUserId: string,
    ) => Effect.Effect<ReadonlyArray<RemovedSlackToken>, ChangeFailure>;

    /** The member leaves the workspace. The owner cannot. Answers as {@link remove} does. */
    readonly leave: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<RemovedSlackToken>,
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

      changeRole: (member, targetUserId, role) =>
        run(changeMemberRole(member, targetUserId, role)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
          }),
        ),

      setAccessEnd: (member, targetUserId, endsAt) =>
        run(setGuestAccessEnd(member, targetUserId, endsAt)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
            InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
          }),
        ),

      remove: (member, targetUserId) =>
        run(removeWorkspaceMember(member, targetUserId)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
          }),
        ),

      leave: (member) => run(leaveWorkspace(member)).pipe(Effect.catchTags(writeFailures)),
    });
  };
}
