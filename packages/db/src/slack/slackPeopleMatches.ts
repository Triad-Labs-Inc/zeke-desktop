import { and, eq, ne, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { slackAccounts, slackPeople, slackWorkspaces, users, workspaceMembers } from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { activeMember, lockMemberRows, uuidShape } from "../workspaces.ts";

/**
 * Matching Slack people to members, by their own connected Slack account
 * (`account`) or their verified email (`email`). The rules, an admin's
 * hand among them, are in the header of `slackPeople.ts`.
 */

/**
 * The value of `authors_due` for an update that gives `matched_user_id`
 * the value `newMatch`: set when that changes it, kept otherwise, so the
 * person's messages from Slack take the new match (`slackAuthors.ts`).
 * Every write of `matched_user_id` sets it this way (an update of an
 * aliased row writes the same in plain SQL).
 */
export const authorsDueIf = (newMatch: SQL) =>
  sql`${slackPeople.authorsDue} or ${slackPeople.matchedUserId} is distinct from ${newMatch}`;

/**
 * Matches each active member's connected Slack account to the person
 * with its Slack id (`account`), for one member (`userId`), one person
 * (`slackUserId`) or the whole workspace, under the workspace's Slack
 * lock, unless an admin's hand says otherwise (the header of `slackPeople.ts`). A person
 * matched to someone else by email or by an older account moves; a
 * member matched to someone else by email or by an older account moves
 * too. One select through the accounts' primary key and the people's
 * Slack id index, and two updates per match it changes (none in the
 * usual case). Answers whether it changed anything.
 */
const matchAccounts = (
  tx: Transaction,
  workspaceId: string,
  scope: { readonly userId?: string; readonly slackUserId?: string },
) =>
  Effect.gen(function* () {
    const oneMember =
      scope.userId === undefined ? sql`` : sql`and ${slackAccounts.userId} = ${scope.userId}`;
    const onePerson =
      scope.slackUserId === undefined
        ? sql``
        : sql`and person.slack_user_id = ${scope.slackUserId}`;
    const wanted = yield* tx
      .execute<{ readonly person_id: string; readonly user_id: string }>(
        sql`select person.id as person_id, ${slackAccounts.userId} as user_id
          from ${slackAccounts}
          join ${slackWorkspaces}
            on ${slackWorkspaces.workspaceId} = ${slackAccounts.workspaceId}
            and ${slackWorkspaces.status} = 'connected'
            and ${slackWorkspaces.slackTeamId} = ${slackAccounts.slackTeamId}
          join ${workspaceMembers}
            on ${workspaceMembers.workspaceId} = ${slackAccounts.workspaceId}
            and ${workspaceMembers.userId} = ${slackAccounts.userId}
          join ${slackPeople} as person
            on person.workspace_id = ${slackAccounts.workspaceId}
            and person.slack_user_id = ${slackAccounts.slackUserId}
          where ${slackAccounts.workspaceId} = ${workspaceId}::uuid
            and ${slackAccounts.status} = 'connected'
            ${oneMember}
            ${onePerson}
            and ${activeMember}
            and person.kind = 'person'
            and not person.is_external
            and not person.deleted
            and not person.admin_unmatched
            and not (person.match = 'admin' and person.matched_user_id is not null)
            and not (person.match = 'account' and person.matched_user_id = ${slackAccounts.userId})
            and not exists (
              select 1 from ${slackPeople} as other
              where other.workspace_id = ${slackAccounts.workspaceId}
                and other.matched_user_id = ${slackAccounts.userId}
                and other.match = 'admin'
            )`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    for (const { person_id: personId, user_id: userId } of wanted) {
      // The member's match elsewhere first: a member has one person at most.
      yield* tx
        .update(slackPeople)
        .set({ matchedUserId: null, match: "none", authorsDue: true, updatedAt: sql`now()` })
        .where(
          and(
            eq(slackPeople.matchedUserId, userId),
            eq(slackPeople.workspaceId, workspaceId),
            ne(slackPeople.id, personId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      yield* tx
        .update(slackPeople)
        .set({
          matchedUserId: userId,
          match: "account",
          authorsDue: authorsDueIf(sql`${userId}`),
          updatedAt: sql`now()`,
        })
        .where(eq(slackPeople.id, personId))
        .pipe(Effect.mapError(toDatabaseError));
    }
    return wanted.length > 0;
  });

/**
 * Ends `userId`'s `account` match to a Slack person other than the one
 * their Slack account row names now: they connected another Slack user
 * (the header of `slackPeople.ts`). A member with no account row (disconnected) keeps it.
 * One update through the people's matched-member index.
 */
const endAccountMatchElsewhere = (tx: Transaction, workspaceId: string, userId: string) =>
  tx
    .execute(
      sql`update ${slackPeople} as person
        set matched_user_id = null, match = 'none', updated_at = now(), authors_due = true
        where person.matched_user_id = ${userId}
          and person.workspace_id = ${workspaceId}::uuid
          and person.match = 'account'
          and exists (
            select 1 from ${slackAccounts}
            where ${slackAccounts.workspaceId} = person.workspace_id
              and ${slackAccounts.userId} = person.matched_user_id
              and ${slackAccounts.slackUserId} is distinct from person.slack_user_id
          )`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * For a write that connects `userId`'s own Slack account (the finish of a
 * connection, `finishSlackConnect`), inside its transaction, after it
 * wrote the account row and under the workspace's Slack lock: ends the
 * member's account match to a previous Slack person, and matches the
 * member to the person of that account, if Zeke read them already (see
 * the header).
 */
export const matchSlackAccountOf = (tx: Transaction, workspaceId: string, userId: string) =>
  endAccountMatchElsewhere(tx, workspaceId, userId).pipe(
    Effect.andThen(matchAccounts(tx, workspaceId, { userId })),
  );

/**
 * Ends every match of `userId`'s, an admin's included, inside a write that
 * holds their member row: one that deletes it (leaving, being removed,
 * after `takeSlackTokensOf`), and one that makes someone with no active row
 * active (`setGuestAccessEnd` and `changeMemberRole` for a lapsed guest,
 * `acceptInvite`), so a match that ended with their access never comes
 * back with it (the header of `slackPeople.ts`). One update through the people's
 * matched-member index; it skips the Slack lock, as those writes do, and
 * locks at most that one person's row, after the member and account rows,
 * as the writes' last step. A rematch running beside a delete (which read
 * the member before it committed) can still leave an account or email
 * match to the departed member, until the next rematch ends it or an
 * invite accepted later ends it here: harmless meanwhile, since every
 * reader asks for an active member. An admin's choice cannot: it locks
 * the member's row ({@link matchSlackPerson}).
 */
export const endSlackMatchesOf = (tx: Transaction, workspaceId: string, userId: string) =>
  tx
    .update(slackPeople)
    .set({ matchedUserId: null, match: "none", authorsDue: true, updatedAt: sql`now()` })
    .where(and(eq(slackPeople.matchedUserId, userId), eq(slackPeople.workspaceId, workspaceId)))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * A member whose sign-in email is verified and, in lower case, `email`.
 *
 * `users.email` is unique as written, not in lower case, so two users whose
 * emails differ only in case could both match one Slack person. They cannot
 * exist: Better Auth writes every email in lower case (its internal
 * adapter's `createUser`, `createOAuthUser` and `updateUser`, in
 * `better-auth/dist/db/internal-adapter.mjs`, pinned), and
 * `apps/server/test/signIn.test.ts` fails if it stops. The other way round,
 * one member whose email several Slack people hold, {@link matchEmails}
 * matches to one of them only (`distinct on` the member).
 */
const verifiedEmailIs = (userId: SQL, email: SQL) =>
  sql`exists (
    select 1 from ${users}
    where ${users.id} = ${userId}
      and ${users.emailVerified}
      and lower(${users.email}) = ${email}
  )`;

/**
 * Works the matches of the workspace out again, for one person
 * (`slackUserId`) or all of them, under the workspace's Slack lock: ends
 * every match of a deleted person and of a member no longer active (an
 * admin's too), email matches that no longer hold (the emails differ, or
 * the member's sign-in email is not verified), and account matches of a
 * member whose account now names another Slack user; makes the account
 * matches ({@link matchAccounts}); then matches each active member not
 * matched yet, whose sign-in email is verified, to the person of the
 * connected Slack workspace with that email, unless an admin said "Not in
 * Zeke" for that person. Each statement walks the workspace's members and
 * its people's email index. Answers whether it changed anything.
 */
export const rematch = (tx: Transaction, workspaceId: string, slackUserId?: string) =>
  Effect.gen(function* () {
    const onePerson =
      slackUserId === undefined ? sql`` : sql`and person.slack_user_id = ${slackUserId}`;
    const ended = yield* tx
      .execute<{ readonly id: string }>(
        sql`update ${slackPeople} as person
          set matched_user_id = null, match = 'none', updated_at = now(),
            authors_due = person.authors_due or person.matched_user_id is not null
          where person.workspace_id = ${workspaceId}::uuid ${onePerson}
            and person.match <> 'none'
            and (
              person.matched_user_id is null
              or person.deleted
              or not exists (
                select 1 from ${workspaceMembers}
                where ${workspaceMembers.workspaceId} = person.workspace_id
                  and ${workspaceMembers.userId} = person.matched_user_id
                  and ${activeMember}
              )
              or (person.match = 'email' and (
                person.email is null
                or not ${verifiedEmailIs(sql`person.matched_user_id`, sql`person.email`)}
              ))
              or (person.match = 'account' and exists (
                select 1 from ${slackAccounts}
                where ${slackAccounts.workspaceId} = person.workspace_id
                  and ${slackAccounts.userId} = person.matched_user_id
                  and ${slackAccounts.slackUserId} is distinct from person.slack_user_id
              ))
            )
          returning person.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byAccount = yield* matchAccounts(
      tx,
      workspaceId,
      slackUserId === undefined ? {} : { slackUserId },
    );
    const byEmail = yield* matchEmails(
      tx,
      workspaceId,
      slackUserId === undefined ? {} : { slackUserId },
    );
    return ended.length > 0 || byAccount || byEmail;
  });

/**
 * Matches each active member not matched yet, whose sign-in email is
 * verified, to the person of the connected Slack workspace with that
 * email, unless an admin said "Not in Zeke" for that person: for one
 * person (`slackUserId`), one member (`userId`) or the whole workspace,
 * under the workspace's Slack lock. One statement that walks the
 * workspace's members and its people's email index. Answers whether it
 * matched anyone.
 */
const matchEmails = (
  tx: Transaction,
  workspaceId: string,
  scope: { readonly userId?: string; readonly slackUserId?: string },
) =>
  Effect.gen(function* () {
    const onePerson =
      scope.slackUserId === undefined
        ? sql``
        : sql`and person.slack_user_id = ${scope.slackUserId}`;
    const oneMember =
      scope.userId === undefined ? sql`` : sql`and ${workspaceMembers.userId} = ${scope.userId}`;
    const matched = yield* tx
      .execute<{ readonly id: string }>(
        sql`with candidates as (
            select distinct on (${workspaceMembers.userId}) person.id, ${workspaceMembers.userId} as user_id
            from ${workspaceMembers}
            join ${users} on ${users.id} = ${workspaceMembers.userId}
            join ${slackPeople} as person
              on person.workspace_id = ${workspaceMembers.workspaceId}
              and person.email = lower(${users.email})
            where ${workspaceMembers.workspaceId} = ${workspaceId}::uuid
              and ${activeMember}
              and ${users.emailVerified}
              and person.matched_user_id is null
              and not person.admin_unmatched
              and person.kind = 'person'
              and not person.is_external
              and not person.deleted
              ${onePerson}
              ${oneMember}
              and not exists (
                select 1 from ${slackPeople} as taken
                where taken.matched_user_id = ${workspaceMembers.userId}
                  and taken.workspace_id = ${workspaceId}::uuid
              )
            order by ${workspaceMembers.userId}, person.slack_user_id
          )
          update ${slackPeople} as person
          set matched_user_id = candidates.user_id, match = 'email', updated_at = now(),
            authors_due = true
          from candidates
          where person.id = candidates.id
          returning person.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return matched.length > 0;
  });

/**
 * For a member who just lost a match (an admin's choice moved or ended
 * it), under the workspace's Slack lock: matches them again by their own
 * Slack account or their email, as {@link rematch} would. Answers whether
 * it matched them.
 */
export const rematchMember = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const byAccount = yield* matchAccounts(tx, workspaceId, { userId });
    const byEmail = yield* matchEmails(tx, workspaceId, { userId });
    return byAccount || byEmail;
  });

/**
 * For someone who just became an active member (an accepted invite), after
 * that write committed: matches them to their Slack person now, by their
 * own connected Slack account or their verified email, as the next read of
 * Slack's people would (an admin's "Not in Zeke" and an admin's match
 * elsewhere still win), so the Slack DMs teammates already sync with that
 * person can move to them before anyone starts a new DM in Zeke. Takes
 * their member row, then the workspace's Slack lock (the lock order).
 * Answers whether it matched them; `false` with no connected Slack.
 */
export const matchJoinedSlackMember = (input: {
  readonly workspaceId: string;
  readonly userId: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [member] = yield* lockMemberRows(tx, input.workspaceId, [input.userId]);
        if (member?.isActive !== true) {
          return false;
        }
        yield* lockSlackOf(tx, input.workspaceId);
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, input.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return false;
        }
        return yield* rematchMember(tx, input.workspaceId, input.userId);
      }),
    );
  }).pipe(Effect.withSpan("matchJoinedSlackMember"));
