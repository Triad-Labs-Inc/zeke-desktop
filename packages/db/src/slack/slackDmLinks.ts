import { grantsDmSync } from "@zeke/shared/slackDms";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "../Database.ts";
import {
  reserveSlackHistory,
  resumeSlackHistoryCopies,
  stampRepliesUntil,
} from "../historyBand.ts";
import {
  channelMembers,
  conversationPeople,
  slackAccounts,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
} from "../schema.ts";
import { isSlackTsAfter } from "./slackMessages.ts";

/**
 * Linking a Slack DM to a Zeke conversation, inside the link's
 * transaction, for discovery (`slackDmDiscovery.ts`) and for a merge
 * (`slackDmMerge.ts`). Steps 11b and 12 to 13 of the lock order (the
 * header of `slackConnections.ts`).
 */

/** A DM link made or kept active, for the server's follow-up. */
export interface ActivatedDmLink {
  readonly linkId: string;
  /** No boundary yet: the server reads the Slack DM's newest message. */
  readonly needsBoundary: boolean;
  /** The newly reserved history copy, for the queue; `null` when none (already active, or no room). */
  readonly copyId: string | null;
  /** Unfinished copies from earlier activations resumed in their own bands, to queue alongside `copyId`. */
  readonly resumedCopyIds: ReadonlyArray<string>;
}

/** The later of two Slack `ts` values, either of which may be absent. */
const laterTs = (a: string | null, b: string | null): string | null => {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return isSlackTsAfter(b, a) ? b : a;
};

/**
 * Returns the subset of `userIds` who explicitly stopped syncing `slackChannelId`
 * in `workspaceId` (`slack_dm_sync_links.state = 'stopped'`). Callers must already
 * hold `lockSlackOf(tx, workspaceId)`.
 */
export const stoppedDmSyncUserIdsInTx = (
  tx: Transaction,
  workspaceId: string,
  slackChannelId: string,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>, DatabaseError> =>
  userIds.length === 0
    ? Effect.succeed(new Set<string>())
    : tx
        .select({ userId: slackDmSyncLinks.userId })
        .from(slackDmSyncLinks)
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.slackChannelId, slackChannelId),
            eq(slackDmSyncLinks.state, "stopped"),
            inArray(slackDmSyncLinks.userId, [...userIds]),
          ),
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => new Set(rows.map((row) => row.userId))),
        );

/** The users of {@link dmSyncsInTx}'s rows whose DM sync is on and whose scopes grant DMs. */
export const activeDmSyncUserIds = (
  syncs: ReadonlyArray<{
    readonly userId: string;
    readonly state: string;
    readonly scopes: string;
  }>,
) =>
  syncs
    .filter((entry) => entry.state === "active" && grantsDmSync(entry.scopes))
    .map((entry) => entry.userId);

/**
 * Step 11b: the DM syncs of `userIds` whose Slack account in the
 * workspace's Slack team is connected, `FOR SHARE`, by user id. A sync
 * grants DMs only while `state` is `active` and its scopes do
 * (`grantsDmSync`).
 */
export const dmSyncsInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly slackTeamId: string;
    readonly userIds: ReadonlyArray<string>;
  },
) =>
  tx
    .select({
      userId: slackDmSyncs.userId,
      state: slackDmSyncs.state,
      leaseId: slackDmSyncs.leaseId,
      scopes: slackAccounts.scopes,
    })
    .from(slackDmSyncs)
    .innerJoin(
      slackAccounts,
      and(
        eq(slackAccounts.workspaceId, slackDmSyncs.workspaceId),
        eq(slackAccounts.userId, slackDmSyncs.userId),
        eq(slackAccounts.slackTeamId, input.slackTeamId),
        eq(slackAccounts.status, "connected"),
      ),
    )
    .where(
      and(
        eq(slackDmSyncs.workspaceId, input.workspaceId),
        inArray(slackDmSyncs.userId, [...input.userIds]),
      ),
    )
    .orderBy(asc(slackDmSyncs.userId))
    .for("share")
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Inside a link of a Slack DM to an existing conversation (its channel row
 * locked at step 2): shows it to the opted-in syncers among its
 * participants (`pending_slack_dm` off and a `channel_members` row), and
 * answers who it newly revealed; `undefined` when the actor is not one of
 * its participants, which grants nobody anything.
 */
export const revealToSyncersInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly actorUserId: string;
    readonly activeSyncUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<ReadonlyArray<string> | undefined, DatabaseError> =>
  Effect.gen(function* () {
    const syncers = [...new Set(input.activeSyncUserIds)];
    if (syncers.length === 0) {
      return undefined;
    }
    // Never grant `channel_members` unless the actor (and any co-synced participant) is
    // actually a participant of this conversation.
    const participants = yield* tx
      .select({
        userId: conversationPeople.userId,
        pendingSlackDm: conversationPeople.pendingSlackDm,
      })
      .from(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, input.workspaceId),
          eq(conversationPeople.channelId, input.channelId),
          inArray(conversationPeople.userId, syncers),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (!participants.some((entry) => entry.userId === input.actorUserId)) {
      return undefined;
    }
    const pendingUsers = participants
      .filter((entry) => entry.pendingSlackDm)
      .map((entry) => entry.userId);
    const updatedPending =
      pendingUsers.length === 0
        ? []
        : yield* tx
            .update(conversationPeople)
            .set({ pendingSlackDm: false })
            .where(
              and(
                eq(conversationPeople.workspaceId, input.workspaceId),
                eq(conversationPeople.channelId, input.channelId),
                inArray(conversationPeople.userId, pendingUsers),
                eq(conversationPeople.pendingSlackDm, true),
              ),
            )
            .returning({ userId: conversationPeople.userId })
            .pipe(Effect.mapError(toDatabaseError));
    const insertedMembers = yield* tx
      .insert(channelMembers)
      .values(
        participants.map((entry) => ({
          workspaceId: input.workspaceId,
          channelId: input.channelId,
          userId: entry.userId,
        })),
      )
      .onConflictDoNothing()
      .returning({ userId: channelMembers.userId })
      .pipe(Effect.mapError(toDatabaseError));
    return [
      ...new Set([
        ...updatedPending.map((row) => row.userId),
        ...insertedMembers.map((row) => row.userId),
      ]),
    ];
  });

