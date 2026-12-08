import { canManageInvites, canMatchSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, eq, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  isSlackListedApp,
  isSlackRosterMember,
  slackPeople,
  slackPersonNameMaxLength,
  slackWorkspaces,
} from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { authorsDueIf, rematch, rematchMember } from "./slackPeopleMatches.ts";
import {
  matchedUserIdsQuery,
  peopleWithMembers,
  shownName,
  type SlackPersonRow,
  toPersonRow,
} from "./slackPeopleRows.ts";
import {
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";
import { cleanSlackText } from "./slackNames.ts";

/**
 * The people of a connected Slack workspace (`slack_people`) and which
 * member each one is in Zeke. Reading them from Slack is
 * `slackPeopleReads.ts`.
 *
 * Matching, in this order:
 *
 * - An admin's hand wins: `match` `admin` (an owner or admin matched them
 *   with {@link matchSlackPerson}), or `admin_unmatched` (they said "Not
 *   in Zeke"), which no other match ever overrides.
 * - Then a member's own connected Slack account (`account`): the person
 *   whose Slack id the member's connected `slack_accounts` row holds is
 *   that member, even when another member's email matched them, and a
 *   member matched by email to someone else moves to that person
 *   ({@link matchSlackAccountOf}). Disconnecting the account keeps the
 *   match; connecting another Slack user's account ends it (the account
 *   row then names someone else), whether or not the new person can be
 *   matched. It comes back from the account row if the member, no longer
 *   active for a while (a guest's end date), is active again.
 * - Otherwise a person of the connected Slack workspace whose email (lower
 *   case) Slack says is confirmed and is an active member's verified
 *   sign-in email (`users.email_verified`) is matched to that member
 *   (`email`), and an email match ends once the emails differ or the
 *   sign-in email is not verified. A read that does not say the email
 *   (`emailTold`: a token without `users:read.email`, a field left out)
 *   changes neither the stored email nor its match. Apps and people of
 *   another company are never matched.
 * - Every match, an admin's too, ends once its member is no longer active,
 *   and when they leave or are removed ({@link endSlackMatchesOf}): at
 *   once, or at the next rematch for a race with one.
 *   A later reader must still ask for an active member, never take
 *   `matched_user_id` alone: a guest's end date passes with no write.
 *   So a match that ended that way never comes back by itself: every
 *   write that makes someone with no active row active (an end date
 *   extended or cleared, a lapsed guest's new role, accepting an invite)
 *   ends their matches in the same write, and the next rematch makes
 *   their account and email matches again from what is true then.
 * - A person Slack says is deleted (deactivated) is matched to nobody:
 *   every match of theirs ends, an admin's too, since the tab no longer
 *   lists them and the member could not be matched to anyone else. An
 *   admin matches the member again to whoever they are now, and a
 *   deleted person cannot be matched by hand.
 * - A member is matched to one person at most.
 *
 * The account match is made in the finish of a connection, under its
 * Slack lock, when Zeke already read that person; otherwise the account
 * row waits, and the next {@link rematch} makes it once the person is
 * read. All matches are worked out again ({@link rematch}) after every read
 * that went through every page, after an event changed a person (for that
 * person only), and before the first page of a people tab without a
 * search (`listSlackPeople` in `slackPeopleTabs.ts`), at most once a minute
 * ({@link rematchGapSeconds}): joining or leaving a workspace writes
 * nothing here, so those writes cost nothing more.
 *
 * Connecting the workspace to another Slack workspace than before deletes
 * every person and the read's state (`finishSlackConnect`): the people of
 * the old Slack workspace must not mix into the tab or keep members from
 * being matched.
 *
 * An exception to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), acting only on our own rows:
 * {@link saveSlackPersonFromEvent} acts for a signed Slack event, whose
 * team only finds the connected row, and answers ids only.
 *
 * Every write of `slack_people` takes the workspace's Slack lock
 * (`lockSlackOf` in `slackLock.ts`, the one the connection's writes take)
 * first, so two writes never take its rows in different orders. The lock
 * order is the one list in the header of `slackConnections.ts`: member
 * rows (the actor's, and for an admin's choice of a member that member's,
 * locked together in user id order: {@link matchSlackPerson}), then the
 * Slack lock, then the `slack_people_reads`
 * row, then `slack_people` rows; a finish of a connection takes the Slack
 * lock before its `slack_accounts` rows, and these after them. The
 * people tabs' claim of a minute (`listSlackPeople` in `slackPeopleTabs.ts`) is one
 * statement on the `slack_people_reads` row alone, committed before its
 * rematch takes the Slack lock.
 */

/** A person as the server read them from Slack, before it is stored. */
export interface SlackPersonInput {
  readonly slackUserId: string;
  /** Their home Slack workspace, when Slack said it. */
  readonly slackTeamId: string | null;
  readonly name: string;
  readonly displayName: string | null;
  readonly imageUrl: string | null;
  /**
   * Lower case, and only one Slack says is confirmed. Kept only for a
   * person of the connected Slack workspace.
   */
  readonly email: string | null;
  /**
   * Whether this read says the person's email at all. `false` when its
   * token cannot see emails (no `users:read.email`) or Slack left the
   * field out: the stored email then stays as it is, and so does its
   * match. A missing email means "not told", never "none".
   */
  readonly emailTold: boolean;
  readonly kind: "person" | "app";
  readonly botId: string | null;
  readonly appId: string | null;
  readonly isExternal: boolean;
  readonly companyName: string | null;
  readonly deleted: boolean;
  /**
   * Whether Slack says they are a full member of their Slack workspace (no
   * guest, no invitee who has not joined: `slack_people.full_member`), or
   * `null` when this read does not say: the stored value then stays, as a
   * missing email does.
   */
  readonly fullMember: boolean | null;
  /**
   * Whether Slack says they are a Slack guest (`is_restricted` or
   * `is_ultra_restricted`, and not `is_invited_user`: `slack_people.is_guest`),
   * or `null` when this read does not say: the stored value then stays.
   */
  readonly isGuest: boolean | null;
}

/** No such Slack person to match here, or one never matched (an app, another company's, deleted). */
export class SlackPersonMissing extends Schema.TaggedError<
  SlackPersonMissing,
  { readonly brand: unique symbol }
>()("SlackPersonMissing", {}) {}

/** That member is matched to another Slack person. */
export class SlackMemberMatched extends Schema.TaggedError<
  SlackMemberMatched,
  { readonly brand: unique symbol }
>()("SlackMemberMatched", {}) {}

/** The member to match to is not an active member of the workspace. */
export class SlackMatchMemberMissing extends Schema.TaggedError<
  SlackMatchMemberMissing,
  { readonly brand: unique symbol }
>()("SlackMatchMemberMissing", {}) {}

/** The workspace is not connected to Slack. */
export class SlackPeopleNotConnected extends Schema.TaggedError<
  SlackPeopleNotConnected,
  { readonly brand: unique symbol }
>()("SlackPeopleNotConnected", {}) {}

/** How often a people tab's first page works the matches out again, at most. */
export const rematchGapSeconds = 60;

/** An optional text through `cleanSlackText`: `null` for none, or for one left empty. */
const cleanOptional = (text: string | null, max: number) => {
  if (text === null) return null;
  const cleaned = cleanSlackText(text, max);
  return cleaned === "" ? null : cleaned;
};

/** The longest id, picture address or email kept: far more than Slack's. */
const idMaxLength = 64;
const addressMaxLength = 1024;
const emailMaxLength = 320;

/**
 * What a person's row holds, from what the server read: text cleaned and
 * cut to length, the sort key, and an email only for a person who may be
 * matched. `undefined` for a person with no Slack id.
 */
const toRow = (workspaceId: string, person: SlackPersonInput) => {
  const slackUserId = cleanSlackText(person.slackUserId, idMaxLength);
  if (slackUserId === "") {
    return undefined;
  }
  const matchable = person.kind === "person" && !person.isExternal;
  const name = cleanSlackText(person.name, slackPersonNameMaxLength) || slackUserId;
  const displayName = cleanOptional(person.displayName, slackPersonNameMaxLength);
  const email = matchable ? cleanOptional(person.email, emailMaxLength) : null;
  return {
    workspaceId,
    slackUserId,
    slackTeamId: cleanOptional(person.slackTeamId, idMaxLength),
    name,
    displayName,
    sortKey: shownName({ name, displayName }).toLowerCase().slice(0, slackPersonNameMaxLength),
    imageUrl: cleanOptional(person.imageUrl, addressMaxLength),
    email: email?.toLowerCase() ?? null,
    kind: person.kind,
    botId: cleanOptional(person.botId, idMaxLength),
    appId: cleanOptional(person.appId, idMaxLength),
    isExternal: person.isExternal,
    companyName: cleanOptional(person.companyName, slackPersonNameMaxLength),
    deleted: person.deleted,
    fullMember: person.fullMember,
    isGuest: person.isGuest,
    match: "none" as const,
    adminUnmatched: false,
    // Not a column: whether this read says the email (`SlackPersonInput`).
    emailTold: !matchable || person.emailTold,
  };
};

type PersonRow = NonNullable<ReturnType<typeof toRow>>;

type Written = ReadonlyArray<{
  readonly slackUserId: string | null;
  readonly isNew: boolean;
  /** Whether their messages wait for the authors' pass (a match or a name changed). */
  readonly authorsDue: boolean;
}>;

/**
 * Inserts or updates `rows` (one per Slack id), changing a row only when
 * something it keeps differs. A person who can no longer be matched (now
 * an app, of another company, or deleted) loses their match, and an app
 * or another company's person their email. A row whose read did not say
 * the email (`emailTold` false) keeps the stored one and its match; one
 * whose read told another email, or none, ends its email match in the same
 * statement. Answers the
 * Slack ids of the rows written, and whether each was new. One statement
 * per kind of row (told, not told).
 */
export const upsertPeople = (tx: Transaction, rows: ReadonlyArray<PersonRow>) =>
  Effect.gen(function* () {
    const told = rows.filter((row) => row.emailTold);
    const notTold = rows.filter((row) => !row.emailTold);
    const written: Array<Written[number]> = [];
    if (told.length > 0) {
      written.push(...(yield* upsertRows(tx, told, true)));
    }
    if (notTold.length > 0) {
      written.push(...(yield* upsertRows(tx, notTold, false)));
    }
    return written;
  });

/**
 * Whether an upsert changes what a person's messages show of them: a
 * name, the picture, whether they are an app, whether they are of another
 * company (a message shows its author's company only then), or their
 * company.
 */
const renamed = sql`((${slackPeople.name}, ${slackPeople.displayName}, ${slackPeople.imageUrl},
    ${slackPeople.kind}, ${slackPeople.isExternal}, ${slackPeople.companyName})
  is distinct from (excluded.name, excluded.display_name, excluded.image_url, excluded.kind,
    excluded.is_external, coalesce(excluded.company_name, ${slackPeople.companyName})))`;

/**
 * What a read may leave out and the row then keeps (a company name,
 * whether a full member, whether a Slack guest) changed: only when the read
 * told it.
 */
const changedWhenTold = sql`((excluded.company_name is not null and excluded.company_name is distinct from ${slackPeople.companyName}) or (excluded.full_member is not null and excluded.full_member is distinct from ${slackPeople.fullMember}) or (excluded.is_guest is not null and excluded.is_guest is distinct from ${slackPeople.isGuest}))`;

const upsertRows = (tx: Transaction, rows: ReadonlyArray<PersonRow>, emailTold: boolean) => {
  const emailMatchKept = emailTold
    ? sql`and not (${slackPeople.match} = 'email' and excluded.email is distinct from ${slackPeople.email})`
    : sql``;
  return tx
    .insert(slackPeople)
    .values(rows.map(({ emailTold: _told, ...values }) => values))
    .onConflictDoUpdate({
      target: [slackPeople.workspaceId, slackPeople.slackUserId],
      set: {
        slackTeamId: sql`excluded.slack_team_id`,
        name: sql`excluded.name`,
        displayName: sql`excluded.display_name`,
        sortKey: sql`excluded.sort_key`,
        imageUrl: sql`excluded.image_url`,
        // Not told: the stored email stays, unless the person can no longer
        // be matched (the check allows an email only for one who can).
        email: emailTold
          ? sql`excluded.email`
          : sql`case when excluded.kind = 'person' and not excluded.is_external then ${slackPeople.email} end`,
        kind: sql`excluded.kind`,
        botId: sql`excluded.bot_id`,
        appId: sql`excluded.app_id`,
        isExternal: sql`excluded.is_external`,
        // A company name read once stays when a later read has none.
        companyName: sql`coalesce(excluded.company_name, ${slackPeople.companyName})`,
        deleted: sql`excluded.deleted`,
        // Not told (`null`): the stored fact stays.
        fullMember: sql`coalesce(excluded.full_member, ${slackPeople.fullMember})`,
        isGuest: sql`coalesce(excluded.is_guest, ${slackPeople.isGuest})`,
        // A told email other than the stored one (or none now) ends an email
        // match at once, not at the next rematch.
        matchedUserId: sql`case when excluded.kind = 'person' and not excluded.is_external and not excluded.deleted ${emailMatchKept} then ${slackPeople.matchedUserId} end`,
        authorsDue: sql`(${authorsDueIf(
          sql`case when excluded.kind = 'person' and not excluded.is_external and not excluded.deleted ${emailMatchKept} then ${slackPeople.matchedUserId} end`,
        )}) or ${renamed}`,
        // A new name or picture: their messages are stamped again (`slackAuthors.ts`).
        namesDue: sql`case when ${renamed} then gen_random_uuid() else ${slackPeople.namesDue} end`,
        namesStampedThrough: sql`case when ${renamed} then null else ${slackPeople.namesStampedThrough} end`,
        match: sql`case when excluded.kind = 'person' and not excluded.is_external and not excluded.deleted ${emailMatchKept} then ${slackPeople.match} else 'none' end`,
        updatedAt: sql`now()`,
      },
      // A row changes only when something it keeps differs (the email only
      // when this read says it: a change of kind clears it either way).
      setWhere: emailTold
        ? sql`(${slackPeople.slackTeamId}, ${slackPeople.name}, ${slackPeople.displayName}, ${slackPeople.sortKey}, ${slackPeople.imageUrl}, ${slackPeople.email}, ${slackPeople.kind}, ${slackPeople.botId}, ${slackPeople.appId}, ${slackPeople.isExternal}, ${slackPeople.deleted}) is distinct from (excluded.slack_team_id, excluded.name, excluded.display_name, excluded.sort_key, excluded.image_url, excluded.email, excluded.kind, excluded.bot_id, excluded.app_id, excluded.is_external, excluded.deleted) or ${changedWhenTold}`
        : sql`(${slackPeople.slackTeamId}, ${slackPeople.name}, ${slackPeople.displayName}, ${slackPeople.sortKey}, ${slackPeople.imageUrl}, ${slackPeople.kind}, ${slackPeople.botId}, ${slackPeople.appId}, ${slackPeople.isExternal}, ${slackPeople.deleted}) is distinct from (excluded.slack_team_id, excluded.name, excluded.display_name, excluded.sort_key, excluded.image_url, excluded.kind, excluded.bot_id, excluded.app_id, excluded.is_external, excluded.deleted) or ${changedWhenTold}`,
    })
    .returning({
      slackUserId: slackPeople.slackUserId,
      // A row the insert made has no `xmax`; one the update changed has.
      isNew: sql<boolean>`(xmax = 0)`,
      authorsDue: slackPeople.authorsDue,
    })
    .pipe(Effect.mapError(toDatabaseError));
};

/** One row per Slack id: the last one read wins. */
export const distinctRows = (workspaceId: string, people: ReadonlyArray<SlackPersonInput>) => {
  const rows = new Map<string, PersonRow>();
  for (const person of people) {
    const row = toRow(workspaceId, person);
    if (row !== undefined) {
      rows.set(row.slackUserId, row);
    }
  }
  return [...rows.values()];
};

/**
 * Slack's `user_change` or `team_join`: saves the person for the Zeke
 * workspace connected to Slack workspace `teamId` (the event's team only
 * finds the connected row), then works out that person's email match
 * again. Answers that workspace's id, whether the Members or Apps tab would
 * show something else (a new person, or a match changed), and whether the
 * person's messages wait for the authors' pass (`authorsDue`: a match or
 * a name changed), or `undefined` when no workspace is connected to that
 * team.
 */
export const saveSlackPersonFromEvent = (input: {
  readonly teamId: string;
  readonly person: SlackPersonInput;
}): Effect.Effect<
  | { readonly workspaceId: string; readonly shownChanged: boolean; readonly authorsDue: boolean }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (input.teamId.includes("\u0000")) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return undefined;
        }
        const row = toRow(connected.workspaceId, input.person);
        if (row === undefined) {
          return { workspaceId: connected.workspaceId, shownChanged: false, authorsDue: false };
        }
        yield* lockSlackOf(tx, connected.workspaceId);
        // The workspace may have moved to another Slack workspace (or
        // disconnected) between the read above and the lock: the event's
        // person would then be saved as a matchable person of the new one.
        const [still] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, connected.workspaceId),
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (still === undefined) {
          return undefined;
        }
        // The match before and after: the write itself can end one (another
        // email told, a person now deleted), and then the rematch has nothing
        // left to change. With whether the Members or Apps tab lists them,
        // which a write can change too (a guest now, deactivated).
        const storedMatch = tx
          .select({
            matchedUserId: slackPeople.matchedUserId,
            match: slackPeople.match,
            onRoster: sql<boolean | null>`${isSlackRosterMember}`,
            listedApp: sql<boolean>`${isSlackListedApp}`,
            isGuest: slackPeople.isGuest,
            hasEmail: sql<boolean>`(${slackPeople.email} is not null)`,
          })
          .from(slackPeople)
          .where(
            and(
              eq(slackPeople.workspaceId, connected.workspaceId),
              eq(slackPeople.slackUserId, row.slackUserId),
            ),
          )
          .pipe(
            Effect.map(([stored]) => stored),
            Effect.mapError(toDatabaseError),
          );
        const before = yield* storedMatch;
        const written = yield* upsertPeople(tx, [row]);
        if (written.length === 0) {
          return { workspaceId: connected.workspaceId, shownChanged: false, authorsDue: false };
        }
        yield* rematch(tx, connected.workspaceId, row.slackUserId);
        const after = yield* storedMatch;
        const matchChanged =
          before?.matchedUserId !== after?.matchedUserId || before?.match !== after?.match;
        const listedChanged =
          Boolean(before?.onRoster) !== Boolean(after?.onRoster) ||
          Boolean(before?.listedApp) !== Boolean(after?.listedApp) ||
          (Boolean(after?.onRoster) &&
            ((before?.isGuest === true) !== (after?.isGuest === true) ||
              Boolean(before?.hasEmail) !== Boolean(after?.hasEmail)));
        return {
          workspaceId: connected.workspaceId,
          shownChanged: matchChanged || listedChanged || written.some((entry) => entry.isNew),
          authorsDue: matchChanged || written.some((entry) => entry.authorsDue),
        };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackPersonFromEvent"));

