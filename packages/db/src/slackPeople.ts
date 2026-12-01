import { canMatchSlackPeople, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, count, eq, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  slackAccounts,
  slackPeople,
  slackPeopleReads,
  slackPersonNameMaxLength,
  slackWorkspaces,
  users,
  workspaceMembers,
} from "./schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  activeMember,
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * The people of a connected Slack workspace (`slack_people`), which member
 * each one is in Zeke, and reading them from Slack (`slack_people_reads`).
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
 *   match; it ends once the member is no longer active, as an email match
 *   does, and comes back from the account row if they are active again.
 * - Otherwise a person of the connected Slack workspace whose email (lower
 *   case) is an active member's is matched to that member (`email`), and
 *   an email match ends once the emails differ or the member is no longer
 *   active. Apps and people of another company are never matched.
 * - A member is matched to one person at most.
 *
 * The account match is made in the finish of a connection, under its
 * Slack lock, when Zeke already read that person; otherwise the account
 * row waits, and the next {@link rematch} makes it once the person is
 * read. All matches are worked out again ({@link rematch}) after every read
 * that went through every page, after an event changed a person (for that
 * person only), and before the first page of the People tab
 * ({@link listSlackPeople} with no cursor): joining or leaving a workspace
 * writes nothing here, so those writes cost nothing more.
 *
 * Reading people from Slack (the server pages `users.list`): a read is
 * `due` once the workspace connects ({@link markSlackPeopleReadDue}), on
 * Refresh ({@link requestSlackPeopleRefresh}), and once a day for every
 * connected workspace ({@link listDueSlackPeopleReads}). One run at a time
 * holds its lease ({@link claimSlackPeopleRead}) and saves each page with
 * the next cursor in one transaction ({@link saveSlackPeoplePage}), so a
 * run cut short goes on where it stopped; Slack's `Retry-After` pauses it
 * ({@link pauseSlackPeopleRead}).
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows: the read's
 * steps ({@link claimSlackPeopleRead}, {@link listSlackReadTokens},
 * {@link knownSlackCompanyNames}, {@link saveSlackPeoplePage},
 * {@link pauseSlackPeopleRead}, {@link releaseSlackPeopleRead},
 * {@link listDueSlackPeopleReads}) act for nobody on a workspace id read
 * from a connected `slack_workspaces` row, and save only while that row is
 * still connected to the same Slack team; {@link saveSlackPersonFromEvent}
 * acts for a signed Slack event, whose team only finds the connected row.
 * They answer ids and encrypted tokens only.
 *
 * Every write of `slack_people` or of a `slack_people_reads` row from a
 * member or a page takes the workspace's Slack lock (`lockSlackOf` in
 * `slackLock.ts`, the one the connection's writes take) first, so two
 * writes never take its rows in different orders. The lock order is the
 * one list in the header of `slackConnections.ts`: here, a member row
 * (`lockActor`), then the Slack lock, then the `slack_people_reads` row,
 * then `slack_people` rows; a finish of a connection takes the first two
 * after its `slack_accounts` rows. The lease's one-statement steps (claim,
 * pause, release, the sweep's due reads) take a `slack_people_reads` row
 * alone.
 */

/** A person as the server read them from Slack, before it is stored. */
export interface SlackPersonInput {
  readonly slackUserId: string;
  /** Their home Slack workspace, when Slack said it. */
  readonly slackTeamId: string | null;
  readonly name: string;
  readonly displayName: string | null;
  readonly imageUrl: string | null;
  /** Lower case. Kept only for a person of the connected Slack workspace. */
  readonly email: string | null;
  readonly kind: "person" | "app";
  readonly botId: string | null;
  readonly appId: string | null;
  readonly isExternal: boolean;
  readonly companyName: string | null;
  readonly deleted: boolean;
}

/** One person of the People tab. */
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
}

/** Where the People tab's next page starts: after this person in its order. */
export interface SlackPeopleCursor {
  readonly sortKey: string;
  readonly id: string;
}

/** No such Slack person to match here, or one never matched (an app, another company's). */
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

/** How long after a read finished the hourly sweep reads the people again. */
const rereadAfterHours = 24;

/**
 * Text Postgres can store, at most `max` characters long, counted in code
 * points as Postgres' `char_length` counts them (so a pair is never cut).
 */
