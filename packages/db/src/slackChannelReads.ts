import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  slackAccounts,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelPersonReads,
  slackChannelReads,
  slackChannels,
  slackWorkspaces,
} from "./schema.ts";
import {
  forgetSlackMembershipsOf,
  freshRead,
  isSlackIdShape,
  markPersonReadDue,
  readStartsNow,
  restartChannelsRead,
  type SlackChannelInput,
  SlackChannelsNotConnected,
  unlinkNowPrivateLinks,
  upsertChannels,
} from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Reading a connected Slack workspace's channels from Slack into
 * `slack_channels` and `slack_channel_members` (the server pages Slack's
 * methods), and the read's state (`slack_channel_reads`). What the rows
 * hold, the events between reads and the Channels tab are
 * `slackChannels.ts`.
 *
 * A read is `due` once the workspace connects ({@link markSlackChannelsReadDue}),
 * on Refresh ({@link requestSlackChannelsRefresh}), once a day for every
 * connected workspace ({@link listDueSlackChannelsReads}), and when an
 * event names a channel Zeke does not know. It has two phases:
 *
 * 1. `list`: `conversations.list` with one token, every public channel not
 *    archived (and that person's private ones), with Slack's member count
 *    ({@link saveSlackChannelsListPage}).
 * 2. `members`: `users.conversations` for each connected person in turn,
 *    by Slack user id: every channel they are in, private and archived
 *    ones included. That is both who of them is in which channel and the
 *    private channels nobody else can see ({@link saveSlackChannelsMemberPage}).
 *
 * Someone connecting their own account, or joining a channel Zeke must
 * look at again, makes only their own channels due
 * (`slack_channel_person_reads`, {@link markSlackChannelsPersonReadDue}):
 * `users.conversations` with their token, which shows their private
 * channels and whether each is private now, without reading the list
 * again. A run reads those once no whole read is due
 * ({@link nextSlackChannelsPersonRead}, {@link saveSlackChannelsPersonPage}),
 * so connections arriving one after another during a roll-out never
 * restart a whole read that is under way.
 *
 * What an event said since a page's read started wins over the page
 * (`upsertChannels` in `slackChannels.ts`), and so does a leave: a page
 * never puts a person back in a channel they left after its read started
 * (`slack_channel_departures`). Membership rows carry when a page or a
 * join last saw them (`seen_at`); once a person's pages are read, their
 * rows not seen since that read started go.
 *
 * One run at a time holds the lease ({@link claimSlackChannelsRead}) and
 * saves each page with its place in one transaction, so a run cut short
 * goes on where it stopped; Slack's `Retry-After` pauses it
 * ({@link pauseSlackChannelsRead}). Each read has its own `read_id`,
 * stamped on every row it sees: once a person's channels are read, their
 * membership rows the read did not see go, and at the end
 * ({@link endSlackChannelsRead}) every channel it did not see is `gone`,
 * unless a person's channels could not be read (`skipped`). A read made
 * due afresh while a run holds the lease ends that lease too: the run's
 * next save finds another `read_id` and saves nothing, and the next run
 * starts from the first page.
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows: every step
 * but {@link requestSlackChannelsRefresh} acts for nobody on a workspace id
 * read from a connected `slack_workspaces` row, and saves only while that
 * row is still connected to the lease's Slack team. They answer ids only.
 *
 * A page that finds a linked Slack channel private while its Zeke channel
 * is public unlinks it in the same transaction (`unlinkNowPrivateLinks`
 * in `slackChannels.ts` says why), and says so (`linksChanged`), as it
 * does when it renames a linked channel: the channel list shows both.
 *
 * Lock order: the one list in the header of `slackConnections.ts`. A save
 * takes the workspace's Slack lock, then (a page of one person's channels)
 * their `slack_accounts` row for share, then the `slack_channel_reads` row
 * (and a person read's own row), then `slack_channels` rows,
 * `slack_channel_members` rows and last the `slack_links` rows it unlinks;
 * the end of a read deletes departures before memberships. The lease's
 * one-statement steps (claim, pause, release, skip, the sweep's due reads)
 * take a `slack_channel_reads` row alone.
 */

/** How long after a read finished the hourly sweep reads the channels again. */
const rereadAfterHours = 24;

/**
 * A read of the workspace's channels is due, from the first page: inside
 * the transaction that connects the workspace (`finishSlackConnect`). A run holding
 * the lease loses it here: its next save finds another `read_id` and
 * saves nothing (and gives the lease back), so the next run starts at
 * once instead of waiting for that lease to run out.
 */
export const markSlackChannelsReadDue = restartChannelsRead;

/**
 * A read of one person's own channels is due, from their first page:
 * inside the transaction that connects their own account
 * (`finishSlackConnect`). A whole read under way goes on where it is.
 */
export const markSlackChannelsPersonReadDue = markPersonReadDue;

/**
 * Refresh from Slack: an owner or admin (`canManageSlack`) makes a read of
 * the channels due. A read already under way goes on where it is;
 * otherwise the next one starts from the first page.
 */
export const requestSlackChannelsRefresh = (
  member: WorkspaceMember,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackChannelsNotConnected | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        if (!(yield* isConnected(tx, member.workspaceId))) {
          return yield* new SlackChannelsNotConnected();
        }
        return yield* tx
          .insert(slackChannelReads)
          .values({
            workspaceId: member.workspaceId,
            due: true,
            phase: "list",
            startedAt: readStartsNow,
          })
          .onConflictDoUpdate({
            target: slackChannelReads.workspaceId,
            set: freshRead,
            // A read still under way keeps its place.
            setWhere: sql`not ${slackChannelReads.due}`,
          })
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("requestSlackChannelsRefresh"));

/** Whether the workspace is connected to Slack now. */
const isConnected = (tx: Transaction, workspaceId: string) =>
  tx
    .select({ workspaceId: slackWorkspaces.workspaceId })
    .from(slackWorkspaces)
    .where(
      and(eq(slackWorkspaces.workspaceId, workspaceId), eq(slackWorkspaces.status, "connected")),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );

/** A run's hold on a workspace's read of its channels, and where it starts. */
export interface SlackChannelsLease {
  readonly workspaceId: string;
  readonly leaseId: string;
  /** The connected Slack workspace, read with the lease. */
  readonly teamId: string;
  readonly readId: string;
  /**
   * Whether a whole read is due (`phase` and `cursor` say where it is);
   * otherwise the run reads the people whose own channels are due.
   */
  readonly due: boolean;
  readonly phase: "list" | "members";
  /** The next page of the phase, or `null` for its first. */
  readonly cursor: string | null;
  /**
   * In the `members` phase: the person whose channels are being read
   * (with `cursor`), or the last one done (`cursor` `null`); `null`
   * before the first.
   */
  readonly memberSlackUserId: string | null;
}

/** A whole read, or a person's own channels, is due: the read's row and one primary-key range. */
const readOrPersonDue = sql`(${slackChannelReads.due} or exists (
  select 1 from ${slackChannelPersonReads}
  where ${slackChannelPersonReads.workspaceId} = ${slackChannelReads.workspaceId}))`;

/**
 * Takes the lease of the workspace's read for `seconds`, if a read (or a
 * person's own channels) is due, no other run holds it, Slack's pause is
 * over and the workspace is still connected. One statement. `undefined`
 * otherwise.
 */
export const claimSlackChannelsRead = (input: {
  readonly workspaceId: string;
  readonly seconds: number;
}): Effect.Effect<SlackChannelsLease | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackChannelReads)
      .set({
        leaseId: sql`gen_random_uuid()`,
        leaseUntil: sql`now() + make_interval(secs => ${input.seconds})`,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.workspaceId),
          readOrPersonDue,
          or(isNull(slackChannelReads.leaseUntil), lt(slackChannelReads.leaseUntil, sql`now()`)),
          or(isNull(slackChannelReads.pausedUntil), lte(slackChannelReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .returning({
        leaseId: slackChannelReads.leaseId,
        readId: slackChannelReads.readId,
        due: slackChannelReads.due,
        phase: slackChannelReads.phase,
        cursor: slackChannelReads.cursor,
        memberSlackUserId: slackChannelReads.memberSlackUserId,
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
      readId: row.readId,
      due: row.due,
      phase: row.phase,
      cursor: row.cursor,
      memberSlackUserId: row.memberSlackUserId,
    };
  }).pipe(Effect.withSpan("claimSlackChannelsRead"));

/**
 * Inside a step's transaction: takes the Slack lock and checks that the
 * run still holds its lease and the workspace is still connected to the
 * lease's team, locking the read's row. Answers when the read started
 * (Postgres' text of it, so no precision is lost), or `undefined` when it
 * no longer may save.
 */
const holdsLease = (tx: Transaction, lease: SlackChannelsLease) =>
  Effect.gen(function* () {
    yield* lockSlackOf(tx, lease.workspaceId);
    return yield* leaseStart(tx, lease);
  });

/**
 * {@link holdsLease} for a page of one person's channels: also whether
 * their account is connected, its row held `for share` until the save
 * commits, between the Slack lock and the read's row (accounts come before
 * the read's row in the lock order). The writes that end an account
 * without the Slack lock (`markSlackAccountDead`, `markSlackTokensRevoked`,
 * `markSlackAppUninstalled`, `takeSlackTokensOf`) wait for the save, then
 * delete the memberships it wrote; a save after them finds the account
 * ended and writes none. Answers `undefined` when the run may no longer
 * save.
 */
const holdsLeaseFor = (tx: Transaction, lease: SlackChannelsLease, slackUserId: string) =>
  Effect.gen(function* () {
    yield* lockSlackOf(tx, lease.workspaceId);
    const accounts = yield* tx
      .select({ slackUserId: slackAccounts.slackUserId })
      .from(slackAccounts)
      .where(
        and(
          eq(slackAccounts.workspaceId, lease.workspaceId),
          eq(slackAccounts.slackUserId, slackUserId),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    const startedAt = yield* leaseStart(tx, lease);
    return startedAt === undefined ? undefined : { startedAt, connected: accounts.length > 0 };
  });

/** The read's start, its row locked, while the run holds the lease: {@link holdsLease}. */
const leaseStart = (tx: Transaction, lease: SlackChannelsLease) =>
  Effect.gen(function* () {
    const [held] = yield* tx
      .select({ startedAt: sql<string>`${slackChannelReads.startedAt}::text` })
      .from(slackChannelReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId))
      .where(
        and(
          eq(slackChannelReads.workspaceId, lease.workspaceId),
          eq(slackChannelReads.leaseId, lease.leaseId),
          eq(slackChannelReads.readId, lease.readId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.slackTeamId, lease.teamId),
        ),
      )
      .for("update", { of: slackChannelReads })
      .pipe(Effect.mapError(toDatabaseError));
    return held?.startedAt;
  });

/** What saving a page did. */
export interface SlackChannelsPageSaved {
  /** Whether the run still held its lease, so the page was saved. */
  readonly saved: boolean;
  /**
   * Whether what the channel list says of a link changed: a linked Slack
   * channel renamed, or unlinked because it became private.
   */
  readonly linksChanged: boolean;
}

const notSaved: SlackChannelsPageSaved = { saved: false, linksChanged: false };

/** What saving a page of a person's own channels did. */
export interface SlackChannelsPersonPageSaved extends SlackChannelsPageSaved {
  /**
   * A newer read of them replaced this one: nothing was saved, and the
   * run goes on with {@link nextSlackChannelsPersonRead}, never with this
   * read's next page.
   */
  readonly replaced: boolean;
}

/**
 * Inside a page's save, after its other rows: unlinks the linked channels
 * the page found private ({@link unlinkNowPrivateLinks}), and answers the
 * save.
 */
const savedPage = (
  tx: Transaction,
  workspaceId: string,
  upserted: { readonly linkedRenamed: boolean; readonly linkedPrivate: ReadonlyArray<string> },
) =>
  unlinkNowPrivateLinks(tx, workspaceId, upserted.linkedPrivate).pipe(
    Effect.map((unlinked): SlackChannelsPageSaved => ({
      saved: true,
      linksChanged: upserted.linkedRenamed || unlinked.length > 0,
    })),
  );

/**
 * Saves one page of the `list` phase, in one transaction, while the run
 * holds its lease: the channels, and the next page's cursor. The last
 * page (`nextCursor` `null`) moves the read to the `members` phase.
 */
export const saveSlackChannelsListPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const readStartedAt = yield* holdsLease(tx, lease);
        if (readStartedAt === undefined) {
          return notSaved;
        }
        const upserted = yield* upsertChannels(
          tx,
          lease.workspaceId,
          lease.teamId,
          { readId: lease.readId, readStartedAt },
          input.channels,
        );
        yield* tx
          .update(slackChannelReads)
          .set(
            input.nextCursor === null
              ? { phase: "members", cursor: null, memberSlackUserId: null }
              : { cursor: input.nextCursor },
          )
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return yield* savedPage(tx, lease.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsListPage"));

/**
 * Inside a page's save: the channels, and `slackUserId`'s membership of
 * each, but those they left at or after `readStartedAt`
 * (`slack_channel_departures`: the page may be older than the leave).
 * Their last page (`last`) deletes their rows not seen since the read
 * started. Answers what {@link upsertChannels} did.
 */
const savePersonChannels = (
  tx: Transaction,
  lease: SlackChannelsLease,
  input: {
    readonly slackUserId: string;
    readonly readStartedAt: string;
    readonly channels: ReadonlyArray<SlackChannelInput>;
    readonly last: boolean;
    /** Whether their account is connected, its row held (`holdsLeaseFor`). */
    readonly connected: boolean;
  },
) =>
  Effect.gen(function* () {
    const { slackUserId, readStartedAt } = input;
    const upserted = yield* upsertChannels(
      tx,
      lease.workspaceId,
      lease.teamId,
      { readId: lease.readId, readStartedAt },
      input.channels,
    );
    const left =
      upserted.written.length === 0
        ? []
        : yield* tx
            .select({ slackChannelId: slackChannelDepartures.slackChannelId })
            .from(slackChannelDepartures)
            .where(
              and(
                eq(slackChannelDepartures.workspaceId, lease.workspaceId),
                inArray(slackChannelDepartures.slackChannelId, [...upserted.written]),
                eq(slackChannelDepartures.slackUserId, slackUserId),
                sql`${slackChannelDepartures.leftAt} >= ${readStartedAt}::timestamptz`,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const leftIds = new Set(left.map((row) => row.slackChannelId));
    const stillIn = upserted.written.filter((slackChannelId) => !leftIds.has(slackChannelId));
    // Only while their account is connected: the writes that end one delete
    // its rows without the Slack lock (`forgetSlackMembershipsOf`), and a
    // page fetched before must not put them back.
    if (input.connected && stillIn.length > 0) {
      yield* tx
        .insert(slackChannelMembers)
        .values(
          stillIn.map((slackChannelId) => ({
            workspaceId: lease.workspaceId,
            slackChannelId,
            slackUserId,
            seenAt: sql`now()`,
          })),
        )
        .onConflictDoUpdate({
          target: [
            slackChannelMembers.workspaceId,
            slackChannelMembers.slackChannelId,
            slackChannelMembers.slackUserId,
          ],
          set: { seenAt: sql`now()` },
        })
        .pipe(Effect.mapError(toDatabaseError));
    }
    if (input.last) {
      yield* tx
        .delete(slackChannelMembers)
        .where(
          and(
            eq(slackChannelMembers.workspaceId, lease.workspaceId),
            eq(slackChannelMembers.slackUserId, slackUserId),
            sql`${slackChannelMembers.seenAt} < ${readStartedAt}::timestamptz`,
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    return upserted;
  });

/**
 * Saves one page of `slackUserId`'s channels in the `members` phase, in
 * one transaction, while the run holds its lease: the channels, that
 * person's membership of each (never of one they left since the read
 * started), and the next page's cursor. Their last page (`nextCursor`
 * `null`) deletes their membership rows not seen since the read started,
 * and marks them done.
 */
export const saveSlackChannelsMemberPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserId: string;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease, slackUserId } = input;
    if (!isSlackIdShape(slackUserId)) {
      return notSaved;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const held = yield* holdsLeaseFor(tx, lease, slackUserId);
        if (held === undefined) {
          return notSaved;
        }
        const upserted = yield* savePersonChannels(tx, lease, {
          slackUserId,
          readStartedAt: held.startedAt,
          channels: input.channels,
          last: input.nextCursor === null,
          connected: held.connected,
        });
        yield* tx
          .update(slackChannelReads)
          .set({ memberSlackUserId: slackUserId, cursor: input.nextCursor })
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return yield* savedPage(tx, lease.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsMemberPage"));

/** A person whose own channels are due, and where their read stands. */
export interface SlackChannelsPersonRead {
  readonly slackUserId: string;
  /** Their next page, or `null` for the first. */
  readonly cursor: string | null;
  /** When this read of them started (Postgres' text): a newer one replaces it. */
  readonly startedAt: string;
}

/**
 * The next person whose own channels are due, by Slack user id, among
 * `slackUserIds` (the people with a token now), or `undefined` when none
 * is. The people due who have no token now are dropped: nothing can read
 * them. One primary-key range, and one delete when some have no token.
 */
export const nextSlackChannelsPersonRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserIds: ReadonlyArray<string>;
}): Effect.Effect<SlackChannelsPersonRead | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        slackUserId: slackChannelPersonReads.slackUserId,
        cursor: slackChannelPersonReads.cursor,
        startedAt: sql<string>`${slackChannelPersonReads.startedAt}::text`,
      })
      .from(slackChannelPersonReads)
      .where(eq(slackChannelPersonReads.workspaceId, input.lease.workspaceId))
      .orderBy(asc(slackChannelPersonReads.slackUserId))
      .pipe(Effect.mapError(toDatabaseError));
    const withToken = new Set(input.slackUserIds);
    const unreadable = rows.filter((row) => !withToken.has(row.slackUserId));
    if (unreadable.length > 0) {
      yield* drizzle
        .delete(slackChannelPersonReads)
        .where(
          and(
            eq(slackChannelPersonReads.workspaceId, input.lease.workspaceId),
            inArray(
              slackChannelPersonReads.slackUserId,
              unreadable.map((row) => row.slackUserId),
            ),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    return rows.find((row) => withToken.has(row.slackUserId));
  }).pipe(Effect.withSpan("nextSlackChannelsPersonRead"));

/**
 * Saves one page of a person's own channels read on their own
 * ({@link nextSlackChannelsPersonRead}), in one transaction, while the run
 * holds its lease and that read of them is still the one due (a newer one
 * started since saves nothing here): the channels, their membership of
 * each, and their next page's cursor. Their last page (`nextCursor`
 * `null`) deletes their membership rows not seen since their read started,
 * and they are no longer due, unless they were made due again meanwhile
 * (`due_again`), when a fresh read of them starts. Pages are judged by
 * when their read started, as a whole read's are. A read of them that a
 * newer one replaced saves nothing and says so (`replaced`).
 */
export const saveSlackChannelsPersonPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly person: SlackChannelsPersonRead;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<SlackChannelsPersonPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease, person } = input;
    if (!isSlackIdShape(person.slackUserId)) {
      return { ...notSaved, replaced: false };
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const held = yield* holdsLeaseFor(tx, lease, person.slackUserId);
        if (held === undefined) {
          return { ...notSaved, replaced: false };
        }
        const ofPerson = and(
          eq(slackChannelPersonReads.workspaceId, lease.workspaceId),
          eq(slackChannelPersonReads.slackUserId, person.slackUserId),
          sql`${slackChannelPersonReads.startedAt} = ${person.startedAt}::timestamptz`,
        );
        const [current] = yield* tx
          .select({ dueAgain: slackChannelPersonReads.dueAgain })
          .from(slackChannelPersonReads)
          .where(ofPerson)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (current === undefined) {
          // A newer read of them replaced this one: its pages count, not these.
          return { saved: true, linksChanged: false, replaced: true };
        }
        const upserted = yield* savePersonChannels(tx, lease, {
          slackUserId: person.slackUserId,
          readStartedAt: person.startedAt,
          channels: input.channels,
          last: input.nextCursor === null,
          connected: held.connected,
        });
        yield* (
          input.nextCursor !== null
            ? tx.update(slackChannelPersonReads).set({ cursor: input.nextCursor }).where(ofPerson)
            : current.dueAgain
              ? // Made due again meanwhile: a fresh read of them, from their first page.
                tx
                  .update(slackChannelPersonReads)
                  .set({ cursor: null, startedAt: readStartsNow, dueAgain: false })
                  .where(ofPerson)
              : tx.delete(slackChannelPersonReads).where(ofPerson)
        ).pipe(Effect.mapError(toDatabaseError));
        const saved = yield* savedPage(tx, lease.workspaceId, upserted);
        return { ...saved, replaced: false };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsPersonPage"));

/**
 * A person's own channels could not be read (a scope they did not grant,
 * a dead token): they are no longer due. One statement on their row,
 * only while that read of them is still the one due.
 */
export const dropSlackChannelsPersonRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly person: SlackChannelsPersonRead;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackChannelPersonReads)
      .where(
        and(
          eq(slackChannelPersonReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelPersonReads.slackUserId, input.person.slackUserId),
          sql`${slackChannelPersonReads.startedAt} = ${input.person.startedAt}::timestamptz`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("dropSlackChannelsPersonRead"));

/**
 * `slackUserId`'s channels could not be read (a scope they did not grant,
 * a token that does not decrypt): they count as done, and the read marks
 * nothing gone at its end. One statement, under the lease.
 */
export const skipSlackChannelsMember = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set({ memberSlackUserId: input.slackUserId, cursor: null, skipped: true })
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("skipSlackChannelsMember"));

/**
 * Ends the read, in one transaction, while the run holds its lease:
 * unless a person was skipped, every channel of the team the read did not
 * see turns `gone`, and those it saw stop being so; departures old enough
 * to matter no more go, then membership rows of people who are not
 * connected now. The read is no longer due, and the lease is given back.
 * Answers whether it ended. Lock order: the read's row, the channel rows,
 * the departures, the memberships.
 */
export const endSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if ((yield* holdsLease(tx, lease)) === undefined) {
          return false;
        }
        const [read] = yield* tx
          .select({ skipped: slackChannelReads.skipped })
          .from(slackChannelReads)
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (read?.skipped !== true) {
          yield* tx
            .update(slackChannels)
            .set({
              gone: sql`${slackChannels.readId} is distinct from ${lease.readId}::uuid`,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                eq(slackChannels.workspaceId, lease.workspaceId),
                eq(slackChannels.slackTeamId, lease.teamId),
                sql`${slackChannels.gone} = (${slackChannels.readId} is not distinct from ${lease.readId}::uuid)`,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        // A leave a day old, and older than every person read under way, is
        // older than any page or late join still to come. Departures before
        // memberships (the lock order).
        yield* tx
          .delete(slackChannelDepartures)
          .where(
            and(
              eq(slackChannelDepartures.workspaceId, lease.workspaceId),
              sql`${slackChannelDepartures.leftAt} < least(now() - interval '1 day', (
                select min(${slackChannelPersonReads.startedAt}) from ${slackChannelPersonReads}
                where ${slackChannelPersonReads.workspaceId} = ${lease.workspaceId}))`,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* forgetSlackMembershipsOf(tx, lease.workspaceId, "all");
        yield* tx
          .update(slackChannelReads)
          .set({
            due: false,
            cursor: null,
            memberSlackUserId: null,
            completedAt: sql`now()`,
            leaseId: null,
            leaseUntil: null,
            pausedUntil: null,
          })
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return true;
      }),
    );
  }).pipe(Effect.withSpan("endSlackChannelsRead"));

/**
 * Slack's rate limit: the read waits `seconds` (Slack's `Retry-After`)
 * and gives its lease back, for the sweep or the next trigger to go on.
 */
export const pauseSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly seconds: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set({
        pausedUntil: sql`now() + make_interval(secs => ${input.seconds})`,
        leaseId: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackChannelsRead"));

/**
 * Gives the lease back: the run's budget ran out, or Slack could not be
 * reached (the read stays due), or no token can list the channels
 * (`stillDue` false: it waits for the next connect or Refresh).
 */
export const releaseSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly stillDue: boolean;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set(
        input.stillDue
          ? { leaseId: null, leaseUntil: null }
          : { leaseId: null, leaseUntil: null, due: false, cursor: null },
      )
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackChannelsRead"));

/**
 * For the hourly sweep: first makes a read due, from the first page, for
 * connected workspaces whose last read finished more than a day ago (or
 * never ran), then answers the workspaces whose read is due and free to
 * take now, at most `limit` of each. `onlyWorkspaceIds` keeps the answer
 * to those workspaces: tests share one Postgres, and one test's sweep must
 * not read another's channels with its own stand-in for Slack.
 */
export const listDueSlackChannelsReads = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${slackChannelReads} (workspace_id, due, phase, started_at)
          select ${slackWorkspaces.workspaceId}, true, 'list', ${readStartsNow}
          from ${slackWorkspaces}
          left join ${slackChannelReads} on ${slackChannelReads.workspaceId} = ${slackWorkspaces.workspaceId}
          where ${slackWorkspaces.status} = 'connected'
            and (${slackChannelReads.workspaceId} is null or (
              not ${slackChannelReads.due}
              and (${slackChannelReads.completedAt} is null
                or ${slackChannelReads.completedAt} < now() - make_interval(hours => ${rereadAfterHours}))
            ))
          limit ${input.limit}
          on conflict (workspace_id) do update
            set due = true, read_id = gen_random_uuid(), phase = 'list', cursor = null,
              member_slack_user_id = null, skipped = false, started_at = ${readStartsNow}
            -- A read made due since the select keeps its place.
            where not ${slackChannelReads.due}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .select({ workspaceId: slackChannelReads.workspaceId })
      .from(slackChannelReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId))
      .where(
        and(
          readOrPersonDue,
          or(isNull(slackChannelReads.leaseUntil), lt(slackChannelReads.leaseUntil, sql`now()`)),
          or(isNull(slackChannelReads.pausedUntil), lte(slackChannelReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.status, "connected"),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackChannelReads.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackChannelReads.startedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listDueSlackChannelsReads"));

/**
 * Before the server asks Slack about one channel a signed `channel_created`
 * event named (`conversations.info`): the Zeke workspace connected to the
 * event's team (the ids are only lookup keys), Postgres' clock now, which
 * {@link saveSlackChannelSeen} takes as when its "page" was read, and
 * whether the channel is known with its date already. One statement
 * through the connected team's unique index and the channel's key.
 * `undefined` for no workspace connected to that team.
 */
export const startSlackChannelSeen = (input: {
  readonly teamId: string;
  readonly slackChannelId: string;
}): Effect.Effect<
  | {
      readonly workspaceId: string;
      readonly startedAt: string;
      /** Zeke holds the channel with Slack's `created` already: nothing to ask. */
      readonly known: boolean;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(input.teamId) || !isSlackIdShape(input.slackChannelId)) {
      return undefined;
    }
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        workspaceId: slackWorkspaces.workspaceId,
        startedAt: sql<string>`clock_timestamp()::text`,
        known: sql<boolean>`exists (select 1 from ${slackChannels}
          where ${slackChannels.workspaceId} = ${slackWorkspaces.workspaceId}
            and ${slackChannels.slackChannelId} = ${input.slackChannelId}
            and ${slackChannels.slackCreatedAt} is not null)`,
      })
      .from(slackWorkspaces)
      .where(
        and(eq(slackWorkspaces.slackTeamId, input.teamId), eq(slackWorkspaces.status, "connected")),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("startSlackChannelSeen"));

/**
 * Saves one channel as `conversations.info` answered it, after a signed
 * `channel_created` event (the server asked from {@link startSlackChannelSeen}
 * on), as a page of a read that started at `startedAt` would: what an event
 * said since then wins ({@link upsertChannels}). Only Slack's answer makes a
 * row public, never the event. The row is stamped with the workspace's
 * read now, so a read under way, which listed its pages before the channel
 * existed, does not mark it gone at its end. In one transaction under the
 * Slack lock, only while the workspace is still connected to the same
 * team; a linked channel the answer says is private loses its public link
 * ({@link unlinkNowPrivateLinks}). Lock order: the Slack lock, the asking
 * person's account (shared), the channel, the membership, the links. Acts
 * for nobody, on our own rows.
 */
export const saveSlackChannelSeen = (input: {
  readonly workspaceId: string;
  readonly teamId: string;
  readonly startedAt: string;
  readonly channel: SlackChannelInput;
  /**
   * The Slack user whose token asked, when Slack said they are in it:
   * written as a page of their channels would, only while their account
   * is connected (its row held), and never over a leave noted at or after
   * `startedAt`.
   */
  readonly memberSlackUserId?: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !isSlackIdShape(input.teamId)) {
      return notSaved;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        const member = input.memberSlackUserId ?? null;
        const accounts =
          member === null || !isSlackIdShape(member)
            ? []
            : yield* tx
                .select({ slackUserId: slackAccounts.slackUserId })
                .from(slackAccounts)
                .where(
                  and(
                    eq(slackAccounts.workspaceId, input.workspaceId),
                    eq(slackAccounts.slackUserId, member),
                    eq(slackAccounts.status, "connected"),
                  ),
                )
                .for("share")
                .pipe(Effect.mapError(toDatabaseError));
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, input.workspaceId),
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return notSaved;
        }
        const [read] = yield* tx
          .select({ readId: slackChannelReads.readId })
          .from(slackChannelReads)
          .where(eq(slackChannelReads.workspaceId, input.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        const upserted = yield* upsertChannels(
          tx,
          input.workspaceId,
          input.teamId,
          { readId: read?.readId ?? crypto.randomUUID(), readStartedAt: input.startedAt },
          [input.channel],
        );
        const joined = accounts[0]?.slackUserId;
        if (joined !== undefined && upserted.written.includes(input.channel.slackChannelId)) {
          // Departures before memberships (the lock order): a leave noted
          // since the question went out wins.
          yield* tx
            .execute(
              sql`insert into ${slackChannelMembers} (workspace_id, slack_channel_id, slack_user_id, seen_at)
                select ${input.workspaceId}::uuid, ${input.channel.slackChannelId}, ${joined}, now()
                where not exists (select 1 from ${slackChannelDepartures}
                  where ${slackChannelDepartures.workspaceId} = ${input.workspaceId}::uuid
                    and ${slackChannelDepartures.slackChannelId} = ${input.channel.slackChannelId}
                    and ${slackChannelDepartures.slackUserId} = ${joined}
                    and ${slackChannelDepartures.leftAt} >= ${input.startedAt}::timestamptz)
                on conflict do nothing`,
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return yield* savedPage(tx, input.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelSeen"));
