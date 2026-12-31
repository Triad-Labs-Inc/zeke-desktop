// For tests only: `@zeke/db/testing`. Never import this from `apps/server/src`
// or `apps/desktop`; a lint rule refuses it in the server's source, and the
// desktop app is covered because it cannot depend on `@zeke/db` at all.
//
// These functions write what no shipped operation writes: they delete
// workspaces, add members with any role (and a guest end date in the past),
// expire invite links and Slack connection attempts, delete a workspace's general channel or a member's
// notes, take away someone's reach of a conversation, and fill a channel
// with many messages at once. Tests use
// them to set up cases and to remove what they created. They still go
// through the package, so the tables stay private.

import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import { isAlwaysInGeneral } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { tsMicros } from "./historyBand.ts";
import type { DeletedMessage, MessageDeleteOutcome } from "./messageDeletes.ts";
import {
  agentCreatedDocs,
  docAgentRunCalls,
  channelMembers,
  channels,
  messageDrafts,
  messageFiles,
  messageMentions,
  messages,
  pushDevices,
  savedItems,
  slackAccounts,
  slackChannelReads,
  slackChannels,
  slackFiles,
  slackHistoryCopies,
  slackHistoryHolds,
  slackInbox,
  slackMessages,
  slackLinks,
  slackOAuthAttempts,
  slackOutbound,
  slackPauses,
  slackPeople,
  slackReactions,
  slackPeopleReads,
  slackReadMarks,
  slackTokensToRevoke,
  users,
  type WorkspaceRole,
  workspaceInvites,
  workspaceMembers,
  workspaces,
  workspaceStorage,
  messageReactions,
  customEmoji,
  docImages,
  slackEmojiImports,
  spacePublishes,
} from "./schema.ts";
import { maxSlackHistoryHolds } from "./slack/slackHistory.ts";
import { lockSlackOf } from "./slack/slackLock.ts";
import { addToGeneralChannel, peopleKey, restoreConversations } from "./workspaces.ts";

export { setChannelArchivedForTests } from "./channelTesting.ts";
export { makeScopedAuthDatabaseForTests } from "./scopedAuthTestDatabase.ts";
export { makeScopedDatabaseForTests } from "./scopedTestDatabase.ts";
export {
  refuseDevelopmentDatabase,
  testDatabase,
  testDatabaseUrl,
  testDatabaseUrlFor,
} from "./localTestDatabase.ts";
export {
  addSpentOAuthTokenForTests,
  ageOAuthClientForTests,
  readOAuthClientForTests,
  readOAuthTokenHashesForTests,
} from "./oauthClients.ts";
export { connectAgentForTests } from "./agentConnections.ts";
export { prepareTestDatabase } from "./prepareTestDatabase.ts";
export { readLinkPreviewPagesForTests, setLinkPreviewPageForTests } from "./linkPreviews.ts";
export {
  ageLinkPreviewUserReadsForTests,
  hasLinkPreviewUserReadsForTests,
} from "./linkPreviewUserReads.ts";

/**
 * For the bulk inserts below: a `latest` CTE of one row, read once per
 * statement, with the channel's latest `sequence` and the `first_position`
 * the insert's first row takes; its `n`th row (from 1) takes
 * `latest.sequence + n` and `latest.first_position + 2 * (n - 1)`. The
 * position mirrors `livePositionSql` in `messagePositions.ts` (the next odd
 * position after the channel's largest, clamped to the clock), for many
 * rows at once and by Postgres' clock.
 *
 * Read once, never per row: a subquery per inserted row ran a scan of
 * `messages` for each of them, a whole-table scan whenever the shared test
 * database's statistics said `messages` was small, so seeding 10,000 rows
 * took 0.2 s alone and up to 40 s beside the other files' tests (issue #41).
 * `materialized` keeps Postgres from evaluating it again per row.
 */
const latestForTests = (channelId: string) =>
  sql`latest as materialized (
      select
        (select coalesce(max(sequence), 0) from ${messages}
          where channel_id = ${channelId}::uuid) as sequence,
        greatest(
          2 * (extract(epoch from clock_timestamp()) * 1000000)::bigint + 1,
          top.m + 2 - mod(top.m + 1, 2)) as first_position
      from (select coalesce(max(position), 0) as m from ${messages}
          where channel_id = ${channelId}::uuid) as top
    )`;

/**
 * A Slack `ts` in microseconds (`tsMicros`), for tests that check copied
 * positions; throws on one not of Slack's shape. For tests only.
 */
export const slackTsMicrosForTests = (ts: string) => {
  const micros = tsMicros(ts);
  if (micros === undefined) {
    throw new Error(`Not a Slack ts: ${ts}`);
  }
  return micros;
};

/**
 * The rows' sequences ordered by their positions: equal to their sequences
 * in sequence order wherever position order is sequence order. For tests
 * only.
 */
export const sequencesByPositionForTests = (
  rows: ReadonlyArray<{ readonly sequence: number; readonly position: number }>,
) => rows.toSorted((left, right) => left.position - right.position).map((row) => row.sequence);

/**
 * Deletes every workspace `userId` created or is a member of, with all of
 * their members and files. For tests only.
 *
 * Each deleted message runs the parent foreign key's cascade, one query per
 * row, planned from the statistics of `messages`. A test writes a channel
 * of thousands of entries and deletes it within seconds, before
 * autoanalyze has seen it, and statistics that think the channel tiny make
 * that query scan the whole channel for every row: minutes at the history
 * copy limit. Analyzing first keeps the clean-up linear. Only a clean-up
 * with a long channel analyzes, since most tests have none and concurrent
 * analyzes of one table wait for each other.
 */
export const deleteWorkspacesOfUserForTests = (
  userId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const memberOf = drizzle
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId));
    const ofUser = or(eq(workspaces.createdBy, userId), inArray(workspaces.id, memberOf));
    const workspaceIds = drizzle.select({ id: workspaces.id }).from(workspaces).where(ofUser);
    // Each channel's latest sequence, read from the end of its index.
    const longChannels = yield* drizzle
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          inArray(channels.workspaceId, workspaceIds),
          sql`(select max(${messages.sequence}) from ${messages} where ${messages.channelId} = ${channels.id}) > ${longChannelForCleanUp}`,
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (longChannels.length > 0) {
      yield* analyzeMessages;
    }
    // A sent file's foreign key refuses its message's deletion (shipped code
    // must remove files first), and an unsent upload has no key to cascade
    // through: a test's files go first. Their bytes were in a test's store.
    yield* drizzle
      .delete(messageFiles)
      .where(inArray(messageFiles.workspaceId, workspaceIds))
      .pipe(Effect.mapError(toDatabaseError));
    // Custom emoji have no key to their workspace either (shipped code must
    // remove their bytes first); a test's bytes were in a test's store.
    yield* drizzle
      .delete(customEmoji)
      .where(inArray(customEmoji.workspaceId, workspaceIds))
      .pipe(Effect.mapError(toDatabaseError));
    // Doc images have no key to their workspace either; a test's bytes were
    // in a test's store.
    yield* drizzle
      .delete(docImages)
      .where(inArray(docImages.workspaceId, workspaceIds))
      .pipe(Effect.mapError(toDatabaseError));
    // Queued Slack tokens have no foreign key to cascade through (they
    // outlive their rows on purpose); a test's go with its workspaces.
    yield* drizzle
      .delete(slackTokensToRevoke)
      .where(inArray(slackTokensToRevoke.workspaceId, workspaceIds))
      .pipe(Effect.mapError(toDatabaseError));
    yield* drizzle.delete(workspaces).where(ofUser).pipe(Effect.mapError(toDatabaseError));
  });

