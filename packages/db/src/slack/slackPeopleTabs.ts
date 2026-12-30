import type { SlackMembersCounts, SlackMembersFilter } from "@zeke/shared/Server";
import { canManageInvites, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  isSlackListedApp,
  isSlackRosterMember,
  slackPeople,
  slackPeopleReads,
  users,
  workspaceMembers,
} from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { rematchGapSeconds } from "./slackPeople.ts";
import { rematch } from "./slackPeopleMatches.ts";
import {
  inZekeNow,
  invitedNow,
  matchedMemberOn,
  matchedUserIdsQuery,
  matchedUserOn,
  peopleWithMembers,
  type SlackPersonRow,
  toPersonRow,
} from "./slackPeopleRows.ts";
import { uuidShape, type WorkspaceMember, WorkspaceRoleNotAllowed } from "../workspaces.ts";

/**
 * Settings › Slack's people tabs, as the server pages and counts them:
 * which people each lists (`SlackPeopleListing`), the Members tab's filter
 * (`SlackMembersFilter`), the pages, the filter's counts and the
 * connection's summary. Each listing walks its own partial index, whose
 * condition its queries repeat (`isSlackRosterMember`, `isSlackListedApp`
 * in `schema.ts`).
 */

/**
 * Which people a page lists: `everyone` not deleted (the People tab of an
 * app before 0.1.11, which sends no `tab`), the Members tab's roster
 * narrowed by its filter (`members`, {@link isSlackRosterMember}), or the
 * Apps tab's (`apps`). Only Members has a filter.
 */
export type SlackPeopleListing =
  | { readonly kind: "everyone" }
  | { readonly kind: "members"; readonly filter: SlackMembersFilter }
  | { readonly kind: "apps" };

/** Where a tab's next page starts: after this person in its order. */
export interface SlackPeopleCursor {
  readonly sortKey: string;
  readonly id: string;
}