const cleanText = (text: string, max: number) =>
  Array.from(text.replaceAll("\u0000", "").trim()).slice(0, max).join("");

const cleanOptional = (text: string | null, max: number) => {
  if (text === null) return null;
  const cleaned = cleanText(text, max);
  return cleaned === "" ? null : cleaned;
};

/** The longest id, picture address or email kept: far more than Slack's. */
const idMaxLength = 64;
const addressMaxLength = 1024;
const emailMaxLength = 320;

/** The name the People tab shows: the display name, else the name. */
const shownName = (person: { readonly name: string; readonly displayName: string | null }) =>
  person.displayName ?? person.name;

/**
 * What a person's row holds, from what the server read: text cleaned and
 * cut to length, the sort key, and an email only for a person who may be
 * matched. `undefined` for a person with no Slack id.
 */
const toRow = (workspaceId: string, person: SlackPersonInput) => {
  const slackUserId = cleanText(person.slackUserId, idMaxLength);
  if (slackUserId === "") {
    return undefined;
  }
  const matchable = person.kind === "person" && !person.isExternal;
  const name = cleanText(person.name, slackPersonNameMaxLength) || slackUserId;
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
    match: "none" as const,
    adminUnmatched: false,
  };
};

type PersonRow = NonNullable<ReturnType<typeof toRow>>;

/**
 * Inserts or updates `rows` (one per Slack id), changing a row only when
 * something it keeps differs. A person who can no longer be matched (now
 * an app or of another company) loses their match and email. Answers the
 * Slack ids of the rows written, and whether each was new.
 */
const upsertPeople = (tx: Transaction, rows: ReadonlyArray<PersonRow>) =>
  rows.length === 0
    ? Effect.succeed<
        ReadonlyArray<{ readonly slackUserId: string | null; readonly isNew: boolean }>
      >([])
    : tx
        .insert(slackPeople)
        .values([...rows])
        .onConflictDoUpdate({
          target: [slackPeople.workspaceId, slackPeople.slackUserId],
          set: {
            slackTeamId: sql`excluded.slack_team_id`,
            name: sql`excluded.name`,
            displayName: sql`excluded.display_name`,
            sortKey: sql`excluded.sort_key`,
            imageUrl: sql`excluded.image_url`,
            email: sql`excluded.email`,
            kind: sql`excluded.kind`,
            botId: sql`excluded.bot_id`,
            appId: sql`excluded.app_id`,
            isExternal: sql`excluded.is_external`,
            // A company name read once stays when a later read has none.
            companyName: sql`coalesce(excluded.company_name, ${slackPeople.companyName})`,
            deleted: sql`excluded.deleted`,
            matchedUserId: sql`case when excluded.kind = 'person' and not excluded.is_external then ${slackPeople.matchedUserId} end`,
            match: sql`case when excluded.kind = 'person' and not excluded.is_external then ${slackPeople.match} else 'none' end`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`(${slackPeople.slackTeamId}, ${slackPeople.name}, ${slackPeople.displayName}, ${slackPeople.sortKey}, ${slackPeople.imageUrl}, ${slackPeople.email}, ${slackPeople.kind}, ${slackPeople.botId}, ${slackPeople.appId}, ${slackPeople.isExternal}, ${slackPeople.deleted}) is distinct from (excluded.slack_team_id, excluded.name, excluded.display_name, excluded.sort_key, excluded.image_url, excluded.email, excluded.kind, excluded.bot_id, excluded.app_id, excluded.is_external, excluded.deleted) or (excluded.company_name is not null and excluded.company_name is distinct from ${slackPeople.companyName})`,
        })
        .returning({
          slackUserId: slackPeople.slackUserId,
          // A row the insert made has no `xmax`; one the update changed has.
          isNew: sql<boolean>`(xmax = 0)`,
        })
        .pipe(Effect.mapError(toDatabaseError));

/** One row per Slack id: the last one read wins. */
const distinctRows = (workspaceId: string, people: ReadonlyArray<SlackPersonInput>) => {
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
 * Matches each active member's connected Slack account to the person
 * with its Slack id (`account`), for one member (`userId`), one person
 * (`slackUserId`) or the whole workspace, under the workspace's Slack
 * lock, unless an admin's hand says otherwise (see the header). A person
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
        .set({ matchedUserId: null, match: "none", updatedAt: sql`now()` })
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
        .set({ matchedUserId: userId, match: "account", updatedAt: sql`now()` })
        .where(eq(slackPeople.id, personId))
        .pipe(Effect.mapError(toDatabaseError));
    }
    return wanted.length > 0;
  });

