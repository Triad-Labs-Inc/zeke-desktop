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
  invitePageLink,
  type InvalidWorkspaceRequest,
  SlackPersonNotFound,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { deadInviteSentence } from "./inviteCodes.ts";
import { generateOneTimeValue, hashOneTimeValue } from "./oneTimeValues.ts";
import {
  databaseFailures,
  invalidGuestAccessEnd,
  runOn,
  workspaceActionNotAllowed,
  writeFailures,
} from "./Workspaces.ts";

/**
 * The one answer for a link asked for a Slack person who is not one of the
 * workspace's Members tab: unknown, another workspace's, off the roster or
 * not an id. The same as the match route's, and never told apart.
 */
const slackPersonNotFound = new SlackPersonNotFound({ message: "No such person from Slack." });

/**
 * The one answer for a code that is unknown, expired, revoked or used up,
 * and for a link to revoke that is not live. Every such answer is this
 * value, so the bodies are identical byte for byte. The invite page says the
 * same sentence.
 */
export const inviteNotFound = new InviteNotFound({
  message: deadInviteSentence,
});

/**
 * The answer of every invite call on a server without a database. Only the
 * preview, which needs no sign-in and names no workspace, shows it: the
 * other routes stop earlier, at sign-in or at `Workspaces.memberOf`.
 */
const invitesUnavailable = new WorkspacesUnavailable({
  message: "Invites are not available on this server right now.",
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
      input: {
        readonly role: GrantableRole;
        readonly guestAccessEndsAt: Date | null;
        /** The Slack person of the Members tab it is made for (`createWorkspaceInvite`). */
        readonly slackPersonId?: string | null;
      },
    ) => Effect.Effect<
      { readonly invite: WorkspaceInviteDetails; readonly link: string },
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InvalidWorkspaceRequest
      | SlackPersonNotFound
      | WorkspacesUnavailable
    >;

    /** The workspace's live links, for the owner and admins. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<WorkspaceInviteDetails>,
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Revokes one live link of the workspace; answers the Slack person it was made for, if any. */
    readonly revoke: (
      member: WorkspaceMember,
      rawInviteId: string,
    ) => Effect.Effect<
      { readonly slackPersonId: string | null },
      WorkspaceNotFound | WorkspaceActionNotAllowed | InviteNotFound | WorkspacesUnavailable
    >;

    /** What a live code is for. Needs no sign-in. */
    readonly preview: (
      code: string,
    ) => Effect.Effect<
      { readonly workspaceName: string; readonly role: GrantableRole },
      InviteNotFound | WorkspacesUnavailable
    >;

    /**
     * The signed-in person accepts a code. A member of the invite's
     * workspace gets `alreadyMember: true` even for a dead code; see
     * `acceptInvite` in `@zeke/db`.
     */
    readonly accept: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      {
        readonly workspace: WorkspaceOfMember;
        readonly alreadyMember: boolean;
        /** The Slack person a link spent now was made for, else `null`. */
        readonly slackPersonId: string | null;
      },
      InviteNotFound | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Invites") {
  /**
   * For a server without a database. Every call answers 503, saying that
   * invites are not available.
   */
  static readonly unavailable = Invites.of({
    create: () => Effect.fail(invitesUnavailable),
    list: () => Effect.fail(invitesUnavailable),
    revoke: () => Effect.fail(invitesUnavailable),
    preview: () => Effect.fail(invitesUnavailable),
    accept: () => Effect.fail(invitesUnavailable),
  });

  /**
   * For a server with a database, whose invite links start with
   * `publicOrigin` (see `publicOrigin.ts`).
   */
  static readonly fromDatabase = (database: Database["Service"], publicOrigin: string) => {
    const run = runOn(database);

    return Invites.of({
      create: (member, input) =>
        Effect.gen(function* () {
          const code = yield* generateOneTimeValue;
          const codeHash = yield* hashOneTimeValue(code);
          const invite = yield* run(createWorkspaceInvite(member, { ...input, codeHash }));
          return { invite, link: invitePageLink(publicOrigin, code) };
        }).pipe(
          Effect.catchTags({
            ...writeFailures,
            InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
            // One answer for any person not of this workspace's roster.
            SlackPersonMissing: () => Effect.fail(slackPersonNotFound),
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
        hashOneTimeValue(code).pipe(
          Effect.flatMap((codeHash) => run(findInviteByCodeHash(codeHash))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),

      accept: (user, code) =>
        hashOneTimeValue(code).pipe(
          Effect.flatMap((codeHash) => run(acceptInvite({ codeHash, userId: user.id }))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),
    });
  };
}