/** `%text%` for `ilike`, with the pattern's own characters escaped. */
export const containsPattern = (text: string) =>
  `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** The Members tab's filter, as a condition on `peopleWithMembers`: the one definition of each. */
const filterConditions: Record<SlackMembersFilter, SQL> = {
  all: sql`true`,
  inZeke: inZekeNow,
  invited: invitedNow,
  notInZeke: sql`(not ${inZekeNow} and not ${invitedNow})`,
};

/** Which rows a listing of each kind holds, each condition that of its own partial index. */
const listingConditions: Record<SlackPeopleListing["kind"], SQL> = {
  everyone: sql`not ${slackPeople.deleted}`,
  members: isSlackRosterMember,
  apps: isSlackListedApp,
};

/**
 * One page of a listing, one more row than `limit` (which says a next page
 * follows): see {@link listSlackPeople}. `query` is already trimmed.
 */
export const peoplePageQuery = (
  drizzle: ReturnType<typeof drizzleOf> | Transaction,
  workspaceId: string,
  input: {
    readonly listing: SlackPeopleListing;
    readonly query: string;
    readonly after: SlackPeopleCursor | null;
    readonly limit: number;
    readonly includeInviteDetails: boolean;
  },
) => {
  const { after, query } = input;
  return peopleWithMembers(drizzle, input.includeInviteDetails)
    .where(
      and(
        eq(slackPeople.workspaceId, workspaceId),
        listingConditions[input.listing.kind],
        input.listing.kind === "members" ? filterConditions[input.listing.filter] : undefined,
        query === ""
          ? undefined
          : or(
              sql`${slackPeople.name} ilike ${containsPattern(query)}`,
              sql`${slackPeople.displayName} ilike ${containsPattern(query)}`,
            ),
        after === null || !uuidShape.test(after.id)
          ? undefined
          : sql`(${slackPeople.sortKey}, ${slackPeople.id}) > (${after.sortKey}, ${after.id}::uuid)`,
      ),
    )
    .orderBy(asc(slackPeople.sortKey), asc(slackPeople.id))
    .limit(input.limit + 1);
};

/** `count(*)` of the rows that meet `condition`, as a number. */
const countWhere = (condition: SQL) => sql<number>`(count(*) filter (where ${condition}))::int`;

/**
 * How many the Members tab's filter holds for each choice, in one
 * statement over the roster (`slack_people_roster_idx`), through the same
 * conditions as the pages ({@link filterConditions}).
 */
export const membersCountsQuery = (
  drizzle: ReturnType<typeof drizzleOf> | Transaction,
  workspaceId: string,
) =>
  drizzle
    .select({
      all: countWhere(filterConditions.all),
      inZeke: countWhere(filterConditions.inZeke),
      invited: countWhere(filterConditions.invited),
      notInZeke: countWhere(filterConditions.notInZeke),
    })
    .from(slackPeople)
    .leftJoin(workspaceMembers, matchedMemberOn)
    .leftJoin(users, matchedUserOn)
    .where(and(eq(slackPeople.workspaceId, workspaceId), isSlackRosterMember));

/** How many each listing holds, in one statement over the people not deleted (`slack_people_listed_idx`). */
export const listingCountsQuery = (
  drizzle: ReturnType<typeof drizzleOf> | Transaction,
  workspaceId: string,
) =>
  drizzle
    .select({
      everyone: sql<number>`count(*)::int`,
      members: countWhere(isSlackRosterMember),
      apps: countWhere(isSlackListedApp),
    })
    .from(slackPeople)
    .where(and(eq(slackPeople.workspaceId, workspaceId), listingConditions.everyone));

/** What the people tabs' summary says, for one member. */
export interface SlackPeopleSummary {
  /** When the last read went through every page, or `null` before. */
  readonly readAt: Date | null;
  /** How many people an app before 0.1.11 lists; `null` for a guest, who does not see them. */
  readonly count: number | null;
  /** How many the Members tab lists (its roster); `null` for a guest. */
  readonly members: number | null;
  /** How many the Apps tab lists; `null` for a guest. */
  readonly apps: number | null;
  /** Whether a person is matched to this member and they are active. */
  readonly ownPersonFound: boolean;
}

/**
 * The tabs' summary as the member sees it: the read's row, the member's own
 * person, and every listing's count in one statement
 * ({@link listingCountsQuery}), each by an index.
 */
export const findSlackPeopleSummary = (
  member: WorkspaceMember,
): Effect.Effect<SlackPeopleSummary, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [read] = yield* drizzle
      .select({ completedAt: slackPeopleReads.completedAt })
      .from(slackPeopleReads)
      .where(eq(slackPeopleReads.workspaceId, member.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const [own] = yield* drizzle
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.matchedUserId, member.userId),
          eq(slackPeople.workspaceId, member.workspaceId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const counts = canSeeSlackPeople(member.role)
      ? ((yield* listingCountsQuery(drizzle, member.workspaceId).pipe(
          Effect.mapError(toDatabaseError),
        ))[0] ?? { everyone: 0, members: 0, apps: 0 })
      : null;
    return {
      readAt: read?.completedAt ?? null,
      count: counts?.everyone ?? null,
      members: counts?.members ?? null,
      apps: counts?.apps ?? null,
      ownPersonFound: own !== undefined,
    };
  }).pipe(Effect.withSpan("findSlackPeopleSummary"));

/**
 * One page of a listing, for everyone but guests (`canSeeSlackPeople`):
 * the people `listing` holds (narrowed by its filter on Members), by
 * shown name, after `after`, at most `limit`, those whose name or display
 * name holds `query` when it is not empty. The page walks the listing's
 * own partial index in order and filters there, so a search reads at most
 * the listing's own people. The first page without a search works the
 * matches out again first (at most once a minute,
 * {@link rematchGapSeconds}), so members who joined or left since show as
 * they are; a search or a next page never writes. Also answers every
 * member matched to someone, the next page's cursor, and for the Members
 * tab's first page how many its filter holds for each choice (the whole
 * roster, whatever the search).
 */
export const listSlackPeople = (
  member: WorkspaceMember,
  input: {
    readonly listing: SlackPeopleListing;
    readonly query: string;
    readonly after: SlackPeopleCursor | null;
    readonly limit: number;
  },
): Effect.Effect<
  {
    readonly people: ReadonlyArray<SlackPersonRow>;
    readonly next: SlackPeopleCursor | null;
    readonly matchedUserIds: ReadonlyArray<string>;
    /** Whether the matches were worked out again and something changed. */
    readonly rematched: boolean;
    /** The Members tab's counts, on its first page only. */
    readonly counts: SlackMembersCounts | null;
  },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const query = input.query.replaceAll("\u0000", "").trim();
    let rematched = false;
    if (input.after === null && query === "") {
      // One statement on the read's row alone claims the minute, so a burst
      // of loads (every app of the workspace after one SlackChanged) writes
      // once and never queues on the Slack lock.
      const claimed = yield* drizzle
        .update(slackPeopleReads)
        .set({ rematchedAt: sql`now()` })
        .where(
          and(
            eq(slackPeopleReads.workspaceId, member.workspaceId),
            or(
              isNull(slackPeopleReads.rematchedAt),
              lt(
                slackPeopleReads.rematchedAt,
                sql`now() - make_interval(secs => ${rematchGapSeconds})`,
              ),
            ),
          ),
        )
        .returning({ workspaceId: slackPeopleReads.workspaceId })
        .pipe(Effect.mapError(toDatabaseError));
      if (claimed.length > 0) {
        rematched = yield* inTransaction(drizzle, (tx) =>
          lockSlackOf(tx, member.workspaceId).pipe(Effect.andThen(rematch(tx, member.workspaceId))),
        );
      }
    }
    const rows = yield* peoplePageQuery(drizzle, member.workspaceId, {
      listing: input.listing,
      query,
      after: input.after,
      limit: input.limit,
      includeInviteDetails: canManageInvites(member.role),
    }).pipe(Effect.mapError(toDatabaseError));
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const matched = yield* matchedUserIdsQuery(drizzle, member.workspaceId).pipe(
      Effect.mapError(toDatabaseError),
    );
    const counts =
      input.listing.kind === "members" && input.after === null
        ? ((yield* membersCountsQuery(drizzle, member.workspaceId).pipe(
            Effect.mapError(toDatabaseError),
          ))[0] ?? { all: 0, inZeke: 0, invited: 0, notInZeke: 0 })
        : null;
    return {
      counts,
      people: page.map(toPersonRow),
      next:
        rows.length > input.limit && last !== undefined
          ? { sortKey: last.sortKey, id: last.id }
          : null,
      matchedUserIds: matched.flatMap((row) => (row.userId === null ? [] : [row.userId])),
      rematched,
    };
  }).pipe(Effect.withSpan("listSlackPeople"));