/**
 * For a write that connects `userId`'s own Slack account (the finish of a
 * connection, `finishSlackConnect`), inside its transaction and under the
 * workspace's Slack lock: matches the member to the person of that
 * account, if Zeke read them already (see the header).
 */
export const matchSlackAccountOf = (tx: Transaction, workspaceId: string, userId: string) =>
  matchAccounts(tx, workspaceId, { userId });

/**
 * Works the matches of the workspace out again, for one person
 * (`slackUserId`) or all of them, under the workspace's Slack lock: ends
 * email matches that no longer hold and account matches of members no
 * longer active, makes the account matches ({@link matchAccounts}), then
 * matches each active member not matched yet to the person of the
 * connected Slack workspace with their email, unless an admin said "Not
 * in Zeke" for that person. Each statement walks the workspace's members
 * and its people's email index. Answers whether it changed anything.
 */
const rematch = (tx: Transaction, workspaceId: string, slackUserId?: string) =>
  Effect.gen(function* () {
    const onePerson =
      slackUserId === undefined ? sql`` : sql`and person.slack_user_id = ${slackUserId}`;
    const ended = yield* tx
      .execute<{ readonly id: string }>(
        sql`update ${slackPeople} as person
          set matched_user_id = null, match = 'none', updated_at = now()
          where person.workspace_id = ${workspaceId}::uuid ${onePerson}
            and person.match <> 'none'
            and (
              person.matched_user_id is null
              or (person.match = 'email' and (
                person.email is null
                or not exists (
                  select 1 from ${workspaceMembers}
                  join ${users} on ${users.id} = ${workspaceMembers.userId}
                  where ${workspaceMembers.workspaceId} = person.workspace_id
                    and ${workspaceMembers.userId} = person.matched_user_id
                    and ${activeMember}
                    and lower(${users.email}) = person.email
                )
              ))
              or (person.match = 'account' and not exists (
                select 1 from ${workspaceMembers}
                where ${workspaceMembers.workspaceId} = person.workspace_id
                  and ${workspaceMembers.userId} = person.matched_user_id
                  and ${activeMember}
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
              and person.matched_user_id is null
              and not person.admin_unmatched
              and person.kind = 'person'
              and not person.is_external
              and not person.deleted
              ${onePerson}
              and not exists (
                select 1 from ${slackPeople} as taken
                where taken.matched_user_id = ${workspaceMembers.userId}
                  and taken.workspace_id = ${workspaceId}::uuid
              )
            order by ${workspaceMembers.userId}, person.slack_user_id
          )
          update ${slackPeople} as person
          set matched_user_id = candidates.user_id, match = 'email', updated_at = now()
          from candidates
          where person.id = candidates.id
          returning person.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return ended.length > 0 || byAccount || matched.length > 0;
  });

/**
 * A read of the workspace's people is due, from the first page: inside
 * the transaction that connects the workspace (`finishSlackConnect`).
 */
export const markSlackPeopleReadDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackPeopleReads)
    .values({ workspaceId, due: true, cursor: null })
    .onConflictDoUpdate({
      target: slackPeopleReads.workspaceId,
      set: { due: true, cursor: null, startedAt: sql`now()` },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Refresh from Slack: an owner or admin (`canMatchSlackPeople`) makes a
 * read of the people due. A read already under way goes on where it is;
 * otherwise the next one starts from the first page.
 */
export const requestSlackPeopleRefresh = (
  member: WorkspaceMember,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackPeopleNotConnected | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canMatchSlackPeople(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return yield* new SlackPeopleNotConnected();
        }
        return yield* tx
          .insert(slackPeopleReads)
          .values({ workspaceId: member.workspaceId, due: true, cursor: null })
          .onConflictDoUpdate({
            target: slackPeopleReads.workspaceId,
            set: {
              due: true,
              // Keeps the cursor of a read still under way.
              cursor: sql`case when ${slackPeopleReads.due} then ${slackPeopleReads.cursor} end`,
              startedAt: sql`case when ${slackPeopleReads.due} then ${slackPeopleReads.startedAt} else now() end`,
            },
          })
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("requestSlackPeopleRefresh"));

/** A run's hold on a workspace's read, and where it starts. */
export interface SlackPeopleLease {
  readonly workspaceId: string;
  readonly leaseId: string;
  /** The connected Slack workspace, read with the lease. */
  readonly teamId: string;
  /** `null` for the first page. */
  readonly cursor: string | null;
}

/**
 * Takes the lease of the workspace's read for `seconds`, if a read is due,
 * no other run holds it, Slack's pause is over and the workspace is still
 * connected. One statement. `undefined` otherwise.
 */
export const claimSlackPeopleRead = (input: {
  readonly workspaceId: string;
  readonly seconds: number;
}): Effect.Effect<SlackPeopleLease | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackPeopleReads)
      .set({
        leaseId: sql`gen_random_uuid()`,
        leaseUntil: sql`now() + make_interval(secs => ${input.seconds})`,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.workspaceId),
          eq(slackPeopleReads.due, true),
          or(isNull(slackPeopleReads.leaseUntil), lt(slackPeopleReads.leaseUntil, sql`now()`)),
          or(isNull(slackPeopleReads.pausedUntil), lte(slackPeopleReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .returning({
        leaseId: slackPeopleReads.leaseId,
        cursor: slackPeopleReads.cursor,
        teamId: slackWorkspaces.slackTeamId,
      })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.leaseId === null) {
      return undefined;
    }
    return {
      workspaceId: input.workspaceId,
      leaseId: row.leaseId,
      teamId: row.teamId,
      cursor: row.cursor,
    };
  }).pipe(Effect.withSpan("claimSlackPeopleRead"));

/** A connected account's token, for a read to call Slack with. */
export interface SlackReadToken {
  readonly userId: string;
  readonly slackUserId: string;
  readonly token: {
    readonly ciphertext: Uint8Array;
    readonly iv: Uint8Array;
    readonly keyVersion: number;
  };
}

/**
 * The connected accounts of the workspace, whoever connected the
 * workspace first, then the oldest: the tokens a read may call Slack
 * with, in that order.
 */
export const listSlackReadTokens = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<SlackReadToken>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        userId: slackAccounts.userId,
        slackUserId: slackAccounts.slackUserId,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        byConnector: sql<boolean>`(${slackAccounts.userId} = ${slackWorkspaces.connectedBy})`,
      })
      .from(slackAccounts)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId))
      .where(
        and(
          eq(slackAccounts.workspaceId, workspaceId),
          eq(slackAccounts.status, "connected"),
          eq(slackWorkspaces.status, "connected"),
          eq(slackAccounts.slackTeamId, slackWorkspaces.slackTeamId),
        ),
      )
      .orderBy(
        sql`(${slackAccounts.userId} = ${slackWorkspaces.connectedBy}) desc nulls last`,
        asc(slackAccounts.connectedAt),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap(({ userId, slackUserId, ciphertext, iv, keyVersion }) =>
      ciphertext === null || iv === null || keyVersion === null
        ? []
        : [{ userId, slackUserId, token: { ciphertext, iv, keyVersion } }],
    );
  }).pipe(Effect.withSpan("listSlackReadTokens"));

/**
 * The company names already kept for people of the given Slack teams in
 * the workspace, by team: a read asks Slack only for the others.
 */
export const knownSlackCompanyNames = (input: {
  readonly workspaceId: string;
  readonly teamIds: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyMap<string, string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const teamIds = input.teamIds.filter((id) => !id.includes("\u0000")).slice(0, 200);
    if (teamIds.length === 0) {
      return new Map();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .selectDistinctOn([slackPeople.slackTeamId], {
        teamId: slackPeople.slackTeamId,
        companyName: slackPeople.companyName,
      })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.workspaceId, input.workspaceId),
          eq(slackPeople.isExternal, true),
          isNotNull(slackPeople.companyName),
          sql`${slackPeople.slackTeamId} in ${teamIds}`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(
      rows.flatMap(({ teamId, companyName }) =>
        teamId === null || companyName === null ? [] : [[teamId, companyName] as const],
      ),
    );
  }).pipe(Effect.withSpan("knownSlackCompanyNames"));

/**
 * Saves one page of a read, in one transaction, while the run still holds
 * its lease and the workspace is still connected to the lease's Slack
 * team: the people, and the next page's cursor. The last page
 * (`nextCursor` `null`) ends the read: it is no longer due, the lease is
 * given back, and the email matches are worked out again. Answers whether
 * the page was saved, and whether the read ended.
 */
export const saveSlackPeoplePage = (input: {
  readonly lease: SlackPeopleLease;
  readonly people: ReadonlyArray<SlackPersonInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<{ readonly saved: boolean; readonly ended: boolean }, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, lease.workspaceId);
        const [held] = yield* tx
          .select({ workspaceId: slackPeopleReads.workspaceId })
          .from(slackPeopleReads)
          .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId))
          .where(
            and(
              eq(slackPeopleReads.workspaceId, lease.workspaceId),
              eq(slackPeopleReads.leaseId, lease.leaseId),
              eq(slackPeopleReads.due, true),
              eq(slackWorkspaces.status, "connected"),
              eq(slackWorkspaces.slackTeamId, lease.teamId),
            ),
          )
          .for("update", { of: slackPeopleReads })
          .pipe(Effect.mapError(toDatabaseError));
        if (held === undefined) {
          return { saved: false, ended: false };
        }
        yield* upsertPeople(tx, distinctRows(lease.workspaceId, input.people));
        const ended = input.nextCursor === null;
        yield* tx
          .update(slackPeopleReads)
          .set(
            ended
              ? {
                  due: false,
                  cursor: null,
                  completedAt: sql`now()`,
                  leaseId: null,
                  leaseUntil: null,
                  pausedUntil: null,
                }
              : { cursor: input.nextCursor },
          )
          .where(eq(slackPeopleReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (ended) {
          yield* rematch(tx, lease.workspaceId);
        }
        return { saved: true, ended };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackPeoplePage"));

/**
 * Slack's rate limit: the read waits `seconds` (Slack's `Retry-After`)
 * and gives its lease back, for the sweep or the next trigger to go on.
 */
export const pauseSlackPeopleRead = (input: {
  readonly lease: SlackPeopleLease;
  readonly seconds: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set({
        pausedUntil: sql`now() + make_interval(secs => ${input.seconds})`,
        leaseId: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.lease.workspaceId),
          eq(slackPeopleReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackPeopleRead"));

/**
 * Gives the lease back: the run's budget ran out, or Slack could not be
 * reached (the read stays due), or no token can read the people
 * (`stillDue` false: it waits for the next connect or Refresh).
 */
export const releaseSlackPeopleRead = (input: {
  readonly lease: SlackPeopleLease;
  readonly stillDue: boolean;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set(
        input.stillDue
          ? { leaseId: null, leaseUntil: null }
          : { leaseId: null, leaseUntil: null, due: false, cursor: null },
      )
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.lease.workspaceId),
          eq(slackPeopleReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackPeopleRead"));

/**
 * For the hourly sweep: first makes a read due, from the first page, for
 * connected workspaces whose last read finished more than a day ago (or
 * never ran), then answers the workspaces whose read is due and free to
 * take now, at most `limit` of each.
 */
export const listDueSlackPeopleReads = (input: {
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${slackPeopleReads} (workspace_id, due, cursor)
          select ${slackWorkspaces.workspaceId}, true, null
          from ${slackWorkspaces}
          left join ${slackPeopleReads} on ${slackPeopleReads.workspaceId} = ${slackWorkspaces.workspaceId}
          where ${slackWorkspaces.status} = 'connected'
            and (${slackPeopleReads.workspaceId} is null or (
              not ${slackPeopleReads.due}
              and (${slackPeopleReads.completedAt} is null
                or ${slackPeopleReads.completedAt} < now() - make_interval(hours => ${rereadAfterHours}))
            ))
          limit ${input.limit}
          on conflict (workspace_id) do update
            set due = true, cursor = null, started_at = now()`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .select({ workspaceId: slackPeopleReads.workspaceId })
      .from(slackPeopleReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId))
      .where(
        and(
          eq(slackPeopleReads.due, true),
          or(isNull(slackPeopleReads.leaseUntil), lt(slackPeopleReads.leaseUntil, sql`now()`)),
          or(isNull(slackPeopleReads.pausedUntil), lte(slackPeopleReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .orderBy(asc(slackPeopleReads.startedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listDueSlackPeopleReads"));

/**
 * Slack's `user_change` or `team_join`: saves the person for the Zeke
 * workspace connected to Slack workspace `teamId` (the event's team only
 * finds the connected row), then works out that person's email match
 * again. Answers that workspace's id and whether the People tab would
 * show something else (a new person, or a match changed), or `undefined`
 * when no workspace is connected to that team.
 */
export const saveSlackPersonFromEvent = (input: {
  readonly teamId: string;
  readonly person: SlackPersonInput;
}): Effect.Effect<
  { readonly workspaceId: string; readonly shownChanged: boolean } | undefined,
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
          return { workspaceId: connected.workspaceId, shownChanged: false };
        }
        yield* lockSlackOf(tx, connected.workspaceId);
        const written = yield* upsertPeople(tx, [row]);
        if (written.length === 0) {
          return { workspaceId: connected.workspaceId, shownChanged: false };
        }
        const matchChanged = yield* rematch(tx, connected.workspaceId, row.slackUserId);
        return {
          workspaceId: connected.workspaceId,
          shownChanged: matchChanged || written.some((entry) => entry.isNew),
        };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackPersonFromEvent"));

/** What the People tab's summary says, for one member. */
export interface SlackPeopleSummary {
  /** When the last read went through every page, or `null` before. */
  readonly readAt: Date | null;
  /** How many people the tab lists; `null` for a guest, who does not see them. */
  readonly count: number | null;
  /** Whether a person is matched to this member and they are active. */
  readonly ownPersonFound: boolean;
}

/** The People tab's summary as the member sees it: three small indexed reads. */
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
    let peopleCount: number | null = null;
    if (canSeeSlackPeople(member.role)) {
      const [counted] = yield* drizzle
        .select({ value: count() })
        .from(slackPeople)
        .where(and(eq(slackPeople.workspaceId, member.workspaceId), eq(slackPeople.deleted, false)))
        .pipe(Effect.mapError(toDatabaseError));
      peopleCount = counted?.value ?? 0;
    }
    return {
      readAt: read?.completedAt ?? null,
      count: peopleCount,
      ownPersonFound: own !== undefined,
    };
  }).pipe(Effect.withSpan("findSlackPeopleSummary"));

/** `%text%` for `ilike`, with the pattern's own characters escaped. */
const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * The people's columns the tab shows, with the matched member's name when
 * that member is active now (else none: "Not in Zeke").
 */
const personColumns = {
  id: slackPeople.id,
  name: slackPeople.name,
  displayName: slackPeople.displayName,
  sortKey: slackPeople.sortKey,
  kind: slackPeople.kind,
  companyName: slackPeople.companyName,
  isExternal: slackPeople.isExternal,
  match: slackPeople.match,
  matchedUserId: users.id,
  matchedName: users.name,
};

const peopleWithMembers = (drizzle: ReturnType<typeof drizzleOf> | Transaction) =>
  drizzle
    .select(personColumns)
    .from(slackPeople)
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
        eq(workspaceMembers.userId, slackPeople.matchedUserId),
        activeMember,
      ),
    )
    .leftJoin(users, eq(users.id, workspaceMembers.userId));

type PersonColumns = {
  readonly id: string;
  readonly name: string;
  readonly displayName: string | null;
  readonly kind: "person" | "app";
  readonly companyName: string | null;
  readonly isExternal: boolean;
  readonly match: "email" | "account" | "admin" | "none";
  readonly matchedUserId: string | null;
  readonly matchedName: string | null;
};

const toPersonRow = (row: PersonColumns): SlackPersonRow => ({
  id: row.id,
  name: shownName(row),
  kind: row.kind,
  company: row.isExternal ? row.companyName : null,
  external: row.isExternal,
  match:
    row.matchedUserId === null || row.matchedName === null || row.match === "none"
      ? null
      : { userId: row.matchedUserId, name: row.matchedName, how: row.match },
});

/**
 * One page of the People tab, for everyone but guests
 * (`canSeeSlackPeople`): the people not deleted, by shown name, after
 * `after`, at most `limit`, those whose name or display name holds `query`
 * when it is not empty. The page walks `slack_people_listed_idx` in order
 * and filters there, so a search reads at most the workspace's own people.
 * The first page (no `after`) works the email matches out again first, so
 * members who joined or left since show as they are. Also answers every
 * member matched to someone, and the next page's cursor.
 */
export const listSlackPeople = (
  member: WorkspaceMember,
  input: {
    readonly query: string;
    readonly after: SlackPeopleCursor | null;
    readonly limit: number;
  },
): Effect.Effect<
  {
    readonly people: ReadonlyArray<SlackPersonRow>;
    readonly next: SlackPeopleCursor | null;
    readonly matchedUserIds: ReadonlyArray<string>;
  },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    if (input.after === null) {
      yield* inTransaction(drizzle, (tx) =>
        lockSlackOf(tx, member.workspaceId).pipe(Effect.andThen(rematch(tx, member.workspaceId))),
      );
    }
    const query = input.query.replaceAll("\u0000", "").trim();
    const after = input.after;
    const rows = yield* peopleWithMembers(drizzle)
      .where(
        and(
          eq(slackPeople.workspaceId, member.workspaceId),
          eq(slackPeople.deleted, false),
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
      .limit(input.limit + 1)
      .pipe(Effect.mapError(toDatabaseError));
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const matched = yield* drizzle
      .select({ userId: slackPeople.matchedUserId })
      .from(slackPeople)
      .where(
        and(eq(slackPeople.workspaceId, member.workspaceId), isNotNull(slackPeople.matchedUserId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      people: page.map(toPersonRow),
      next:
        rows.length > input.limit && last !== undefined
          ? { sortKey: last.sortKey, id: last.id }
          : null,
      matchedUserIds: matched.flatMap((row) => (row.userId === null ? [] : [row.userId])),
    };
  }).pipe(Effect.withSpan("listSlackPeople"));

/**
 * Matches the workspace's Slack person `personId` to the active member
 * `userId` by hand (`admin`), or says "Not in Zeke" (`userId` `null`,
 * which no email match overrides): an owner or admin only
 * (`canMatchSlackPeople`), by the role locked now. Answers the person as
 * the tab shows them now.
 *
 * {@link SlackPersonMissing} for a person not of this workspace, an app,
 * someone of another company, or an id of another shape;
 * {@link SlackMatchMemberMissing} when `userId` is not an active member;
 * {@link SlackMemberMatched} when that member is matched to another
 * person. Matching a person to the member they are matched to already
 * makes it an admin's match.
 */
export const matchSlackPerson = (
  member: WorkspaceMember,
  input: { readonly personId: string; readonly userId: string | null },
): Effect.Effect<
  SlackPersonRow,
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
        const actor = yield* lockActor(tx, member);
        if (!canMatchSlackPeople(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!uuidShape.test(input.personId)) {
          return yield* new SlackPersonMissing();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [person] = yield* tx
          .select({
            id: slackPeople.id,
            kind: slackPeople.kind,
            isExternal: slackPeople.isExternal,
          })
          .from(slackPeople)
          .where(
            and(
              eq(slackPeople.id, input.personId),
              eq(slackPeople.workspaceId, member.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (person === undefined || person.kind !== "person" || person.isExternal) {
          return yield* new SlackPersonMissing();
        }
        const { userId } = input;
        if (userId === null) {
          yield* tx
            .update(slackPeople)
            .set({
              matchedUserId: null,
              match: "none",
              adminUnmatched: true,
              updatedAt: sql`now()`,
            })
            .where(eq(slackPeople.id, person.id))
            .pipe(Effect.mapError(toDatabaseError));
        } else {
          const [target] = yield* tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, member.workspaceId),
                eq(workspaceMembers.userId, userId),
                activeMember,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (target === undefined) {
            return yield* new SlackMatchMemberMissing();
          }
          const [other] = yield* tx
            .select({ id: slackPeople.id })
            .from(slackPeople)
            .where(
              and(
                eq(slackPeople.matchedUserId, userId),
                eq(slackPeople.workspaceId, member.workspaceId),
                ne(slackPeople.id, person.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (other !== undefined) {
            return yield* new SlackMemberMatched();
          }
          yield* tx
            .update(slackPeople)
            .set({
              matchedUserId: userId,
              match: "admin",
              adminUnmatched: false,
              updatedAt: sql`now()`,
            })
            .where(eq(slackPeople.id, person.id))
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.catchIf(
                (error) => isUniqueViolation(error, "slack_people_matched_user_idx"),
                () => Effect.fail(new SlackMemberMatched()),
              ),
            );
        }
        const [row] = yield* peopleWithMembers(tx)
          .where(eq(slackPeople.id, person.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new SlackPersonMissing();
        }
        return toPersonRow(row);
      }),
    );
  }).pipe(Effect.withSpan("matchSlackPerson"));
