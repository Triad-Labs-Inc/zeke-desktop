import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch, parseInviteEmailInput } from "@zeke/shared/inviteEmails";
import {
  canCreateInvite,
  canManageInvites,
  isSingleUseInvite,
} from "@zeke/shared/workspacePermissions";
import { formatDay } from "./channelManagementModel.ts";
import type { InviteChoice } from "./apiClient.ts";
import type { EmailInvitesSent, GrantableRole, Invite, WorkspaceRole } from "./wire.ts";

/**
 * The Invite people screen as pure functions, in the desktop Invite page's
 * words (`invite-links.tsx`, `email-invites.tsx`, `inviteSummary.ts`).
 * Who may give which role is `@zeke/shared/workspacePermissions`; the
 * server checks it again.
 */

/** Whether `role` may open Invite people at all: the owner and admins. */
export const canOpenInvites = (role: WorkspaceRole | null) =>
  role !== null && canManageInvites(role);

/** The roles a link can give, in the order the choice lists them. */
const inviteRoleOrder: ReadonlyArray<GrantableRole> = ["member", "guest", "admin"];

/** The roles `role` may give: admin links are the owner's alone. */
export const inviteRoleChoices = (role: WorkspaceRole): Array<GrantableRole> =>
  inviteRoleOrder.filter((choice) => canCreateInvite(role, choice));

/** What each kind of link gives, in one line under its choice. */
export const inviteRoleLines: Readonly<Record<GrantableRole, string>> = {
  member: "Joins as a full member. The link works many times, for anyone who has it.",
  guest: "Sees only the channels they are invited to. The link works once.",
  admin: "Can invite, remove and manage people. The link works once.",
};

/** The line under the role choice of email invites, where every invite works once. */
export const emailRoleLines: Readonly<Record<GrantableRole, string>> = {
  member: "Joins #general automatically and can browse public channels.",
  guest: "Guests join no channels by default — add them from a channel's details.",
  admin: "Can invite, remove and manage people.",
};

export const inviteLinksLine = `Anyone with a link can join. Every link stops working ${inviteLifetimeDays} days after it is made.`;

// ---------------------------------------------------------------------------
// A guest's last day.

/** The end dates a guest invite offers, beside none. */
export const guestEndChoices = ["none", "7", "30", "90"] as const;

export type GuestEndChoice = (typeof guestEndChoices)[number];

export const guestEndLabels: Readonly<Record<GuestEndChoice, string>> = {
  none: "No end",
  "7": "1 week",
  "30": "30 days",
  "90": "90 days",
};

/**
 * The end of the day `days` from `now` on the phone's calendar:
 * 23:59:59.999 local time, as the desktop app sends a picked day.
 */
export const endOfDayIn = (days: number, now: number): string => {
  const today = new Date(now);
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() + days,
    23,
    59,
    59,
    999,
  ).toISOString();
};

/** The end of the guest's last day for `choice` (`endOfDayIn`); `undefined` for no end date. */
export const guestAccessEndsAtFor = (choice: GuestEndChoice, now: number): string | undefined =>
  choice === "none" ? undefined : endOfDayIn(Number(choice), now);

/** The role and end date an invite is made with: an end date only for a guest. */
export const inviteChoiceOf = (
  role: GrantableRole,
  guestEnd: GuestEndChoice,
  now: number,
): InviteChoice => {
  const guestAccessEndsAt = role === "guest" ? guestAccessEndsAtFor(guestEnd, now) : undefined;
  return guestAccessEndsAt === undefined ? { role } : { role, guestAccessEndsAt };
};

// ---------------------------------------------------------------------------
// How an invite reads.

export const roleName: Readonly<Record<GrantableRole, string>> = {
  admin: "Admin",
  member: "Member",
  guest: "Guest",
};

/** Whether an invite was sent by email; a copyable link has no address. */
export const isEmailInvite = (invite: Pick<Invite, "email">): boolean =>
  invite.email !== undefined && invite.email !== null;

/** "Single-use" or "Multi-use" (`isSingleUseInvite`). */
export const inviteUsageWord = (invite: Pick<Invite, "role" | "forSlackPerson" | "email">) =>
  isSingleUseInvite(invite.role, invite.forSlackPerson === true, isEmailInvite(invite))
    ? "Single-use"
    : "Multi-use";

const dayMs = 24 * 60 * 60 * 1000;

/** "Expires in 7 days", "Expires in 1 day" or "Expired", in whole days rounded up from `now`. */
export const expiresInWords = (expiresAt: string, now: number): string => {
  const left = Date.parse(expiresAt) - now;
  if (Number.isNaN(left) || left <= 0) {
    return "Expired";
  }
  const days = Math.ceil(left / dayMs);
  return days === 1 ? "Expires in 1 day" : `Expires in ${days} days`;
};

