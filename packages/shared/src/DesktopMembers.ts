import { Schema } from "effect";
import {
  createdInviteFields,
  EmailInviteFailure,
  inviteFields,
  SlackInviteFailure,
} from "./Invites.ts";
import { memberFields } from "./WorkspaceMembers.ts";

/**
 * What the desktop window may know about the people and the invite links of
 * the selected workspace. The main process sends it over IPC; like
 * `WorkspacesView`, it never carries a session token, and it never carries
 * an invite code except inside the one link just created.
 *
 * Dates cross IPC as ISO 8601 strings, the encoded form of
 * `DateTimeUtcFromString`.
 */

/**
 * A day the window picks for a guest's access to end, as `YYYY-MM-DD`: a
 * calendar day, not an instant, because that is what a date picker gives.
 * The main process turns it into the end of that day (23:59:59.999) in the
 * computer's local time zone before it sends it to the server, so the
 * guest keeps access for the whole day the person picked, and the date the
 * window shows back is that same day.
 */
export const CalendarDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((value: string) => {
    const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    // `Date` rolls 2026-02-30 over to March; a real day reads back the same.
    return date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
      ? undefined
      : "Not a day of the calendar.";
  }),
);

export type CalendarDate = typeof CalendarDate.Type;

/**
 * One person in the workspace, as the window shows them: the server's
 * `Member` fields, and two the main process works out.
 */
export const MemberView = Schema.Struct({
  ...memberFields,
  /**
   * Whether `accessEndsAt` had passed when the main process made this view.
   * Such a guest can no longer reach the workspace; the owner and admins
   * still see them, to extend or remove them.
   */
  accessEnded: Schema.Boolean,
  /** Whether this is the person looking at the window, through this account. */
  isYou: Schema.Boolean,
});

export type MemberView = typeof MemberView.Type;

/**
 * A live invite link, with the server's `Invite` fields. It has no code:
 * the link itself is never shown again.
 */
export const InviteView = Schema.Struct(inviteFields);

export type InviteView = typeof InviteView.Type;

/**
 * The link just created, to show once with "Copy link": the server's
 * `CreatedInvite` fields. The server shows a link only in its answer to the
 * create, so the main process keeps it in memory until the person dismisses
 * it or selects another workspace. In a development build its address
 * carries `?desktop_build=development`, so the invite page opens the
 * development app.
 */
export const CreatedInviteView = Schema.Struct(createdInviteFields);

export type CreatedInviteView = typeof CreatedInviteView.Type;

/**
 * The summary of the last batch email invite send in this workspace, kept in
 * memory until the next send or switching workspace.
 */
export const EmailInvitesOutcomeView = Schema.Struct({
  sentEmails: Schema.Array(Schema.String),
  alreadyMembers: Schema.Array(Schema.String),
  failed: Schema.Array(EmailInviteFailure),
});

export type EmailInvitesOutcomeView = typeof EmailInvitesOutcomeView.Type;

/**
 * The summary of the last batch Slack invite send in this workspace, kept in
 * memory until the next send or switching workspace.
 */
export const SlackInvitesOutcomeView = Schema.Struct({
  sentCount: Schema.Int,
  alreadyMembers: Schema.Array(Schema.String),
  noEmail: Schema.Array(Schema.String),
  duplicateEmail: Schema.Array(Schema.String),
  failed: Schema.Array(SlackInviteFailure),
});

export type SlackInvitesOutcomeView = typeof SlackInvitesOutcomeView.Type;

/**
 * Where the members list of the selected workspace stands.
 *
 * - `loading`: it has not loaded yet for this workspace.
 * - `loaded`: the lists are what the server last answered.
 * - `unreachable`: the last load failed, or the account is not confirmed
 *   with the server right now. The lists are the ones loaded before, if
 *   any.
 */
export const MembersStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type MembersStatus = typeof MembersStatus.Type;

/** The people and invite links of the selected workspace. */
export const WorkspaceMembersView = Schema.Struct({
  /** The selected workspace, reached through this account. */
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: MembersStatus,
  /** The owner first, then admins, members and guests. */
  members: Schema.Array(MemberView),
  /**
   * The live invite links, newest first, or `null` when the person's role
   * may not see them (see `canManageInvites`) or they have not loaded.
   */
  invites: Schema.NullOr(Schema.Array(InviteView)),
  /** The link just created, or `null`. */
  createdInvite: Schema.NullOr(CreatedInviteView),
  /**
   * Whether this server is configured to send email invites. Omitted or
   * `false` when email invites are disabled or the server predates them.
   */
  emailEnabled: Schema.optionalKey(Schema.Boolean),
  /** The outcome of the last batch email invite send in this workspace, when present. */
  emailInviteOutcome: Schema.optionalKey(EmailInvitesOutcomeView),
  /** The outcome of the last batch Slack invite send in this workspace, when present. */
  slackInviteOutcome: Schema.optionalKey(SlackInvitesOutcomeView),
});

export type WorkspaceMembersView = typeof WorkspaceMembersView.Type;

/**
 * Everything the window needs to draw the members of the selected
 * workspace. The main process sends a fresh one after every change.
 */
export const MembersView = Schema.TaggedStruct("MembersView", {
  /** `null` when no workspace is selected. */
  workspace: Schema.NullOr(WorkspaceMembersView),
  /**
   * The last problem, as a plain sentence for people, or `null`. It
   * outlives the workspace it is about: "You are no longer in …" stays
   * after that workspace leaves the rail.
   */
  notice: Schema.NullOr(Schema.String),
});

export type MembersView = typeof MembersView.Type;
export type MembersViewEncoded = typeof MembersView.Encoded;