/**
 * Upserts the DM's `slack_links` row, attaches `slack_dm_sync_links` rows for
 * all active DM syncers in this conversation (step 12), and reserves a 180-day
 * history band when newly active (step 13).
 */
export const activateDmLinkInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly actorUserId: string;
    readonly slackChannelId: string;
    readonly kind: "im" | "mpim";
    readonly channelId: string;
    /** Whether the link made its conversation: its hidden row is then no "direct message" line. */
    readonly createdConversation: boolean;
    readonly activeSyncUserIds: ReadonlyArray<string>;
    /** True only when the actor explicitly resumes a DM they previously stopped. */
    readonly resumeActor?: boolean;
    /** Emit a "Linked to Slack …" history line when newly activated (default: `!createdConversation`). */
    readonly emitHistoryLine?: boolean;
  },
): Effect.Effect<ActivatedDmLink, DatabaseError> =>
  Effect.gen(function* () {
    const { channelId, createdConversation, activeSyncUserIds } = input;
    const [existingLink] = yield* tx
      .select({
        id: slackLinks.id,
        status: slackLinks.status,
        boundaryTs: slackLinks.boundaryTs,
        lastSeenTs: slackLinks.lastSeenTs,
      })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.slackChannelId, input.slackChannelId),
          eq(slackLinks.channelId, channelId),
        ),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));

    let linkId: string;
    let needsBoundary = false;
    let copyId: string | null = null;
    let resumedCopyIds: ReadonlyArray<string> = [];
    let newlyActivated = false;
    let previousCutoff: string | null = null;

    if (existingLink !== undefined && existingLink.status === "active") {
      linkId = existingLink.id;
      needsBoundary = existingLink.boundaryTs === null;
    } else {
      const [activated] =
        existingLink !== undefined
          ? yield* tx
              .update(slackLinks)
              .set({
                status: "active",
                activation: sql`gen_random_uuid()`,
                linkedBy: input.actorUserId,
                linkedAt: sql`now()`,
                unlinkedAt: null,
                unlinkedReason: null,
                boundaryTs: null,
                boundaryFailedAt: null,
              })
              .where(eq(slackLinks.id, existingLink.id))
              .returning({ id: slackLinks.id })
              .pipe(Effect.mapError(toDatabaseError))
          : yield* tx
              .insert(slackLinks)
              .values({
                workspaceId: input.workspaceId,
                slackChannelId: input.slackChannelId,
                channelId,
                status: "active",
                createdConversation,
                linkedBy: input.actorUserId,
                linkedAt: sql`now()`,
              })
              .returning({ id: slackLinks.id })
              .pipe(Effect.mapError(toDatabaseError));
      if (activated === undefined) {
        return yield* Effect.die(new Error("Activating a Slack DM link returned no row."));
      }
      previousCutoff =
        existingLink === undefined
          ? null
          : laterTs(existingLink.boundaryTs, existingLink.lastSeenTs);
      linkId = activated.id;
      needsBoundary = true;
      newlyActivated = true;
    }

    const syncUserIds = [...new Set([input.actorUserId, ...activeSyncUserIds])];
    yield* tx
      .insert(slackDmSyncLinks)
      .values(
        syncUserIds.map((userId) => ({
          workspaceId: input.workspaceId,
          userId,
          linkId,
          slackChannelId: input.slackChannelId,
          state: "active" as const,
        })),
      )
      .onConflictDoUpdate({
        target: [slackDmSyncLinks.workspaceId, slackDmSyncLinks.userId, slackDmSyncLinks.linkId],
        set: { state: "active", updatedAt: sql`now()` },
        ...(input.resumeActor === true ? {} : { setWhere: ne(slackDmSyncLinks.state, "stopped") }),
      })
      .pipe(Effect.mapError(toDatabaseError));

    if (newlyActivated) {
      const resumed = yield* resumeSlackHistoryCopies(tx, linkId);
      const fromTs = resumed.fromTs !== undefined ? resumed.fromTs : previousCutoff;
      const emitLine = input.emitHistoryLine ?? !createdConversation;
      const reserved = yield* reserveSlackHistory(
        tx,
        { workspaceId: input.workspaceId, channelId, userId: input.actorUserId },
        {
          linkId,
          fromTs,
          line: emitLine
            ? { slackChannelName: input.kind === "mpim" ? "group DM" : "direct message" }
            : null,
        },
      );
      copyId = reserved?.copyId ?? null;
      resumedCopyIds = resumed.resumedIds;
      yield* stampRepliesUntil(tx, [...resumedCopyIds, ...(copyId === null ? [] : [copyId])]);
    }

    return { linkId, needsBoundary, copyId, resumedCopyIds };
  });