/** Entries past which a channel's deletion needs fresh statistics. */
const longChannelForCleanUp = 1_000;

/** `userId`'s push devices, seen most recently first: the routes answer no list. */
export const pushDevicesForTests = (userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: pushDevices.id,
        platform: pushDevices.platform,
        token: pushDevices.token,
        environment: pushDevices.environment,
        bundleId: pushDevices.bundleId,
      })
      .from(pushDevices)
      .where(eq(pushDevices.userId, userId))
      .orderBy(sql`${pushDevices.lastSeenAt} desc`, sql`${pushDevices.id} desc`)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Adds `userId` to a workspace with `role`, and for a guest an optional
 * `accessEndsAt`, which may be in the past. Like an invite, it puts an
 * owner, admin or member in the workspace's "general" channel too, and
 * gives everyone their notes, so a test starts from what shipped code
 * guarantees. For tests only: shipped code adds members only through an
 * invite.
 */
export const addWorkspaceMemberForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly accessEndsAt?: Date;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.insert(workspaceMembers).values(input).pipe(Effect.mapError(toDatabaseError));
        if (isAlwaysInGeneral(input.role)) {
          yield* addToGeneralChannel(tx, input.workspaceId, input.userId);
        }
        yield* restoreConversations(tx, input.workspaceId, input.userId);
      }),
    );
  });

/**
 * Deletes a workspace's "general" channel and who is in it, as a workspace
 * made before channels existed had none. For tests of the backfill
 * migration only: shipped code never deletes a channel.
 */
export const deleteGeneralChannelForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(channels)
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.isGeneral, true)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves the expiry of every invite link of a workspace into the past. For
 * tests only: links expire on their own `inviteLifetimeDays` after they
 * are created.
 */
export const expireWorkspaceInvitesForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceInvites)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(workspaceInvites.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Deletes a member's notes, as a member who joined before conversations
 * existed had none. For tests of the backfill migration only: shipped code
 * never deletes a conversation.
 */
export const deleteNotesForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(channels)
      .where(
        and(
          eq(channels.workspaceId, input.workspaceId),
          eq(channels.peopleKey, peopleKey([input.userId])),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Deletes `userId`'s `channel_members` row of a conversation while they
 * stay an active member, a state no shipped write leaves behind (leaving
 * the workspace deletes it, rejoining puts it back). For tests of the
 * writes that mend it (`restoreReach` in `conversations.ts`) only.
 */
export const removeConversationReachForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, input.workspaceId),
          eq(channelMembers.channelId, input.channelId),
          eq(channelMembers.userId, input.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Appends `count` messages by `authorUserId` to a channel in one statement,
 * numbered after its latest one; with `parentMessageId`, as plain replies
 * in that message's thread, counted on it as `sendMessage` would. For
 * tests that need a long history (the copy limit of a conversation's
 * history, a channel whose newest rows are all replies) only: shipped code
 * sends one message at a time.
 */
export const insertMessagesForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly authorUserId: string;
  readonly count: number;
  readonly parentMessageId?: string;
  /** Marks them as the Slack history copy's rows (`copied_from_slack`). */
  readonly copiedFromSlack?: boolean;
  /** Backdates `created_at` on insert instead of running a second full-channel UPDATE. */
  readonly ageDays?: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const parentMessageId = input.parentMessageId ?? null;
    const copiedFromSlack = input.copiedFromSlack ?? false;
    const createdAt =
      input.ageDays === undefined
        ? sql`now()`
        : sql`now() - make_interval(days => ${input.ageDays})`;
    yield* drizzle
      .execute(
        sql`with ${latestForTests(input.channelId)}
          insert into ${messages} (workspace_id, channel_id, sequence, author_user_id, client_message_id, text, parent_message_id, copied_from_slack, position, created_at)
          select ${input.workspaceId}::uuid, ${input.channelId}::uuid, latest.sequence + n,
            ${input.authorUserId}, gen_random_uuid(), 'Message ' || n, ${parentMessageId}::uuid,
            ${copiedFromSlack}::boolean, latest.first_position + 2 * (n - 1), ${createdAt}
          from generate_series(1, ${input.count}::int) as n, latest`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (parentMessageId === null) {
      return;
    }
    yield* drizzle
      .execute(
        sql`update ${messages} as parent
          set reply_count = parent.reply_count + ${input.count}::int,
            last_reply_at = newest.created_at, last_reply_sequence = newest.sequence,
            recent_replier_ids = (array_prepend(${input.authorUserId}::text,
              array_remove(parent.recent_replier_ids, ${input.authorUserId}::text)))[1:${sql.raw(String(maxRecentRepliers))}]
          from (select created_at, sequence from ${messages}
              where channel_id = ${input.channelId}::uuid
              order by sequence desc limit 1) as newest
          where parent.id = ${parentMessageId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves messages' `created_at` back by `days`, as if they were written
 * that long ago, so a test can run the retention sweep on them: the
 * messages `messageIds` names, or every message of `channelId`. For tests
 * only.
 */
export const ageMessagesForTests = (
  input:
    | { readonly days: number; readonly messageIds: ReadonlyArray<string> }
    | { readonly days: number; readonly channelId: string },
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const which =
      "messageIds" in input
        ? inArray(messages.id, [...input.messageIds])
        : eq(messages.channelId, input.channelId);
    yield* drizzle
      .update(messages)
      .set({ createdAt: sql`now() - make_interval(days => ${input.days})` })
      .where(which)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves the clocks of message files back, as if they were started
 * `startedHoursAgo` hours ago, or began their removal
 * `removingMinutesAgo` minutes ago, so a test can run the sweep on them.
 * For tests only.
 */
export const ageMessageFilesForTests = (input: {
  readonly fileIds: ReadonlyArray<string>;
  readonly startedHoursAgo?: number;
  readonly removingMinutesAgo?: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (input.startedHoursAgo === undefined && input.removingMinutesAgo === undefined) {
      return yield* Effect.die(new Error("Say which clock to move back."));
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .update(messageFiles)
      .set({
        ...(input.startedHoursAgo === undefined
          ? {}
          : { createdAt: sql`now() - make_interval(hours => ${input.startedHoursAgo})` }),
        ...(input.removingMinutesAgo === undefined
          ? {}
          : { removingAt: sql`now() - make_interval(mins => ${input.removingMinutesAgo})` }),
      })
      .where(inArray(messageFiles.id, [...input.fileIds]))
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
  });

/**
 * Moves back the clocks of the doc images `imageIds`: as if added
 * `createdMinutesAgo` minutes ago, or marked removing `removingMinutesAgo`
 * minutes ago, so a test can run the sweep on them. For tests only.
 */
export const ageDocImagesForTests = (input: {
  readonly imageIds: ReadonlyArray<string>;
  readonly createdMinutesAgo?: number;
  readonly removingMinutesAgo?: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (input.createdMinutesAgo === undefined && input.removingMinutesAgo === undefined) {
      return yield* Effect.die(new Error("Say which clock to move back."));
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .update(docImages)
      .set({
        ...(input.createdMinutesAgo === undefined
          ? {}
          : { createdAt: sql`now() - make_interval(mins => ${input.createdMinutesAgo})` }),
        ...(input.removingMinutesAgo === undefined
          ? {}
          : {
              removingAt: sql`case when ${docImages.removingAt} is null then null else now() - make_interval(mins => ${input.removingMinutesAgo}) end`,
            }),
      })
      .where(inArray(docImages.id, [...input.imageIds]))
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
  });

/**
 * Moves the start of the Space publishes of `docIds` back by `hoursAgo`
 * hours, so a test can sweep them as abandoned. For tests only.
 */
export const ageSpacePublishesForTests = (input: {
  readonly docIds: ReadonlyArray<string>;
  readonly hoursAgo: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .update(spacePublishes)
      .set({ createdAt: sql`now() - make_interval(hours => ${input.hoursAgo})` })
      .where(inArray(spacePublishes.docId, [...input.docIds]))
      .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
  });

/**
 * Workspace `workspaceId`'s storage total as the triggers keep it, `null`
 * when it has no row. For tests only.
 */
export const workspaceStorageForTests = (
  workspaceId: string,
): Effect.Effect<number | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ usedBytes: workspaceStorage.usedBytes })
      .from(workspaceStorage)
      .where(eq(workspaceStorage.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.usedBytes ?? null;
  });

/**
 * Sets workspace `workspaceId`'s storage total to `usedBytes`, as if its
 * files held that much, so a test can fill the pool without storing
 * 50 GB of rows. The triggers go on counting from there. For tests only.
 */
export const setWorkspaceStorageForTests = (
  workspaceId: string,
  usedBytes: number,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(workspaceStorage)
      .values({ workspaceId, usedBytes })
      .onConflictDoUpdate({ target: workspaceStorage.workspaceId, set: { usedBytes } })
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Inserts `count` rows of unsent uploads by `userId` in the channel,
 * started three hours ago: `removing` for two hours (a backlog for the
 * sweep to drain), or still `uploading` with `uploading: true` (rows for
 * a plan test). Answers their ids. For tests only.
 */
export const insertRemovingFilesForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly count: number;
  readonly uploading?: boolean;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .insert(messageFiles)
      .values(
        Array.from({ length: input.count }, () => ({
          workspaceId: input.workspaceId,
          channelId: input.channelId,
          uploaderUserId: input.userId,
          name: "backlog",
          size: 1,
          status: input.uploading === true ? ("uploading" as const) : ("removing" as const),
          createdAt: sql`now() - interval '3 hours'`,
          removingAt: input.uploading === true ? null : sql`now() - interval '2 hours'`,
        })),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  });

/** The status of each message file that still has a row, by id. For tests only. */
export const messageFileStatusesForTests = (
  fileIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: messageFiles.id, status: messageFiles.status })
      .from(messageFiles)
      .where(inArray(messageFiles.id, [...fileIds]))
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.id, row.status]));
  });

/**
 * Deletes message `messageId` as a Worker from before files did, after a
 * rollback: the row only, leaving its `file_count` and its files `ready`,
 * so a test can run the sweep's rollback step on it. For tests only.
 */
export const deleteMessageAsBeforeFilesForTests = (
  messageId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messages)
      .set({ text: "", mentions: null, deletedAt: sql`now()` })
      .where(eq(messages.id, messageId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves both expiries of every Slack connection attempt of a workspace
 * into the past. For tests only: attempts expire on their own
 * `slackAttemptLifetimeMinutes` after each step.
 */
export const expireSlackConnectAttemptsForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOAuthAttempts)
      .set({
        expiresAt: sql`now() - interval '1 second'`,
        finishExpiresAt: sql`case when ${slackOAuthAttempts.finishCodeHash} is null then null else now() - interval '1 second' end`,
      })
      .where(eq(slackOAuthAttempts.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Makes every Slack token queued for revocation from a workspace's rows due
 * now. For tests only: a claim or a retry puts its row off on purpose.
 */
export const makeSlackRevokesDueForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackTokensToRevoke)
      .set({ nextTryAt: sql`now() - interval '1 second'` })
      .where(eq(slackTokensToRevoke.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Ends the pause Slack's `Retry-After` put on a workspace's read of its
 * people, and any lease on it, so the next run takes the read at once.
 * For tests only: a pause ends on its own when its time is up.
 */
export const endSlackPeopleReadPauseForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set({ pausedUntil: null, leaseId: null, leaseUntil: null })
      .where(eq(slackPeopleReads.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Forgets when the People tab last worked the workspace's matches out
 * again, so its next first page does it at once. For tests only: the
 * minute ends on its own.
 */
export const allowSlackRematchForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set({ rematchedAt: null })
      .where(eq(slackPeopleReads.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Ends the pauses Slack's `Retry-After` put on a workspace's read of its
 * channels and on its boundary reads, and any lease on the read, so the
 * next run takes the read at once.
 * For tests only: a pause ends on its own when its time is up.
 */
export const endSlackChannelsReadPauseForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set({ pausedUntil: null, boundaryPausedUntil: null, leaseId: null, leaseUntil: null })
      .where(eq(slackChannelReads.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Whether a run holds the lease of a workspace's read of its channels, and
 * whether the read is due. For tests only: nothing in the server asks.
 */
export const slackChannelsReadStateForTests = (
  workspaceId: string,
): Effect.Effect<
  { readonly leased: boolean; readonly due: boolean } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ leaseId: slackChannelReads.leaseId, due: slackChannelReads.due })
      .from(slackChannelReads)
      .where(eq(slackChannelReads.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? undefined : { leased: row.leaseId !== null, due: row.due };
  });

/**
 * Ends every Slack pause of a workspace and makes its stored Slack events
 * due now, with no lease. For tests only: pauses and backoffs end on their
 * own when their time is up.
 */
export const makeSlackEventsDueForTests = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackPauses)
      .where(eq(slackPauses.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .update(slackInbox)
      .set({ nextTryAt: sql`now()`, leaseUntil: null })
      .where(and(eq(slackInbox.workspaceId, workspaceId), eq(slackInbox.state, "queued")))
      .returning({ id: slackInbox.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  });

/** A workspace's stored Slack events, oldest first: their state, attempts and payload. For tests only. */
export const slackInboxRowsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: slackInbox.id,
        state: slackInbox.state,
        attempts: slackInbox.attempts,
        payload: slackInbox.payload,
        nextTryAt: slackInbox.nextTryAt,
      })
      .from(slackInbox)
      .where(eq(slackInbox.workspaceId, workspaceId))
      .orderBy(slackInbox.receivedAt)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Stores one Slack event row of `workspaceId` that has waited an hour with
 * no consumer (`queued`), or one done with four days ago (`done`), and a
 * pause of the workspace that ended a minute ago: what the hourly sweep
 * of the inbox looks for. Answers the row's id. For tests only.
 */
export const addOldSlackInboxRowForTests = (
  workspaceId: string,
  state: "queued" | "done",
): Effect.Effect<string, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(slackPauses)
      .values({ workspaceId, method: "users.info", pausedUntil: sql`now() - interval '1 minute'` })
      .onConflictDoUpdate({
        target: [slackPauses.workspaceId, slackPauses.method],
        set: { pausedUntil: sql`now() - interval '1 minute'` },
      })
      .pipe(Effect.mapError(toDatabaseError));
    const [row] = yield* drizzle
      .insert(slackInbox)
      .values({
        workspaceId,
        eventId: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
        eventType: "message",
        eventTime: 1_700_000_000,
        payload: {},
        state,
        nextTryAt: sql`now() - interval '1 hour'`,
        doneAt: state === "done" ? sql`now() - interval '4 days'` : null,
      })
      .returning({ id: slackInbox.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("No inbox row was stored."));
    }
    return row.id;
  });

/** Whether a workspace has a Slack pause row, ended or not. For tests only. */
export const hasSlackPausesForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ method: slackPauses.method })
      .from(slackPauses)
      .where(eq(slackPauses.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  });

/** Ends every Slack pause of a workspace, as time passing does. For tests only. */
export const endSlackPausesForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPauses)
      .set({ pausedUntil: sql`now() - interval '1 second'` })
      .where(eq(slackPauses.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves a guest's end date a minute into the past, with nothing else
 * written, as time passing does. For tests only: shipped code never needs
 * to, since `activeMember` reads the end date by Postgres' clock.
 */
export const endGuestAccessForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceMembers)
      .set({ accessEndsAt: sql`now() - interval '1 minute'` })
      .where(
        and(
          eq(workspaceMembers.workspaceId, input.workspaceId),
          eq(workspaceMembers.userId, input.userId),
          eq(workspaceMembers.role, "guest"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves saved items' reminders `minutes` into the past, by Postgres' clock,
 * as time passing does, so a test can run the reminder sweep on them. For
 * tests only: a reminder set through `saveMessage` may not be in the past.
 */
export const makeSavedRemindersDueForTests = (
  savedItemIds: ReadonlyArray<string>,
  minutes = 1,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(savedItems)
      .set({ remindAt: sql`now() - make_interval(mins => ${minutes})` })
      .where(inArray(savedItems.id, [...savedItemIds]))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Every row of a workspace's drafts, ended ones too, which no shipped read answers. For tests only. */
export const messageDraftRowsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select()
      .from(messageDrafts)
      .where(eq(messageDrafts.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Moves a workspace's ended drafts `days` into the past, as time passing does. For tests only. */
export const ageEndedMessageDraftsForTests = (workspaceId: string, days: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messageDrafts)
      .set({ endedAt: sql`${messageDrafts.endedAt} - make_interval(days => ${days})` })
      .where(and(eq(messageDrafts.workspaceId, workspaceId), isNotNull(messageDrafts.endedAt)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The ids of a workspace's Slack people whose messages wait for the authors' rewrite. For tests only. */
export const slackAuthorsDueForTests = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(and(eq(slackPeople.workspaceId, workspaceId), eq(slackPeople.authorsDue, true)))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  });

/**
 * Moves the stored Slack events `ids` back `hours` in time, as if Slack had
 * sent them that long ago. For tests only.
 */
export const ageSlackInboxRowsForTests = (
  ids: ReadonlyArray<string>,
  hours: number,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackInbox)
      .set({ receivedAt: sql`${slackInbox.receivedAt} - make_interval(hours => ${hours})` })
      .where(inArray(slackInbox.id, [...ids]))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Changes the Slack person `personId`'s match to `matchedUserId` (flagging
 * their messages for the authors' rewrite, as every match write does) in a
 * transaction that stays open until `until` ends, so a test can run
 * something against the change while it is not committed. For tests only.
 */
export const holdSlackPersonMatchForTests = <E>(input: {
  readonly workspaceId: string;
  readonly personId: string;
  readonly matchedUserId: string | null;
  readonly until: Effect.Effect<void, E>;
}): Effect.Effect<void, DatabaseError | E, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(slackPeople)
          .set({
            matchedUserId: input.matchedUserId,
            match: input.matchedUserId === null ? "none" : "admin",
            authorsDue: true,
          })
          .where(
            and(eq(slackPeople.id, input.personId), eq(slackPeople.workspaceId, input.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* input.until;
      }),
    );
  });

/** Ends the leases of the stored Slack events `ids`, as if their batch's lease ran out. For tests only. */
export const endSlackInboxLeasesForTests = (
  ids: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackInbox)
      .set({ leaseUntil: sql`now() - interval '1 second'` })
      .where(inArray(slackInbox.id, [...ids]))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Marks Slack channel `slackChannelId` private in Zeke's rows, leaving its
 * links as they are: what a channel read does before a link is turned
 * off. For tests only: shipped code turns a public channel's link off in
 * the same write.
 */
export const markSlackChannelPrivateForTests = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannels)
      .set({ isPrivate: true })
      .where(
        and(
          eq(slackChannels.workspaceId, input.workspaceId),
          eq(slackChannels.slackChannelId, input.slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The `ts`es of a workspace's Slack messages Zeke did not carry (files alone). For tests only. */
export const skippedSlackMessagesForTests = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ slackTs: slackMessages.slackTs })
      .from(slackMessages)
      .where(and(eq(slackMessages.workspaceId, workspaceId), isNotNull(slackMessages.skippedAt)))
      .orderBy(slackMessages.slackTs)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.slackTs);
  });

/**
 * The failure of a statement Postgres refuses for its data (a check
 * constraint), as an operation would fail with it. For tests only.
 */
export const constraintFailureForTests: Effect.Effect<DatabaseError, never, Database> = Effect.gen(
  function* () {
    const drizzle = drizzleOf(yield* Database);
    // `slack_pauses_method_check` refuses the method before anything is written.
    return yield* drizzle
      .execute(
        sql`insert into ${slackPauses} (workspace_id, method, paused_until)
          values (gen_random_uuid(), ${"Not A Method"}, now())`,
      )
      .pipe(Effect.mapError(toDatabaseError), Effect.flip, Effect.orDie);
  },
);

/**
 * A workspace's map of Slack messages, as `[Slack channel, Zeke channel,
 * ts, whether it maps a message]` in order. For tests only.
 */
export const slackMessageMapForTests = (
  workspaceId: string,
): Effect.Effect<
  ReadonlyArray<readonly [string, string, string, boolean]>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        slackChannelId: slackMessages.slackChannelId,
        channelId: slackMessages.channelId,
        slackTs: slackMessages.slackTs,
        messageId: slackMessages.messageId,
      })
      .from(slackMessages)
      .where(eq(slackMessages.workspaceId, workspaceId))
      .orderBy(slackMessages.slackChannelId, slackMessages.slackTs, slackMessages.channelId)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map(
      (row) => [row.slackChannelId, row.channelId, row.slackTs, row.messageId !== null] as const,
    );
  });

/**
 * Takes message `messageId` off its Slack person (`slack_author_id` null),
 * as the authors' pass detaches a forgotten person's messages. For tests
 * only.
 */
export const detachSlackAuthorForTests = (
  messageId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messages)
      .set({ slackAuthorId: null })
      .where(eq(messages.id, messageId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Every row of a channel, by sequence, as the Slack history tests check
 * them: hidden rows included, with whether the history copy wrote each,
 * and how many `message_mentions` and `message_reactions` rows it has.
 * For tests only.
 */
export const channelRowsForTests = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: messages.id,
        sequence: messages.sequence,
        position: messages.position,
        text: messages.text,
        parentMessageId: messages.parentMessageId,
        alsoInChannel: messages.alsoInChannel,
        deletedAt: messages.deletedAt,
        createdAt: messages.createdAt,
        slackHistory: messages.slackHistory,
        authorUserId: messages.authorUserId,
        replyCount: messages.replyCount,
        change: messages.change,
        mentionRows: sql<number>`(select count(*)::int from ${messageMentions} as mention
          where mention.message_id = ${messages.id})`,
        memberReactions: sql<number>`(select count(*)::int from ${messageReactions} as reaction
          where reaction.message_id = ${messages.id})`,
        slackReactions: sql<number>`(select count(*)::int from ${slackReactions} as reaction
          where reaction.message_id = ${messages.id} and not reaction.removed)`,
      })
      .from(messages)
      .where(eq(messages.channelId, channelId))
      .orderBy(messages.sequence)
      .pipe(Effect.mapError(toDatabaseError));
  });

/** A link's history copies, oldest first, as the tests check them. For tests only. */
export const slackHistoryCopiesForTests = (channelId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: slackHistoryCopies.id,
        state: slackHistoryCopies.state,
        failure: slackHistoryCopies.failure,
        waiting: slackHistoryCopies.waiting,
        top: slackHistoryCopies.top,
        topPosition: slackHistoryCopies.topPosition,
        boundaryTs: slackHistoryCopies.boundaryTs,
        fromTs: slackHistoryCopies.fromTs,
        walkTs: slackHistoryCopies.walkTs,
        walkDone: slackHistoryCopies.walkDone,
        copiedCount: slackHistoryCopies.copiedCount,
        version: slackHistoryCopies.version,
      })
      .from(slackHistoryCopies)
      .where(eq(slackHistoryCopies.channelId, channelId))
      .orderBy(slackHistoryCopies.createdAt)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Adds `count` Slack people to the workspace, only in Slack, matched to
 * nobody, for tests of pages with many people. Answers their row ids.
 * For tests only.
 */
export const insertSlackPeopleForTests = (workspaceId: string, count: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`insert into ${slackPeople}
            (workspace_id, slack_user_id, name, sort_key, kind, is_external, deleted, match,
              admin_unmatched)
          select ${workspaceId}::uuid, 'UMANY' || lpad(n::text, 6, '0'), 'Person ' || n,
            'person ' || n, 'person', false, false, 'none', false
          from generate_series(1, ${count}) as n
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  });

/**
 * Holds the workspace's Slack lock, in a transaction of its own, until
 * `until` ends: a write that needs the lock meanwhile (a link) waits for
 * it. For tests only.
 */
export const holdSlackLockForTests = (input: {
  readonly workspaceId: string;
  readonly until: Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        yield* input.until;
      }),
    );
  });

