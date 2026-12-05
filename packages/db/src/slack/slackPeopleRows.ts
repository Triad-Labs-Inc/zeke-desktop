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
export const peopleWithMembers = (drizzle: ReturnType<typeof drizzleOf> | Transaction) =>
  drizzle
    .select(personColumns)
    .from(slackPeople)
    .leftJoin(workspaceMembers, matchedMemberOn)
    .leftJoin(users, matchedUserOn);

/** The columns a row of the tabs shows, for {@link toPersonRow}. */
export const personColumns = {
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
};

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
