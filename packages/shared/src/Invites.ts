import { Schema } from "effect";
import { inviteCodeMaxLength } from "./desktopInvites.ts";
import { GrantableRole, GuestAccessEndsAt } from "./WorkspaceMembers.ts";
import { Workspace, workspacePath } from "./Workspaces.ts";

/**
 * The server path for a workspace's invite links: `GET` lists the live
 * ones, `POST` creates one. Each value is percent-encoded into its own
 * segment, as in `workspacePath`.
 */
export const workspaceInvitesPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/invites`;

/** The server path for one invite link: `DELETE` revokes it. */
export const workspaceInvitePath = (workspaceId: string, inviteId: string) =>
  `${workspaceInvitesPath(workspaceId)}/${encodeURIComponent(inviteId)}`;

/**
 * The server path that says what an invite code is for, without signing in:
 * `POST` with `{ "code": … }`. The invite page and the desktop app call it.
 */
export const invitePreviewPath = "/api/invites/preview";

/** The server path where the signed-in person accepts an invite: `POST`. */
export const acceptInvitePath = "/api/invites/accept";

/**
 * An invite code as people paste it. Decoding trims the spaces around it.
 * Its shape is not checked further: a code the server does not know gets the
 * same answer whatever it looks like.
 */
export const InviteCode = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(inviteCodeMaxLength),
);

/**
 * The fields of an invite link, without its code. The desktop window's
 * `InviteView` is made of them too.
 */
export const inviteFields = {
  id: Schema.String.check(Schema.isUUID()),
  /** The role the link gives. */
  role: GrantableRole,
  createdAt: Schema.DateTimeUtcFromString,
  /** `inviteLifetimeDays` after `createdAt`. */
  expiresAt: Schema.DateTimeUtcFromString,
  /** For a guest link, when the guest's access will end, or `null`. */
  guestAccessEndsAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** The name of who created it, or `null` once that user is deleted. */
  createdByName: Schema.NullOr(Schema.String),
  /**
   * Made for one person of Settings › Slack › Members, so it works once
   * (`isSingleUseInvite`). Left out otherwise, and by a server before it.
   */
  forSlackPerson: Schema.optionalKey(Schema.Literal(true)),
};

/**
 * A live invite link: not revoked, not expired, not used up. The server
 * keeps only a hash of its code, so the link itself is never shown again.
 */
export const Invite = Schema.TaggedStruct("Invite", inviteFields);

export type Invite = typeof Invite.Type;

/** The fields of an invite link just created: with the whole `link` to share. */
export const createdInviteFields = {
  ...inviteFields,
  link: Schema.String,
};

/**
 * `POST /api/workspaces/<id>/invites`: the new link, with the whole `link`
 * to share. This is the only time the server can show it.
 */
export const CreatedInvite = Schema.TaggedStruct("CreatedInvite", createdInviteFields);

export type CreatedInvite = typeof CreatedInvite.Type;

/** `GET /api/workspaces/<id>/invites`: the live links, newest first. */
export const InviteList = Schema.TaggedStruct("InviteList", {
  invites: Schema.Array(Invite),
});

export type InviteList = typeof InviteList.Type;

/**
 * The JSON body of `POST /api/workspaces/<id>/invites`. `guestAccessEndsAt`
 * is for guest links only, and must be in the future (the server checks
 * that with its own clock).
 */
export const CreateInviteRequest = Schema.Struct({
  role: GrantableRole,
  guestAccessEndsAt: Schema.optionalKey(Schema.NullOr(GuestAccessEndsAt)),
  /**
   * The Slack person (Settings › Slack › Members, their row's `id`) the
   * link is made for, so their row says "Invited" while it is live. Kept
   * only for one of the workspace's roster; a server before it ignores it.
   */
  slackPersonId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
}).check(
  Schema.makeFilter((body) =>
    body.role !== "guest" && body.guestAccessEndsAt != null
      ? "Only a guest invite can have an end date."
      : undefined,
  ),
);

export type CreateInviteRequest = typeof CreateInviteRequest.Type;

/** The JSON body of `POST /api/invites/preview` and `POST /api/invites/accept`. */
export const InviteCodeRequest = Schema.Struct({ code: InviteCode });

export type InviteCodeRequest = typeof InviteCodeRequest.Type;

/** `POST /api/invites/preview`: what the invite is for. */
export const InvitePreview = Schema.TaggedStruct("InvitePreview", {
  workspaceName: Schema.String,
  role: GrantableRole,
});

export type InvitePreview = typeof InvitePreview.Type;

/**
 * `POST /api/invites/accept`: the workspace as the person now sees it, with
 * their role. `alreadyMember` is `true` when they were in it already: their
 * role did not change and the link was not spent. A member of the invite's
 * workspace gets this answer even when the link is no longer valid, so
 * accepting again after a lost answer is harmless.
 */
export const AcceptedInvite = Schema.TaggedStruct("AcceptedInvite", {
  workspace: Workspace,
  alreadyMember: Schema.Boolean,
});

export type AcceptedInvite = typeof AcceptedInvite.Type;

/**
 * The invite code is unknown, expired, revoked or used up, or the link to
 * revoke is not a live link of this workspace. The server answers 404 with
 * one body in every case, so nobody learns which, or anything about a
 * workspace. (A member of the invite's workspace who accepts gets
 * `AcceptedInvite` instead; see there.)
 */
export class InviteNotFound extends Schema.TaggedError<
  InviteNotFound,
  { readonly brand: unique symbol }
>()("InviteNotFound", { message: Schema.String }) {}