interface WorkHeld<A, E> {
  readonly work: Effect.Effect<A, E>;
  readonly onceWaiting: Effect.Effect<void>;
}

/**
 * Runs `work` while the message's row is locked, does `onceWaiting` when
 * `work` waits for that row, and then lets go. For tests only.
 */
export const holdMessageForTests = <A, E>(held: WorkHeld<A, E> & { readonly messageId: string }) =>
  holdRow(sql`select 1 from ${messages} where ${messages.id} = ${held.messageId}::uuid`, held);

/**
 * {@link holdMessageForTests} with the person's own row, which a write waits
 * for when it saves the first thing that is theirs. For tests only.
 */
export const holdUserForTests = <A, E>(held: WorkHeld<A, E> & { readonly userId: string }) =>
  holdRow(sql`select 1 from ${users} where ${users.id} = ${held.userId}`, held);

const holdRow = <A, E>(row: SQL, input: WorkHeld<A, E>) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const locked = yield* Deferred.make<void>();
    // Not from inside the transaction: it would then run in it.
    const working = yield* Effect.forkChild(Effect.andThen(Deferred.await(locked), input.work));
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(sql`${row} for update`);
        yield* Deferred.succeed(locked, undefined);
        for (let tries = 0; tries < 300; tries += 1) {
          const { rows } = yield* tx.execute<{ readonly waits: boolean }>(
            sql`select exists (
              select 1 from pg_locks
              where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
            ) as waits`,
          );
          if (rows[0]?.waits === true) {
            return yield* input.onceWaiting;
          }
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        return yield* Effect.die(new Error("Nothing waited for the row."));
      }).pipe(Effect.catchTag("EffectDrizzleQueryError", (error) => Effect.die(error))),
    );
    return yield* Fiber.join(working);
  });