/**
 * What an owner or admin chose for a Slack person in the Members tab: a
 * member (`admin`), "Not in Zeke" (`admin_unmatched`, which nothing
 * overrides by itself), or "Match automatically", which takes their hand
 * away so the person's own account or email matches them again.
 */
export type SlackPersonChoice =
  | { readonly kind: "member"; readonly userId: string }
  | { readonly kind: "notInZeke" }
  | { readonly kind: "automatic" };

/**
 * Applies an owner's or admin's choice (`canMatchSlackPeople`, by the role
 * locked now) for the workspace's Slack person `personId`, and answers the
 * person as the tab shows them now, with whether anything changed and
 * every member matched to someone after it (as a page answers them). A
 * choice that changes nothing writes nothing: choosing the member the
 * person is matched to already (by email or their account too) keeps how,
 * "Not in Zeke" for one already set so stays, and "Match automatically"
 * for one no admin set stays as it is. A member the choice takes the
 * person away from is matched again by their own account or email, as a
 * rematch would.
 *
 * {@link SlackPersonMissing} for a person not of this workspace, an app,
 * someone of another company, a person Slack says is deleted, or an id of
 * another shape;
 * {@link SlackMatchMemberMissing} when the member is not an active member,
 * even one the person is matched to already;
 * {@link SlackMemberMatched} when that member is matched to another
 * person.
 */
