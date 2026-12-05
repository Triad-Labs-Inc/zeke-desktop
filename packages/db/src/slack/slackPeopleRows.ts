import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { drizzleOf, Transaction } from "../Database.ts";
import { isLiveInvite, slackPeople, users, workspaceInvites, workspaceMembers } from "../schema.ts";
import { activeMember } from "../workspaces.ts";

/**
 * How a `slack_people` row reads as one person of Settings › Slack ›
 * Members or Apps: the statement's join to the matched member, active now,
 * and the columns a row shows. `slackPeople.ts` (an admin's choice) and
 * `slackPeopleTabs.ts` (the pages and counts) read people through it.
 */

/** One person of the Members or Apps tab. */
export interface SlackPersonRow {
  readonly id: string;
  readonly name: string;
  readonly kind: "person" | "app";
  readonly company: string | null;
  readonly external: boolean;
  readonly match: {
    readonly userId: string;
    readonly name: string;
    readonly how: "email" | "account" | "admin";
  } | null;
  /** An admin said "Not in Zeke" for them (`admin_unmatched`): nothing matches them by itself. */
  readonly pinned: boolean;
  /**
   * Matched to no active member, and an owner or admin made a Zeke invite
   * link for them from their row that is still live ("Invited").
   */
  readonly invited: boolean;
  /** Whether Slack marks them as a Slack guest (single- or multi-channel). */
  readonly isGuest: boolean;
  /** Whether Zeke has a confirmed Slack email on file for them. */
  readonly hasEmail: boolean;
  /**
   * The newest live email invite id for this Slack person while unmatched,
   * through `workspace_invites_slack_person_idx`, or `null`.
   */
  readonly emailInviteId: string | null;
}

/** The name the tabs show: the display name, else the name. */
export const shownName = (person: { readonly name: string; readonly displayName: string | null }) =>
  person.displayName ?? person.name;

/**
 * Whether the person in a row of {@link peopleWithMembers} is matched to an
 * active member now: the join found that member.
 */
export const inZekeNow = sql<boolean>`(${users.id} is not null)`;

/**
 * Whether the person in a row of {@link peopleWithMembers} is "Invited":
 * matched to no active member, with a live invite link an owner or admin
 * made for them (`workspace_invites.slack_person_id`, through
 * `workspace_invites_slack_person_idx`).
 */
export const invitedNow = sql<boolean>`(${users.id} is null and exists (select 1 from ${workspaceInvites} where ${workspaceInvites.slackPersonId} = ${slackPeople.id} and ${workspaceInvites.workspaceId} = ${slackPeople.workspaceId} and ${isLiveInvite}))`;

/**
 * The newest live email invite id for an unmatched Slack person in this
 * workspace, through `workspace_invites_slack_person_idx`, or `null`.
 */
export const emailInviteIdNow = sql<
  string | null
>`(case when ${users.id} is not null then null else (select ${workspaceInvites.id} from ${workspaceInvites} where ${workspaceInvites.slackPersonId} = ${slackPeople.id} and ${workspaceInvites.workspaceId} = ${slackPeople.workspaceId} and ${workspaceInvites.email} is not null and ${isLiveInvite} order by ${workspaceInvites.createdAt} desc, ${workspaceInvites.id} desc limit 1) end)`;

/**
 * The join of a person to their matched member while that member is
 * active now, then to that member's user (`users` is none for a person in
 * Zeke as no one: "Not in Zeke"). Every read of the tabs' people takes
 * these two joins, `.leftJoin(workspaceMembers, matchedMemberOn)` then
 * `.leftJoin(users, matchedUserOn)`, so {@link inZekeNow} and
 * {@link invitedNow} read the same everywhere.
 */
export const matchedMemberOn = and(
  eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
  eq(workspaceMembers.userId, slackPeople.matchedUserId),
  activeMember,
);

/** The second join of {@link matchedMemberOn}. */
export const matchedUserOn = eq(users.id, workspaceMembers.userId);

/** The tabs' rows ({@link personColumns}) with their matched members. */
export const peopleWithMembers = (
  drizzle: ReturnType<typeof drizzleOf> | Transaction,
  includeInviteDetails: boolean,
) =>
  drizzle
    .select(personColumns(includeInviteDetails))
    .from(slackPeople)
    .leftJoin(workspaceMembers, matchedMemberOn)
    .leftJoin(users, matchedUserOn);

const personBaseColumns = {
  id: slackPeople.id,
  name: slackPeople.name,
  displayName: slackPeople.displayName,
  sortKey: slackPeople.sortKey,
  kind: slackPeople.kind,
  companyName: slackPeople.companyName,
  isExternal: slackPeople.isExternal,
  match: slackPeople.match,
  adminUnmatched: slackPeople.adminUnmatched,
  matchedUserId: users.id,
  matchedName: users.name,
  invited: invitedNow,
  isGuest: slackPeople.isGuest,
};

/**
 * The columns a row of the tabs shows, for {@link toPersonRow}. Only includes
 * `hasEmail` and the `emailInviteId` correlated subquery when
 * `includeInviteDetails` is `true` (owners and admins), so regular members
 * never pay for the extra `workspace_invites` lookup.
 */
export const personColumns = (includeInviteDetails: boolean) => ({
  ...personBaseColumns,
  hasEmail: includeInviteDetails
    ? sql<boolean>`(${slackPeople.email} is not null)`
    : sql<boolean>`false`,
  emailInviteId: includeInviteDetails ? emailInviteIdNow : sql<string | null>`null`,
});

interface PersonColumns {
  readonly id: string;
  readonly name: string;
  readonly displayName: string | null;
  readonly kind: "person" | "app";
  readonly companyName: string | null;
  readonly isExternal: boolean;
  readonly match: "email" | "account" | "admin" | "none";
  readonly adminUnmatched: boolean;
  readonly matchedUserId: string | null;
  readonly matchedName: string | null;
  readonly invited: boolean;
  readonly isGuest: boolean | null;
  readonly hasEmail: boolean;
  readonly emailInviteId: string | null;
}

/** A row of {@link personColumns} as the tabs show it. */
export const toPersonRow = (row: PersonColumns): SlackPersonRow => ({
  id: row.id,
  name: shownName(row),
  kind: row.kind,
  company: row.isExternal ? row.companyName : null,
  external: row.isExternal,
  match:
    row.matchedUserId === null || row.matchedName === null || row.match === "none"
      ? null
      : { userId: row.matchedUserId, name: row.matchedName, how: row.match },
  pinned: row.adminUnmatched,
  invited: row.invited,
  isGuest: row.isGuest === true,
  hasEmail: row.hasEmail,
  emailInviteId: row.emailInviteId,
});

/** Every member matched to someone in the workspace, through `slack_people_matched_idx`. */
export const matchedUserIdsQuery = (
  drizzle: ReturnType<typeof drizzleOf> | Transaction,
  workspaceId: string,
) =>
  drizzle
    .select({ userId: slackPeople.matchedUserId })
    .from(slackPeople)
    .where(and(eq(slackPeople.workspaceId, workspaceId), isNotNull(slackPeople.matchedUserId)));