/**
 * Fills a workspace's history holds to `maxSlackHistoryHolds` with events
 * of a channel no link names, due far ahead, so the next hold finds them
 * full. For tests only.
 */
export const fillSlackHistoryHoldsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`with filler as (
          insert into ${slackInbox} (workspace_id, event_id, event_type, event_time, payload, next_try_at)
          select ${workspaceId}::uuid, 'EvFILLER' || md5(random()::text || n::text), 'message', n, '{}'::jsonb,
            now() + interval '1 day'
          from generate_series(1, ${maxSlackHistoryHolds}) as n
          returning id
        )
        insert into ${slackHistoryHolds} (inbox_id, workspace_id, slack_channel_id, held_ts, kind)
        select id, ${workspaceId}::uuid, 'C0000NONE1', '1.000001', 'message' from filler`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Makes a channel's history copies look stuck (not moved for an hour) and
 * ends its workspace's Slack pauses, for the hourly sweep. For tests only.
 */
export const ageSlackHistoryCopiesForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackPauses)
      .where(eq(slackPauses.workspaceId, input.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    yield* drizzle
      .update(slackHistoryCopies)
      .set({ movedAt: sql`now() - interval '1 hour'` })
      .where(eq(slackHistoryCopies.channelId, input.channelId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The live Slack events of a workspace waiting for a history copy, as the tests check them. For tests only. */
export const slackHistoryHoldsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        inboxId: slackHistoryHolds.inboxId,
        heldTs: slackHistoryHolds.heldTs,
        kind: slackHistoryHolds.kind,
      })
      .from(slackHistoryHolds)
      .where(eq(slackHistoryHolds.workspaceId, workspaceId))
      .orderBy(slackHistoryHolds.createdAt)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Sets a link's boundary, as the link does once it has read the Slack
 * channel's newest message after its transaction. For tests only.
 */
export const setSlackLinkBoundaryForTests = (linkId: string, boundaryTs: string | null) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackLinks)
      .set({ boundaryTs })
      .where(eq(slackLinks.id, linkId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * A workspace's jobs to Slack, oldest first, with what a test checks of
 * them (never their tokens: jobs hold none). For tests only.
 */
export const slackJobsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: slackOutbound.id,
        messageId: slackOutbound.messageId,
        userId: slackOutbound.userId,
        slackUserId: slackOutbound.slackUserId,
        poster: slackOutbound.poster,
        kind: slackOutbound.kind,
        emoji: slackOutbound.emoji,
        reactionOn: slackOutbound.reactionOn,
        state: slackOutbound.state,
        failure: slackOutbound.failure,
        attempts: slackOutbound.attempts,
        sentText: slackOutbound.sentText,
        threadTs: slackOutbound.threadTs,
        slackTs: slackOutbound.slackTs,
      })
      .from(slackOutbound)
      .where(eq(slackOutbound.workspaceId, workspaceId))
      .orderBy(slackOutbound.createdAt, slackOutbound.id)
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Makes a workspace's jobs to Slack still to do due now, with no lease and
 * no pause of Slack's methods, as time passing would. For tests only.
 */
export const makeSlackJobsDueForTests = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackPauses)
      .where(eq(slackPauses.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .update(slackOutbound)
      .set({ nextTryAt: sql`now()`, leaseUntil: null })
      .where(
        and(
          eq(slackOutbound.workspaceId, workspaceId),
          inArray(slackOutbound.state, ["queued", "posting", "unknown"]),
        ),
      )
      .returning({ id: slackOutbound.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  });

/**
 * Moves the start of a workspace's calls to Slack back by `seconds`, as if
 * they had started that long ago. For tests only.
 */
export const ageSlackJobsForTests = (workspaceId: string, seconds: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOutbound)
      .set({
        postingAt: sql`${slackOutbound.postingAt} - make_interval(secs => ${seconds})`,
        createdAt: sql`${slackOutbound.createdAt} - make_interval(secs => ${seconds})`,
      })
      .where(eq(slackOutbound.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Moves a Slack person's last write `seconds` back, as if it were that old. For tests only. */
export const ageSlackPersonForTests = (workspaceId: string, slackUserId: string, seconds: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeople)
      .set({ updatedAt: sql`${slackPeople.updatedAt} - make_interval(secs => ${seconds})` })
      .where(
        and(eq(slackPeople.workspaceId, workspaceId), eq(slackPeople.slackUserId, slackUserId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The Slack `ts` the map holds for a Zeke message, or `null`. For tests only. */
export const slackTsOfMessageForTests = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        slackTs: slackMessages.slackTs,
        origin: slackMessages.origin,
        postedBy: slackMessages.postedBy,
      })
      .from(slackMessages)
      .where(eq(slackMessages.messageId, messageId))
      .pipe(Effect.mapError(toDatabaseError));
    return row ?? null;
  });

/**
 * Moves a member's Slack account to the Slack team `slackTeamId`, as if
 * the token were of another company's Slack than the one connected now.
 * For tests only.
 */
export const setSlackAccountTeamForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackTeamId: string;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackAccounts)
      .set({ slackTeamId: input.slackTeamId })
      .where(
        and(
          eq(slackAccounts.workspaceId, input.workspaceId),
          eq(slackAccounts.userId, input.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Makes a workspace's skipped Slack messages look skipped by a Worker from
 * before files (no `skip_reason`), for the pickup to find. For tests only.
 */
export const skipAsBeforeFilesForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackMessages)
      .set({ skipReason: null })
      .where(and(eq(slackMessages.workspaceId, workspaceId), isNotNull(slackMessages.skippedAt)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** A workspace's Slack files, as `[message, position, state, reason]` in order. For tests only. */
export const slackFilesForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        messageId: slackFiles.messageId,
        position: slackFiles.position,
        state: slackFiles.state,
        reason: slackFiles.reason,
        attempts: slackFiles.attempts,
      })
      .from(slackFiles)
      .where(eq(slackFiles.workspaceId, workspaceId))
      .orderBy(slackFiles.createdAt, slackFiles.position)
      .pipe(Effect.mapError(toDatabaseError));
    return rows;
  });

/**
 * Sets the Slack file at `position` of message `messageId` queued (no
 * reason) or left in Slack for `reason`, whatever it was. For tests only.
 */
export const setSlackFileStateForTests = (input: {
  readonly messageId: string;
  readonly position: number;
  readonly state: "queued" | "in-slack";
  readonly reason: "too-large" | "not-hosted" | "unreadable" | "unlinked" | null;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackFiles)
      .set({ state: input.state, reason: input.reason, fileId: null })
      .where(
        and(eq(slackFiles.messageId, input.messageId), eq(slackFiles.position, input.position)),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Makes a workspace's queued Slack files due now, their leases ended. For tests only. */
export const makeSlackFilesDueForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackFiles)
      .set({ nextTryAt: sql`now() - interval '1 hour'`, leaseUntil: null })
      .where(and(eq(slackFiles.workspaceId, workspaceId), eq(slackFiles.state, "queued")))
      .returning({ messageId: slackFiles.messageId })
      .pipe(Effect.mapError(toDatabaseError));
    return [...new Set(rows.map((row) => row.messageId))];
  });

/** Makes message `messageId`'s queued Slack files due `minutes` ago, their leases ended. For tests only. */
export const makeSlackFilesDueAgoForTests = (messageId: string, minutes: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackFiles)
      .set({ nextTryAt: sql`now() - make_interval(mins => ${minutes})`, leaseUntil: null })
      .where(and(eq(slackFiles.messageId, messageId), eq(slackFiles.state, "queued")))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The statuses of a workspace's message files, as `[id, status, message]`. For tests only. */
export const messageFilesOfWorkspaceForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        id: messageFiles.id,
        status: messageFiles.status,
        messageId: messageFiles.messageId,
        uploaderUserId: messageFiles.uploaderUserId,
      })
      .from(messageFiles)
      .where(eq(messageFiles.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Puts the post of message `messageId` (not mapped yet) where a lost
 * answer leaves it, as only time and Slack's silence would: `failed` after
 * a call that may have gone (its sent text kept), or `done` having shared
 * files Slack's event never named, `secondsAgo` ago. For tests only.
 */
export const leaveSlackPostForTests = (
  messageId: string,
  left:
    | { readonly kind: "failed-may-have-gone" }
    | { readonly kind: "shared-unmapped"; readonly secondsAgo: number },
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOutbound)
      .set(
        left.kind === "failed-may-have-gone"
          ? { state: "failed", failure: "unavailable", sentText: "sent", leaseUntil: null }
          : {
              state: "done",
              slackTs: null,
              slackFileIds: ["F0000TEST01"],
              filesSharedAt: sql`now() - make_interval(secs => ${left.secondsAgo})`,
              leaseUntil: null,
            },
      )
      .where(and(eq(slackOutbound.messageId, messageId), eq(slackOutbound.kind, "post")))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Inserts a second post of the message job `jobId` names, still to do, as
 * no shipped path does: the unique index allows at most one. For tests
 * only.
 */
export const insertSecondSlackPostForTests = (jobId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${slackOutbound}
            (workspace_id, channel_id, link_id, message_id, user_id, slack_user_id, kind)
          select workspace_id, channel_id, link_id, message_id, user_id, slack_user_id, 'post'
          from ${slackOutbound} where id = ${jobId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Deletes message `messageId` as a Worker from before files deletes a
 * message from Slack: a tombstone whose `file_count` is 0, its files left
 * `ready`. For tests only.
 */
export const tombstoneAsBeforeFilesForTests = (messageId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messages)
      .set({ text: "", deletedAt: sql`now()`, fileCount: 0 })
      .where(eq(messages.id, messageId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Marks a workspace's skipped Slack messages deleted as a Worker from
 * before files does (`deleted_at` set, `skipped_at` cleared, whatever
 * `skip_reason` says). For tests only.
 */
export const deleteSkippedAsBeforeFilesForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackMessages)
      .set({ deletedAt: sql`now()`, skippedAt: null })
      .where(and(eq(slackMessages.workspaceId, workspaceId), isNotNull(slackMessages.skippedAt)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Makes a workspace's read marks for Slack due now, as time passing would:
 * a promised mark's time comes, the spacing since the last call is over,
 * and Slack's pauses end. For tests only.
 */
export const makeSlackReadMarksDueForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(slackPauses)
      .where(eq(slackPauses.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    yield* drizzle
      .update(slackReadMarks)
      .set({
        dueAt: sql`case when ${slackReadMarks.dueAt} is null then null
          else now() - interval '1 second' end`,
        markedAt: sql`${slackReadMarks.markedAt} - interval '1 day'`,
      })
      .where(eq(slackReadMarks.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Makes a workspace's promised read marks look lost to the sweep (promised an hour ago). For tests only. */
export const loseSlackReadMarksForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackReadMarks)
      .set({ dueAt: sql`now() - interval '1 hour'` })
      .where(and(eq(slackReadMarks.workspaceId, workspaceId), isNotNull(slackReadMarks.dueAt)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** A workspace's read marks for Slack as stored. For tests only. */
export const slackReadMarksForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        channelId: slackReadMarks.channelId,
        userId: slackReadMarks.userId,
        slackUserId: slackReadMarks.slackUserId,
        markedTs: slackReadMarks.markedTs,
        promised: sql<boolean>`${slackReadMarks.dueAt} is not null`,
      })
      .from(slackReadMarks)
      .where(eq(slackReadMarks.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Writes one message per Slack `ts` into a linked channel at once, each
 * with its map row, as live sync would have (`Note <ts>`, by
 * `authorUserId`, the channel's next sequences in the order given). For
 * tests only: it skips everything live sync checks.
 */
export const insertSlackMessagesForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly slackChannelId: string;
  readonly authorUserId: string;
  readonly tses: ReadonlyArray<string>;
  /** Marks them as the Slack history copy's rows (`copied_from_slack`). */
  readonly copiedFromSlack?: boolean;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const copied = input.copiedFromSlack ?? false;
    yield* drizzle
      .execute(
        sql`with given as (
            select ts, n from unnest(${sql`array[${sql.join(
              input.tses.map((ts) => sql`${ts}`),
              sql`, `,
            )}]::text[]`}) with ordinality as given(ts, n)
          ),
          ${latestForTests(input.channelId)},
          written as (
            insert into ${messages} (workspace_id, channel_id, sequence, author_user_id, client_message_id, text, copied_from_slack, position)
            select ${input.workspaceId}::uuid, ${input.channelId}::uuid, latest.sequence + given.n,
              ${input.authorUserId}, gen_random_uuid(), 'Note ' || given.ts, ${copied}::boolean,
              latest.first_position + 2 * (given.n - 1)
            from given, latest
            returning id, text
          )
          insert into ${slackMessages} (workspace_id, slack_channel_id, channel_id, slack_ts, message_id, origin)
          select ${input.workspaceId}::uuid, ${input.slackChannelId}, ${input.channelId}::uuid,
            substr(written.text, 6), written.id, 'slack'
          from written`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Sets the state of a workspace's post jobs to Slack for `messageId`, as
 * the consumer would at their end (`done` with no map row: a files share
 * Slack answered with no message). For tests only.
 */
export const setSlackPostStateForTests = (input: {
  readonly workspaceId: string;
  readonly messageId: string;
  readonly state: "queued" | "done" | "skipped" | "failed";
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackOutbound)
      .set({
        state: input.state,
        failure: input.state === "failed" ? "unavailable" : null,
        doneAt: input.state === "done" || input.state === "skipped" ? sql`now()` : null,
      })
      .where(
        and(
          eq(slackOutbound.workspaceId, input.workspaceId),
          eq(slackOutbound.messageId, input.messageId),
          eq(slackOutbound.kind, "post"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Forgets that a Slack user is in a Slack channel, as Zeke's next read of
 * their channels would once they left it there. For tests only.
 */
export const forgetSlackChannelMemberForTests = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
  readonly slackUserId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`delete from slack_channel_members
          where workspace_id = ${input.workspaceId}::uuid
            and slack_channel_id = ${input.slackChannelId}
            and slack_user_id = ${input.slackUserId}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** The column each way of closing a Slack channel sets, for {@link closeSlackChannelForTests}. */
const closedChannelColumns = {
  archived: { isArchived: true },
  deleted: { isDeleted: true },
  gone: { gone: true },
} as const;

/**
 * Marks a workspace's Slack channel as closed in our rows, as the channel
 * events would: archived, deleted, or no longer seen (`gone`). For tests
 * only.
 */
export const closeSlackChannelForTests = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
  readonly how: "archived" | "deleted" | "gone";
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannels)
      .set(closedChannelColumns[input.how])
      .where(
        and(
          eq(slackChannels.workspaceId, input.workspaceId),
          eq(slackChannels.slackChannelId, input.slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * `analyze messages`, before a clean-up deletes a long channel (see
 * {@link deleteWorkspacesOfUserForTests}).
 */
const analyzeMessages: Effect.Effect<void, DatabaseError, Database> = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  yield* drizzle.execute(sql`analyze ${messages}`).pipe(Effect.mapError(toDatabaseError));
});

/**
 * Gives one message a position, past whatever the channel's rules would
 * give, for the tests of the integers JavaScript holds exactly. For tests
 * only.
 */
export const setMessagePositionForTests = (messageId: string, position: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messages)
      .set({ position: sql`${position}::bigint` })
      .where(eq(messages.id, messageId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Sets a person's picture address (`users.image`), as Google's sign-in
 * writes it when the account is made. For tests only.
 */
export const setUserImageForTests = (
  userId: string,
  image: string | null,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(users)
      .set({ image })
      .where(eq(users.id, userId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Sets a person's name (`users.name`), as their account would say it. For tests only. */
export const setUserNameForTests = (
  userId: string,
  name: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(users)
      .set({ name })
      .where(eq(users.id, userId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * The workspace's auto-sync rows (`slack_auto_syncs`), by Slack channel
 * id, and the second auto-sync counts from (epoch seconds), with whether
 * each row's channel still exists. For tests only.
 */
export const slackAutoSyncStateForTests = (
  workspaceId: string,
): Effect.Effect<
  {
    readonly sinceSeconds: number | null;
    readonly rows: ReadonlyArray<{
      readonly slackChannelId: string;
      readonly state: string;
      readonly reason: string;
      readonly channelId: string | null;
    }>;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const since = yield* drizzle
      .execute<{ since: number | null }>(
        sql`select extract(epoch from date_trunc('second', greatest(connected_at, auto_sync_since)))::float8 as since
          from slack_workspaces where workspace_id = ${workspaceId}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .execute<{
        slack_channel_id: string;
        state: string;
        reason: string;
        channel_id: string | null;
      }>(
        sql`select slack_channel_id, state, reason, channel_id from slack_auto_syncs
          where workspace_id = ${workspaceId} order by slack_channel_id`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const value = since.rows[0]?.since;
    return {
      sinceSeconds: value ?? null,
      rows: rows.rows.map((row) => ({
        slackChannelId: row.slack_channel_id,
        state: row.state,
        reason: row.reason,
        channelId: row.channel_id,
      })),
    };
  });

/** Whether the channel `channelId` has a row, and how many messages it holds. For tests only. */
export const channelRowForTests = (
  channelId: string,
): Effect.Effect<
  { readonly exists: boolean; readonly messages: number },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ exists: boolean; messages: number }>(
        sql`select exists (select 1 from channels where id = ${channelId}::uuid) as exists,
          (select count(*)::int from messages where channel_id = ${channelId}::uuid) as messages`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      exists: result.rows[0]?.exists === true,
      messages: result.rows[0]?.messages ?? 0,
    };
  });

/**
 * A leave of a private channel auto-sync made that was noted but never
 * applied: `slackUserId` left the Slack channel `slackChannelId`
 * `daysAgo` days ago (its departure, its membership gone), and joined the
 * Zeke channel `channelId` a day before that. For tests only: a follow
 * that failed leaves such a departure.
 */
export const unappliedSlackDepartureForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly slackChannelId: string;
  readonly slackUserId: string;
  readonly daysAgo: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const run = (statement: SQL) =>
      drizzle.execute(statement).pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
    yield* run(sql`update channel_members
      set created_at = now() - make_interval(days => ${input.daysAgo + 1})
      where channel_id = ${input.channelId}::uuid and user_id = ${input.userId}`);
    yield* run(sql`delete from slack_channel_members
      where workspace_id = ${input.workspaceId}::uuid
        and slack_channel_id = ${input.slackChannelId} and slack_user_id = ${input.slackUserId}`);
    yield* run(sql`insert into slack_channel_departures
        (workspace_id, slack_channel_id, slack_user_id, left_at, left_event_time)
      values (${input.workspaceId}::uuid, ${input.slackChannelId}, ${input.slackUserId},
        now() - make_interval(days => ${input.daysAgo}), now() - make_interval(days => ${input.daysAgo}))
      on conflict (workspace_id, slack_channel_id, slack_user_id) do update
        set left_at = excluded.left_at, left_event_time = excluded.left_event_time`);
  });

/** Whether a departure is noted for `slackUserId` of `slackChannelId`. For tests only. */
export const hasSlackDepartureForTests = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
  readonly slackUserId: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const result = yield* drizzleOf(yield* Database)
      .execute<{ found: boolean }>(
        sql`select exists (select 1 from slack_channel_departures
          where workspace_id = ${input.workspaceId}::uuid
            and slack_channel_id = ${input.slackChannelId}
            and slack_user_id = ${input.slackUserId}) as found`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.found === true;
  });

/** Every custom emoji row of a workspace, whatever its status, for tests only. */
export const customEmojiRowsForTests = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ id: customEmoji.id, status: customEmoji.status, createdAt: customEmoji.createdAt })
      .from(customEmoji)
      .where(eq(customEmoji.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Moves a custom emoji row's start back by `minutes`, as if it had waited, for tests only. */
export const ageCustomEmojiForTests = (emojiId: string, minutes: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(customEmoji)
      .set({ createdAt: sql`created_at - make_interval(mins => ${minutes})` })
      .where(eq(customEmoji.id, emojiId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Moves a Slack emoji import's last move back by `minutes`, for tests only. */
export const ageSlackEmojiImportForTests = (workspaceId: string, minutes: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackEmojiImports)
      .set({ movedAt: sql`moved_at - make_interval(mins => ${minutes})` })
      .where(eq(slackEmojiImports.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Gives a workspace `count` ready custom emoji named `filler-<n>`, as
 * imported from Slack, with no bytes: for the tests of the limit only.
 */
export const fillCustomEmojiForTests = (workspaceId: string, count: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`with made as (
            insert into custom_emoji (workspace_id, source, kind, size, width, height, animated, status)
            select ${workspaceId}::uuid, 'slack', 'png', 100, 16, 16, false, 'ready'
            from generate_series(1, ${count})
            returning id
          ), numbered as (
            select id, row_number() over () as n from made
          )
          insert into custom_emoji_names (workspace_id, name, emoji_id, alias)
          select ${workspaceId}::uuid, 'filler-' || n, id, false from numbered`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * A delete's answer a test expects done in Zeke: one that must go to
 * Slack first (`inSlackFirst`, a moderator's delete in a synced channel)
 * is a defect of the test.
 */
export const deletedForTests = (outcome: MessageDeleteOutcome): Effect.Effect<DeletedMessage> =>
  outcome.kind === "deleted"
    ? Effect.succeed(outcome)
    : Effect.die(new Error("The delete wants Slack first."));

/** Counts all email invite rows (live or revoked) created by `userId`. For tests only. */
export const countUserEmailInvitesForTests = (userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ count: sql<number>`count(*)::int` })
      .from(workspaceInvites)
      .where(and(eq(workspaceInvites.createdBy, userId), isNotNull(workspaceInvites.email)))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.count ?? 0;
  });

/** Makes the notes of the docs an agent made this old; answers how many there are. */
export const ageAgentCreatedDocsForTests = (connectionId: string, days: number) =>
  Effect.gen(function* () {
    const aged = yield* drizzleOf(yield* Database)
      .update(agentCreatedDocs)
      .set({ createdAt: sql`now() - make_interval(days => ${days})` })
      .where(eq(agentCreatedDocs.connectionId, connectionId))
      .returning({ docId: agentCreatedDocs.docId })
      .pipe(Effect.mapError(toDatabaseError));
    return aged.length;
  });

/**
 * How many agents' calls on a doc are on record, settled or not. With
 * `agedSeconds`, each is first moved back as if it was made then, so a test
 * need not wait for one to be late. For tests only.
 */
export const docAgentCallsForTests = (
  docId: string,
  options: { readonly agedSeconds?: number } = {},
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    if (options.agedSeconds !== undefined) {
      yield* drizzle
        .update(docAgentRunCalls)
        .set({ createdAt: sql`now() - make_interval(secs => ${options.agedSeconds})` })
        .where(eq(docAgentRunCalls.docId, docId))
        .pipe(Effect.mapError(toDatabaseError));
    }
    const calls = yield* drizzle
      .select({ callId: docAgentRunCalls.callId })
      .from(docAgentRunCalls)
      .where(eq(docAgentRunCalls.docId, docId))
      .pipe(Effect.mapError(toDatabaseError));
    return calls.length;
  });