export const matchSlackPerson = (
  member: WorkspaceMember,
  input: { readonly personId: string; readonly choice: SlackPersonChoice },
): Effect.Effect<
  {
    readonly person: SlackPersonRow;
    readonly changed: boolean;
    readonly matchedUserIds: ReadonlyArray<string>;
  },
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackPersonMissing
  | SlackMatchMemberMissing
  | SlackMemberMatched
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // The member a choice names is locked with the actor, in one
        // statement in user id order, before the Slack lock (the lock order
        // in `slackConnections.ts`): a removal of that member, which locks
        // the same row, then either commits first (and the member reads as
        // gone here) or waits for this match and ends it.
        const named = input.choice.kind === "member" ? [input.choice.userId] : [];
        const rows = yield* lockMemberRows(tx, member.workspaceId, [member.userId, ...named]);
        const actor = rows.find((row) => row.userId === member.userId);
        if (actor === undefined || !actor.isActive) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canMatchSlackPeople(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const namedActive = rows.some(
          (row) =>
            input.choice.kind === "member" && row.userId === input.choice.userId && row.isActive,
        );
        if (!uuidShape.test(input.personId)) {
          return yield* new SlackPersonMissing();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [person] = yield* tx
          .select({
            id: slackPeople.id,
            slackUserId: slackPeople.slackUserId,
            kind: slackPeople.kind,
            isExternal: slackPeople.isExternal,
            deleted: slackPeople.deleted,
            matchedUserId: slackPeople.matchedUserId,
            match: slackPeople.match,
            adminUnmatched: slackPeople.adminUnmatched,
          })
          .from(slackPeople)
          .where(
            and(
              eq(slackPeople.id, input.personId),
              eq(slackPeople.workspaceId, member.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (
          person === undefined ||
          person.kind !== "person" ||
          person.isExternal ||
          person.deleted
        ) {
          return yield* new SlackPersonMissing();
        }
        const changed = yield* applyChoice(
          tx,
          member.workspaceId,
          person,
          input.choice,
          namedActive,
        );
        const [row] = yield* peopleWithMembers(tx, canManageInvites(actor.role))
          .where(eq(slackPeople.id, person.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new SlackPersonMissing();
        }
        const matched = yield* matchedUserIdsQuery(tx, member.workspaceId).pipe(
          Effect.mapError(toDatabaseError),
        );
        return {
          person: toPersonRow(row),
          changed,
          matchedUserIds: matched.flatMap((each) => (each.userId === null ? [] : [each.userId])),
        };
      }),
    );
  }).pipe(Effect.withSpan("matchSlackPerson"));

/** {@link matchSlackPerson}'s write, under the Slack lock. Answers whether it changed anything. */
const applyChoice = (
  tx: Transaction,
  workspaceId: string,
  person: {
    readonly id: string;
    readonly slackUserId: string | null;
    readonly matchedUserId: string | null;
    readonly match: "email" | "account" | "admin" | "none";
    readonly adminUnmatched: boolean;
  },
  choice: SlackPersonChoice,
  /** Whether the member `choice` names has a row, locked by the caller, and is active. */
  namedActive: boolean,
): Effect.Effect<boolean, SlackMatchMemberMissing | SlackMemberMatched | DatabaseError> =>
  Effect.gen(function* () {
    // Every choice writes `matched_user_id`, so `authors_due` follows it.
    const setPerson = (values: {
      readonly matchedUserId: string | null;
      readonly match: "admin" | "none";
      readonly adminUnmatched: boolean;
    }) =>
      tx
        .update(slackPeople)
        .set({
          ...values,
          authorsDue: authorsDueIf(
            values.matchedUserId === null ? sql`null` : sql`${values.matchedUserId}`,
          ),
          updatedAt: sql`now()`,
        })
        .where(eq(slackPeople.id, person.id))
        .pipe(Effect.mapError(toDatabaseError));
    // The member this person was matched to, if the choice takes them away:
    // they may match someone else now, by their account or their email.
    const rematchFormerMember = () =>
      Effect.gen(function* () {
        const [now] = yield* tx
          .select({ matchedUserId: slackPeople.matchedUserId })
          .from(slackPeople)
          .where(eq(slackPeople.id, person.id))
          .pipe(Effect.mapError(toDatabaseError));
        const former = person.matchedUserId;
        if (former !== null && now?.matchedUserId !== former) {
          yield* rematchMember(tx, workspaceId, former);
        }
      });
    if (choice.kind === "notInZeke") {
      if (person.adminUnmatched && person.matchedUserId === null) {
        return false;
      }
      yield* setPerson({ matchedUserId: null, match: "none", adminUnmatched: true });
      yield* rematchFormerMember();
      return true;
    }
    if (choice.kind === "automatic") {
      if (!person.adminUnmatched && person.match !== "admin") {
        return false;
      }
      yield* setPerson({ matchedUserId: null, match: "none", adminUnmatched: false });
      if (person.slackUserId !== null) {
        yield* rematch(tx, workspaceId, person.slackUserId);
      }
      yield* rematchFormerMember();
      return true;
    }
    const { userId } = choice;
    // An inactive member is refused even when the person is matched to them
    // already (a guest whose end date passed with no write). Their row is
    // locked, so they stay as read until this write commits.
    if (!namedActive) {
      return yield* new SlackMatchMemberMissing();
    }
    if (person.matchedUserId === userId && person.match !== "none") {
      return false;
    }
    const [other] = yield* tx
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.matchedUserId, userId),
          eq(slackPeople.workspaceId, workspaceId),
          ne(slackPeople.id, person.id),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (other !== undefined) {
      return yield* new SlackMemberMatched();
    }
    yield* setPerson({ matchedUserId: userId, match: "admin", adminUnmatched: false }).pipe(
      Effect.catchIf(
        (error) => isUniqueViolation(error, "slack_people_matched_user_idx"),
        () => Effect.fail(new SlackMemberMatched()),
      ),
    );
    yield* rematchFormerMember();
    return true;
  });
