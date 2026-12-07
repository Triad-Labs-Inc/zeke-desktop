import { Schema } from "effect";
import { inviteCodeMaxLength } from "./desktopInvites.ts";
import { isInviteEmail, maxEmailInvitesPerBatch, maxInviteEmailLength } from "./inviteEmails.ts";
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

/** The server path for sending email invites in a workspace: `POST`. */
export const workspaceEmailInvitesPath = (workspaceId: string) =>
  `${workspaceInvitesPath(workspaceId)}/email`;

/** The server path for sending email invites to Slack roster people in a workspace: `POST`. */
export const workspaceSlackInvitesPath = (workspaceId: string) =>
  `${workspaceInvitesPath(workspaceId)}/slack`;

/** The server path for manually resending a live email invite: `POST`. */
export const workspaceInviteResendPath = (workspaceId: string, inviteId: string) =>
  `${workspaceInvitePath(workspaceId, inviteId)}/resend`;

/**
 * The server path for swapping a live copyable link for a fresh one with
 * the same role and guest end date, in one write: `POST`.
 */
export const workspaceInviteRegeneratePath = (workspaceId: string, inviteId: string) =>
  `${workspaceInvitePath(workspaceId, inviteId)}/regenerate`;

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
  /**
   * The recipient email address when this invite was sent by email (always
   * single-use: `isSingleUseInvite`). Omitted or `null` for copyable links,
   * and omitted by a server before email invites.
   */
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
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

/** `GET /api/workspaces/<id>/invites`: the live links and email invites, newest first. */
export const InviteList = Schema.TaggedStruct("InviteList", {
  invites: Schema.Array(Invite),
  /**
   * Whether the server is configured to send email invites. Left out by a
   * server from before email invites.
   */
  emailEnabled: Schema.optionalKey(Schema.Boolean),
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

/**
 * One recipient email address in a batch email invite request. Decoding trims
 * surrounding whitespace and validates the email shape.
 */
export const InviteEmail = Schema.Trim.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(maxInviteEmailLength),
  Schema.makeFilter((value: string) =>
    isInviteEmail(value) ? undefined : "Not a valid email address.",
  ),
);

/**
 * The JSON body of `POST /api/workspaces/<id>/invites/email`: 1 to
 * {@link maxEmailInvitesPerBatch} email addresses, a grantable role, and an
 * optional future `guestAccessEndsAt` for guest invites only.
 */
export const SendEmailInvitesRequest = Schema.Struct({
  emails: Schema.Array(InviteEmail).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxEmailInvitesPerBatch),
  ),
  role: GrantableRole,
  guestAccessEndsAt: Schema.optionalKey(Schema.NullOr(GuestAccessEndsAt)),
}).check(
  Schema.makeFilter((body) =>
    body.role !== "guest" && body.guestAccessEndsAt != null
      ? "Only a guest invite can have an end date."
      : undefined,
  ),
);

export type SendEmailInvitesRequest = typeof SendEmailInvitesRequest.Type;

/** One recipient address whose invite email could not be sent. */
export const EmailInviteFailure = Schema.Struct({
  email: Schema.String,
  message: Schema.String,
});

export type EmailInviteFailure = typeof EmailInviteFailure.Type;

/**
 * `POST /api/workspaces/<id>/invites/email`: the outcome for every unique
 * address in the batch, plus the workspace's live invites after the call.
 */
export const EmailInvitesSent = Schema.TaggedStruct("EmailInvitesSent", {
  /** Invites created and emailed. */
  sent: Schema.Array(Invite),
  /** Addresses skipped because they already belong to an active member. */
  alreadyMembers: Schema.Array(Schema.String),
  /** Addresses whose email failed to send (their invite rows were cleaned up). */
  failed: Schema.Array(EmailInviteFailure),
  /** The workspace's live invites after this call, newest first. */
  invites: Schema.Array(Invite),
});

export type EmailInvitesSent = typeof EmailInvitesSent.Type;

/** One Slack person to invite by email, with the Zeke role they will receive. */
export const SlackInviteChoice = Schema.Struct({
  slackPersonId: Schema.String.check(Schema.isUUID()),
  role: GrantableRole,
  guestAccessEndsAt: Schema.optionalKey(Schema.NullOr(GuestAccessEndsAt)),
}).check(
  Schema.makeFilter((body) =>
    body.role !== "guest" && body.guestAccessEndsAt != null
      ? "Only a guest invite can have an end date."
      : undefined,
  ),
);

export type SlackInviteChoice = typeof SlackInviteChoice.Type;

/**
 * The JSON body of `POST /api/workspaces/<id>/invites/slack`: 1 to
 * {@link maxEmailInvitesPerBatch} Slack roster people with per-person roles
 * and optional future `guestAccessEndsAt` for guest invites only.
 */
export const SendSlackInvitesRequest = Schema.Struct({
  people: Schema.Array(SlackInviteChoice).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxEmailInvitesPerBatch),
  ),
});

export type SendSlackInvitesRequest = typeof SendSlackInvitesRequest.Type;

/** One Slack person whose invite email could not be sent. */
export const SlackInviteFailure = Schema.Struct({
  slackPersonId: Schema.String,
  name: Schema.String,
  message: Schema.String,
});

export type SlackInviteFailure = typeof SlackInviteFailure.Type;

/**
 * `POST /api/workspaces/<id>/invites/slack`: the outcome for every unique
 * Slack person in the batch, plus the workspace's live invites after the call.
 */
export const SlackInvitesSent = Schema.TaggedStruct("SlackInvitesSent", {
  /** Invites created and emailed. */
  sent: Schema.Array(Invite),
  /** Names skipped because they are already active Zeke members. */
  alreadyMembers: Schema.Array(Schema.String),
  /** Names skipped because Slack has no confirmed email on file for them. */
  noEmail: Schema.Array(Schema.String),
  /** Names skipped because another selected person in this batch shares their email. */
  duplicateEmail: Schema.Array(Schema.String),
  /** People whose email failed to send (their invite rows were cleaned up). */
  failed: Schema.Array(SlackInviteFailure),
  /** The workspace's live invites after this call, newest first. */
  invites: Schema.Array(Invite),
});

export type SlackInvitesSent = typeof SlackInvitesSent.Type;

/**
 * `POST /api/workspaces/<id>/invites/<inviteId>/resend`: the fresh email
 * invite (the old one is now revoked) and the workspace's live invites.
 */
export const InviteResent = Schema.TaggedStruct("InviteResent", {
  invite: Invite,
  invites: Schema.Array(Invite),
});

export type InviteResent = typeof InviteResent.Type;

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

/** Email invites are not configured on this server (409). */
export class EmailInvitesDisabled extends Schema.TaggedError<
  EmailInvitesDisabled,
  { readonly brand: unique symbol }
>()("EmailInvitesDisabled", { message: Schema.String }) {}

/** The workspace reached its email invite rate limit (429). */
export class TooManyEmailInvites extends Schema.TaggedError<
  TooManyEmailInvites,
  { readonly brand: unique symbol }
>()("TooManyEmailInvites", { message: Schema.String }) {}

/** Sending a resent invite email failed at the mail provider (409). */
export class EmailInviteSendFailed extends Schema.TaggedError<
  EmailInviteSendFailed,
  { readonly brand: unique symbol }
>()("EmailInviteSendFailed", { message: Schema.String }) {}
