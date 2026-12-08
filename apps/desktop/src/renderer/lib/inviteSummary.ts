import type { GrantableRole } from "@zeke/shared";
import { isSingleUseInvite } from "@zeke/shared/workspacePermissions";
import { formatDay } from "./days.ts";

/**
 * How an invite reads on the Invite page (`invite-links.tsx`,
 * `email-invites.tsx`): how many times it works and when it stops. No
 * React here, so tests call them directly.
 */

/** What the Invite page needs of an invite. */
export interface InviteForSummary {
  readonly role: GrantableRole;
  readonly expiresAt: string;
  readonly guestAccessEndsAt: string | null;
  readonly email?: string | null | undefined;
  readonly forSlackPerson?: boolean | undefined;
}

/** An invite sent by email, whose recipient's address is known. */
export type EmailInvite<I extends InviteForSummary> = I & { readonly email: string };

/** Whether an invite was sent by email; a copyable link has no address. */
export const isEmailInvite = <I extends InviteForSummary>(invite: I): invite is EmailInvite<I> =>
  invite.email !== null && invite.email !== undefined;

/** Whether a guest link's end date has passed by `now` (milliseconds): it can no longer be used. */
export const hasGuestAccessEnded = (invite: InviteForSummary, now: number) =>
  invite.guestAccessEndsAt !== null && new Date(invite.guestAccessEndsAt).getTime() <= now;

/** "Single-use" or "Multi-use" (`isSingleUseInvite`). */
export const inviteUsageWord = (invite: InviteForSummary) =>
  isSingleUseInvite(invite.role, invite.forSlackPerson === true, isEmailInvite(invite))
    ? "Single-use"
    : "Multi-use";

const dayMs = 24 * 60 * 60 * 1000;

/**
 * "Expires in 7 days", "Expires in 1 day" or "Expired", counted from `now`
 * (milliseconds) in whole days, rounded up: a link made a moment ago has 7.
 */
export function expiresInWords(expiresAt: string, now: number): string {
  const left = new Date(expiresAt).getTime() - now;
  if (Number.isNaN(left) || left <= 0) {
    return "Expired";
  }
  const days = Math.ceil(left / dayMs);
  return days === 1 ? "Expires in 1 day" : `Expires in ${days} days`;
}

/**
 * A live invite in one line: "Multi-use · Expires 4 Dec 2026", then the
 * guest's end date when it has one.
 */
export function inviteSummaryLine(invite: InviteForSummary): string {
  const parts = [inviteUsageWord(invite), `Expires ${formatDay(invite.expiresAt)}`];
  if (invite.guestAccessEndsAt !== null) {
    parts.push(`Guest access ends ${formatDay(invite.guestAccessEndsAt)}`);
  }
  return parts.join(" · ");
}