/** A live invite in one line: "Multi-use · Expires 4 Dec 2026 · Guest access ends …". */
export const inviteSummaryLine = (
  invite: Pick<Invite, "role" | "forSlackPerson" | "email" | "expiresAt" | "guestAccessEndsAt">,
): string => {
  const parts = [inviteUsageWord(invite), `Expires ${formatDay(invite.expiresAt)}`];
  if (invite.guestAccessEndsAt !== null) {
    parts.push(`Guest access ends ${formatDay(invite.guestAccessEndsAt)}`);
  }
  return parts.join(" · ");
};

/** "Made by Grace", or who it was when their account is gone. */
export const madeByLine = (invite: Pick<Invite, "createdByName">) =>
  invite.createdByName === null
    ? "Made by someone no longer here"
    : `Made by ${invite.createdByName}`;

/** Whether a guest link's end date has passed: it can no longer be used. */
export const hasGuestAccessEnded = (invite: Pick<Invite, "guestAccessEndsAt">, now: number) =>
  invite.guestAccessEndsAt !== null && Date.parse(invite.guestAccessEndsAt) <= now;

/**
 * Whether `role` may swap this live link for a fresh one: a copyable link
 * (never an email invite, which is resent, nor one made for a Slack
 * person) of a role they may give, whose guest access has not ended.
 */
export const canRegenerateInvite = (invite: Invite, role: WorkspaceRole, now: number) =>
  !isEmailInvite(invite) &&
  invite.forSlackPerson !== true &&
  canCreateInvite(role, invite.role) &&
  !hasGuestAccessEnded(invite, now);

/** Whether `role` may send this email invite again, on a server that sends email. */
export const canResendInvite = (invite: Invite, role: WorkspaceRole, emailEnabled: boolean) =>
  emailEnabled && isEmailInvite(invite) && canCreateInvite(role, invite.role);

/** Whether `role` may revoke this invite: whoever may give its role. */
export const canRevokeInvite = (invite: Pick<Invite, "role">, role: WorkspaceRole) =>
  canCreateInvite(role, invite.role);

/** The live copyable links and the pending email invites, apart, each newest first. */
export const splitInvites = (invites: ReadonlyArray<Invite>) => ({
  links: invites.filter((invite) => !isEmailInvite(invite)),
  emails: invites.filter(isEmailInvite),
});

// ---------------------------------------------------------------------------
// Email invites.

export type EmailBatchCheck =
  | { readonly ok: true; readonly emails: ReadonlyArray<string> }
  | { readonly ok: false; readonly problem: string };

/**
 * The addresses typed (split at commas, semicolons, spaces and new lines),
 * each once and normalized, or why they cannot be sent: none, one that is
 * not an address, or more than one batch holds.
 */
export const emailBatchOf = (text: string): EmailBatchCheck => {
  const { emails, invalid } = parseInviteEmailInput(text);
  if (invalid.length > 0) {
    return {
      ok: false,
      problem:
        invalid.length === 1
          ? `"${invalid[0] ?? ""}" isn't an email address.`
          : `These aren't email addresses: ${invalid.join(", ")}.`,
    };
  }
  if (emails.length === 0) {
    return { ok: false, problem: "Enter at least one email address." };
  }
  if (emails.length > maxEmailInvitesPerBatch) {
    return {
      ok: false,
      problem: `Send at most ${maxEmailInvitesPerBatch} invites at a time.`,
    };
  }
  return { ok: true, emails };
};

/** "3 addresses ready", while typing, or nothing for an empty box. */
export const emailCountLine = (text: string): string | null => {
  const { emails } = parseInviteEmailInput(text);
  if (emails.length === 0) {
    return null;
  }
  return emails.length === 1 ? "1 address" : `${emails.length} addresses`;
};

/** One line of a batch's outcome, with its tone. */
export interface EmailOutcomeLine {
  readonly tone: "success" | "info" | "problem";
  readonly text: string;
}

/** What a batch did, line by line: sent, already members, and each address that failed. */
export const emailOutcomeLines = (outcome: EmailInvitesSent): Array<EmailOutcomeLine> => {
  const lines: Array<EmailOutcomeLine> = [];
  const sent = outcome.sent.length;
  if (sent > 0) {
    lines.push({
      tone: "success",
      text: sent === 1 ? "Sent 1 invite." : `Sent ${sent} invites.`,
    });
  }
  if (outcome.alreadyMembers.length > 0) {
    lines.push({
      tone: "info",
      text: `Already in the workspace: ${outcome.alreadyMembers.join(", ")}.`,
    });
  }
  for (const failure of outcome.failed) {
    lines.push({ tone: "problem", text: `${failure.email}: ${failure.message}` });
  }
  if (lines.length === 0) {
    lines.push({ tone: "info", text: "Nobody new to invite." });
  }
  return lines;
};
