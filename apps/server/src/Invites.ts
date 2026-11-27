import {
  acceptInvite,
  createWorkspaceInvite,
  type Database,
  findInviteByCodeHash,
  listLiveWorkspaceInvites,
  revokeWorkspaceInvite,
  type WorkspaceInviteDetails,
  type WorkspaceMember,
  type WorkspaceOfMember,
} from "@zeke/db";
import {
  type GrantableRole,
  InviteNotFound,
  type InvalidWorkspaceRequest,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { generateInviteCode, hashInviteCode, inviteLink } from "./inviteCodes.ts";
import { invalidGuestAccessEnd } from "./Members.ts";
import {
  databaseFailures,
  runOn,
  workspaceActionNotAllowed,
  workspaceNotFound,
  workspacesUnavailable,
} from "./Workspaces.ts";

/**
 * The one answer for a code that is unknown, expired, revoked or used up,
 * and for a link to revoke that is not live. Every such answer is this
 * value, so the bodies are identical byte for byte.
 */
export const inviteNotFound = new InviteNotFound({
  message: "This invite is not valid any more. Ask for a new one.",
});

/**
 * Invite links. The routes in `inviteRoutes.ts` use this service;
 * `Server.ts` picks the implementation, and tests provide their own.
 *
 * Creating, listing and revoking take the `WorkspaceMember` from
 * `Workspaces.memberOf`. Previewing and accepting start from the code, which
 * is the capability: see `invites.ts` in `@zeke/db`.
 */
export class Invites extends Context.Service<
  Invites,
  {
    /**
     * Creates a link that gives `role`, and returns it with the whole link
     * to share, which only this answer ever holds.
     */
    readonly create: (
      member: WorkspaceMember,
      input: { readonly role: GrantableRole; readonly guestAccessEndsAt: Date | null },
    ) => Effect.Effect<
      { readonly invite: WorkspaceInviteDetails; readonly link: string },
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InvalidWorkspaceRequest
      | WorkspacesUnavailable
    >;

    /** The workspace's live links, for the owner and admins. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<WorkspaceInviteDetails>,
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Revokes one live link of the workspace. */
    readonly revoke: (
      member: WorkspaceMember,
      rawInviteId: string,
    ) => Effect.Effect<
      void,
      WorkspaceNotFound | WorkspaceActionNotAllowed | InviteNotFound | WorkspacesUnavailable
    >;

    /** What a live code is for. Needs no sign-in. */
    readonly preview: (
      code: string,
    ) => Effect.Effect<
      { readonly workspaceName: string; readonly role: GrantableRole },
      InviteNotFound | WorkspacesUnavailable
    >;

    /** The signed-in person accepts a code. */
    readonly accept: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      { readonly workspace: WorkspaceOfMember; readonly alreadyMember: boolean },
      InviteNotFound | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Invites") {
  /** For a server without a database. Every call answers 503. */
  static readonly unavailable = Invites.of({
    create: () => Effect.fail(workspacesUnavailable),
    list: () => Effect.fail(workspacesUnavailable),
    revoke: () => Effect.fail(workspacesUnavailable),
    preview: () => Effect.fail(workspacesUnavailable),
    accept: () => Effect.fail(workspacesUnavailable),
  });

  /**
   * For a server with a database, whose invite links start with
   * `publicOrigin` (see `publicOrigin.ts`).
   */
  static readonly fromDatabase = (database: Database["Service"], publicOrigin: string) => {
    const run = runOn(database);
    const writeFailures = {
      ...databaseFailures,
      NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
      WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
    };

    return Invites.of({
      create: (member, input) =>
        Effect.gen(function* () {
          const code = yield* generateInviteCode;
          const codeHash = yield* hashInviteCode(code);
          const invite = yield* run(createWorkspaceInvite(member, { ...input, codeHash }));
          return { invite, link: inviteLink(publicOrigin, code) };
        }).pipe(
          Effect.catchTags({
            ...writeFailures,
            InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
          }),
        ),

      list: (member) =>
        run(listLiveWorkspaceInvites(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      revoke: (member, rawInviteId) =>
        run(revokeWorkspaceInvite(member, rawInviteId)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceInviteNotFound: () => Effect.fail(inviteNotFound),
          }),
        ),

      preview: (code) =>
        hashInviteCode(code).pipe(
          Effect.flatMap((codeHash) => run(findInviteByCodeHash(codeHash))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),

      accept: (user, code) =>
        hashInviteCode(code).pipe(
          Effect.flatMap((codeHash) => run(acceptInvite({ codeHash, userId: user.id }))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),
    });
  };
}
