import {
  type AnyColumn,
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRows } from "../channelRowLock.ts";
import { copyLowerTs, hasRoomForHistory, stopSlackHistoryCopies } from "../historyBand.ts";
import type { FileObjects } from "../messageFileRows.ts";
import {
  channelFavorites,
  channelMembers,
  conversationPeople,
  conversationSlackPeople,
  messageFiles,
  messages,
  slackChannels,
  slackAccounts,
  slackDmMerges,
  slackDmSyncLinks,
  slackFiles,
  slackHistoryCopies,
  slackLinks,
  slackMessages,
  slackOutbound,
  slackPeople,
  slackWorkspaces,
} from "../schema.ts";
import { removeChannelStep } from "./slackChannelRemoval.ts";
import {
  type ActivatedDmLink,
  activateDmLinkInTx,
  activeDmSyncUserIds,
  dmSyncsInTx,
  revealToSyncersInTx,
} from "./slackDmLinks.ts";
import { lockMemberRows, uuidShape } from "../workspaces.ts";
import { lockSlackOf } from "./slackLock.ts";

/**
 * Merging a Slack-created DM conversation into the Zeke DM of the same
 * people, when promoting a matched Slack-only teammate
 * (`slackDmPromotion.ts`) finds that Zeke DM holding the people key the
 * promotion would give it. The decision, its conditions and what it costs
 * are in `docs/internals/07_slack-bridge.md`.
 *
 * Messages never move between channels. The Slack DM's link moves at once
 * ({@link mergeSlackDmInTx}): the Slack-created conversation is unlinked as
 * any DM unlink leaves it, and the Zeke DM linked with a fresh history
 * copy. Once that copy is `done`, the Slack-created conversation, checked
 * again, leaves every list and is deleted in steps
 * ({@link continueSlackDmMerge}); a copy that ends any other way drops the
 * merge, and the conversation stays as it is.
 *
 * Lock order (the header of `slackConnections.ts`): the merge's caller
 * holds the member rows of every person of the set (1), both channel rows
 * (2), and the Slack lock (3). Then `slack_people` (8), `slack_dm_syncs`
 * (11b), `slack_links` and `slack_dm_sync_links` (12); stopping the old
 * link's copies takes them (13) and their holds (17), then the new link
 * takes its copy (13) and its line (16), as every relink after an unlink
 * does under the Slack lock; last the row in `slack_dm_merges`. Settling
 * it (`settleMergeInTx`) takes the member rows of everyone the
 * conversation lists (1), both channel rows in `id` order (2), the Slack
 * lock (3), the links (12), and last its row here.
 */

/** What a merge did, for the server. */
export interface MergedSlackDm {
  /** The Slack-created conversation, unlinked now and deleted once the copy is done. */
  readonly fromChannelId: string;
  /** The Zeke DM the Slack DM is linked to now. */
  readonly intoChannelId: string;
  readonly link: ActivatedDmLink;
  /** Whose conversations changed: the Slack-created one's members, and who now sees the Zeke DM. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/**
 * Whether deleting `channelId` could lose a message the history copy cannot
 * bring back: a shown message Slack never got (no row in `slack_messages`),
 * or a job to Slack still to do or failed (through
 * `slack_outbound_message_idx`).
 */
const mayLoseMessagesInTx = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.channelId, channelId),
        sql`((${messages.deletedAt} is null and ${messages.kind} = 'text'
            and not exists (select 1 from ${slackMessages}
              where ${slackMessages.messageId} = ${messages.id}))
          or exists (select 1 from ${slackOutbound}
            where ${slackOutbound.messageId} = ${messages.id}
              and ${slackOutbound.state} in ('queued', 'posting', 'unknown', 'failed')))`,
      ),
    )
    .limit(1)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );

/**
 * Whether one of `userIds` is the match of a Slack person only by an
 * admin's say, not their own connected Slack account: an admin could match
 * a person to themselves.
 */
const matchedByAdminInTx = (
  tx: Transaction,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) =>
  userIds.length === 0
    ? Effect.succeed(false)
    : tx
        .select({ id: slackPeople.id })
        .from(slackPeople)
        .where(
          and(
            eq(slackPeople.workspaceId, workspaceId),
            inArray(slackPeople.matchedUserId, [...userIds]),
            eq(slackPeople.match, "admin"),
            sql`not exists (select 1 from ${slackAccounts}
              where ${slackAccounts.workspaceId} = ${slackPeople.workspaceId}
                and ${slackAccounts.userId} = ${slackPeople.matchedUserId}
                and ${slackAccounts.slackUserId} = ${slackPeople.slackUserId})`,
          ),
        )
        .limit(1)
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.length > 0),
        );

/** Every link of both channels, any status, with its Slack channel's kind, locked (12). */
const lockLinksOfInTx = (tx: Transaction, workspaceId: string, channelIds: ReadonlyArray<string>) =>
  tx
    .select({
      id: slackLinks.id,
      channelId: slackLinks.channelId,
      slackChannelId: slackLinks.slackChannelId,
      status: slackLinks.status,
      createdConversation: slackLinks.createdConversation,
      kind: slackChannels.kind,
    })
    .from(slackLinks)
    .innerJoin(
      slackChannels,
      and(
        eq(slackChannels.workspaceId, slackLinks.workspaceId),
        eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
      ),
    )
    .where(
      and(eq(slackLinks.workspaceId, workspaceId), inArray(slackLinks.channelId, [...channelIds])),
    )
    .orderBy(asc(slackLinks.id))
    .for("update", { of: slackLinks })
    .pipe(Effect.mapError(toDatabaseError));

/** Who syncs DM link `linkId` now. */
const syncersOfLinkInTx = (tx: Transaction, workspaceId: string, linkId: string) =>
  tx
    .select({ userId: slackDmSyncLinks.userId })
    .from(slackDmSyncLinks)
    .where(
      and(
        eq(slackDmSyncLinks.workspaceId, workspaceId),
        eq(slackDmSyncLinks.linkId, linkId),
        eq(slackDmSyncLinks.state, "active"),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId)),
    );

/** The members of `channelId`, by a plain read. */
const membersOfInTx = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .select({ userId: channelMembers.userId })
    .from(channelMembers)
    .where(
      and(eq(channelMembers.workspaceId, workspaceId), eq(channelMembers.channelId, channelId)),
    )
    .orderBy(asc(channelMembers.userId))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId)),
    );

/** Everyone the merged conversation lists, members or not (a person who left keeps a row). */
const peopleOfInTx = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly channelId: string },
) =>
  Effect.gen(function* () {
    const listed = yield* tx
      .select({ userId: conversationPeople.userId })
      .from(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, input.workspaceId),
          eq(conversationPeople.channelId, input.channelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const members = yield* membersOfInTx(tx, input.workspaceId, input.channelId);
    return [...new Set([...members, ...listed.map((row) => row.userId)])];
  });

/** A merge of Slack-created conversation `fromChannelId` into Zeke DM `intoChannelId`, whose people are the active members `userIds`. */
interface MergeInput {
  readonly workspaceId: string;
  readonly fromChannelId: string;
  readonly intoChannelId: string;
  readonly userIds: ReadonlyArray<string>;
}

interface MergePlan {
  readonly slackTeamId: string;
  readonly fromLink: {
    readonly id: string;
    readonly slackChannelId: string;
    readonly kind: "im" | "mpim";
  };
  readonly actorUserId: string;
  readonly activeSyncUserIds: ReadonlyArray<string>;
  readonly stoppedSyncUserIds: ReadonlyArray<string>;
}

/** The reads that decide a merge, under the caller's locks: a plan, or `undefined` to skip. */
const planMergeInTx = (
  tx: Transaction,
  input: MergeInput,
): Effect.Effect<MergePlan | undefined, DatabaseError> =>
  Effect.gen(function* () {
    const { workspaceId, fromChannelId, intoChannelId } = input;
    // Plain read: every writer of the workspace's row holds the Slack lock.
    const [workspace] = yield* tx
      .select({
        status: slackWorkspaces.status,
        slackTeamId: slackWorkspaces.slackTeamId,
        allowDmSync: slackWorkspaces.allowDmSync,
      })
      .from(slackWorkspaces)
      .where(eq(slackWorkspaces.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    if (workspace === undefined || workspace.status !== "connected" || !workspace.allowDmSync) {
      return undefined;
    }

    // Everyone in the Zeke DM sees what the copy brings into it: only when
    // their own account or verified email says the Slack person is them, never
    // an admin's match (an admin could match a person to themselves, DM sync
    // or not).
    if (yield* matchedByAdminInTx(tx, workspaceId, input.userIds)) {
      return undefined;
    }
    const syncs = yield* dmSyncsInTx(tx, {
      workspaceId,
      slackTeamId: workspace.slackTeamId,
      userIds: input.userIds,
    });
    const activeSyncUserIds = activeDmSyncUserIds(syncs);

    const links = yield* lockLinksOfInTx(tx, workspaceId, [fromChannelId, intoChannelId]);
    if (links.some((link) => link.channelId === intoChannelId && link.status === "active")) {
      return undefined;
    }
    const from = links.find((link) => link.channelId === fromChannelId && link.status === "active");
    if (from === undefined || !from.createdConversation) {
      return undefined;
    }
    const { kind } = from;
    if (kind !== "im" && kind !== "mpim") {
      return undefined;
    }
    // A Zeke DM once linked to this Slack DM gets a copy only from where that
    // link stopped, so retirement could not check what is older.
    if (
      links.some(
        (link) => link.channelId === intoChannelId && link.slackChannelId === from.slackChannelId,
      )
    ) {
      return undefined;
    }
    const fromSyncers = yield* syncersOfLinkInTx(tx, workspaceId, from.id);
    const stoppedRows = yield* tx
      .select({ userId: slackDmSyncLinks.userId })
      .from(slackDmSyncLinks)
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, workspaceId),
          eq(slackDmSyncLinks.slackChannelId, from.slackChannelId),
          eq(slackDmSyncLinks.state, "stopped"),
          inArray(slackDmSyncLinks.userId, [...input.userIds]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const stoppedSet = new Set(stoppedRows.map((row) => row.userId));
    const eligibleSyncUserIds = activeSyncUserIds.filter((userId) => !stoppedSet.has(userId));
    // Whoever linked it goes on syncing it, so the new link is made as one of them.
    const actorUserId =
      eligibleSyncUserIds.find((userId) => fromSyncers.includes(userId)) ?? eligibleSyncUserIds[0];
    if (actorUserId === undefined) {
      return undefined;
    }

    if (
      !(yield* hasRoomForHistory(tx, {
        workspaceId,
        channelId: intoChannelId,
        userId: actorUserId,
      }))
    ) {
      return undefined;
    }
    if (yield* mayLoseMessagesInTx(tx, workspaceId, fromChannelId)) {
      return undefined;
    }

    return {
      slackTeamId: workspace.slackTeamId,
      fromLink: { id: from.id, slackChannelId: from.slackChannelId, kind },
      actorUserId,
      activeSyncUserIds: eligibleSyncUserIds,
      stoppedSyncUserIds: [...stoppedSet],
    };
  });

/**
 * The Slack-created conversation leaves every list, and nothing can link
 * or promote it again; its stars move to the Zeke DM. Answers who lost it.
 */
const retireConversationInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly fromChannelId: string;
    readonly intoChannelId: string;
  },
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    const { workspaceId, fromChannelId, intoChannelId } = input;
    const starred = yield* tx
      .select({ userId: channelFavorites.userId, createdAt: channelFavorites.createdAt })
      .from(channelFavorites)
      .innerJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, intoChannelId),
          eq(channelMembers.userId, channelFavorites.userId),
        ),
      )
      .where(eq(channelFavorites.channelId, fromChannelId))
      .pipe(Effect.mapError(toDatabaseError));
    if (starred.length > 0) {
      yield* tx
        .insert(channelFavorites)
        .values(
          starred.map((entry) => ({
            channelId: intoChannelId,
            workspaceId,
            userId: entry.userId,
            createdAt: entry.createdAt,
          })),
        )
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
    const removed = yield* tx
      .delete(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          eq(channelMembers.channelId, fromChannelId),
        ),
      )
      .returning({ userId: channelMembers.userId })
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .delete(conversationSlackPeople)
      .where(
        and(
          eq(conversationSlackPeople.workspaceId, workspaceId),
          eq(conversationSlackPeople.channelId, fromChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .delete(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, workspaceId),
          eq(conversationPeople.channelId, fromChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return removed.map((row) => row.userId);
  });

/**
 * Inside the promotion's transaction (see the header for what it holds):
 * merges Slack-created conversation `fromChannelId` into Zeke DM
 * `intoChannelId`, whose people are the active members `userIds`. Answers
 * `undefined`, writing nothing, when the merge would lose something or does
 * not apply.
 */
export const mergeSlackDmInTx = (
  tx: Transaction,
  input: MergeInput,
): Effect.Effect<MergedSlackDm | undefined, DatabaseError> =>
  Effect.gen(function* () {
    const { workspaceId, fromChannelId, intoChannelId } = input;
    const plan = yield* planMergeInTx(tx, input);
    if (plan === undefined) {
      return undefined;
    }
    const revealed = yield* revealToSyncersInTx(tx, {
      workspaceId,
      channelId: intoChannelId,
      actorUserId: plan.actorUserId,
      activeSyncUserIds: plan.activeSyncUserIds,
    });
    if (revealed === undefined) {
      return undefined;
    }

    // Unlinked as any DM unlink leaves a link (`unlinkDmLinksInTx`): its
    // syncers' rows stay, so removing their copies still reaches it.
    yield* tx
      .update(slackLinks)
      .set({ status: "unlinked", unlinkedAt: sql`now()` })
      .where(eq(slackLinks.id, plan.fromLink.id))
      .pipe(Effect.mapError(toDatabaseError));
    yield* stopSlackHistoryCopies(tx, [plan.fromLink.id], "unlinked");
    const link = yield* activateDmLinkInTx(tx, {
      workspaceId,
      actorUserId: plan.actorUserId,
      slackChannelId: plan.fromLink.slackChannelId,
      kind: plan.fromLink.kind,
      channelId: intoChannelId,
      createdConversation: false,
      activeSyncUserIds: plan.activeSyncUserIds,
    });
    if (plan.stoppedSyncUserIds.length > 0) {
      // Carry forward per-DM opt-outs onto the merged link so stopped participants
      // stay stopped and can resume explicitly on the merged DM.
      yield* tx
        .insert(slackDmSyncLinks)
        .values(
          plan.stoppedSyncUserIds.map((userId) => ({
            workspaceId,
            userId,
            linkId: link.linkId,
            slackChannelId: plan.fromLink.slackChannelId,
            state: "stopped" as const,
          })),
        )
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
    if (link.copyId === null) {
      return yield* Effect.die(new Error("A merged Slack DM's link reserved no history copy."));
    }

    const memberIds = yield* membersOfInTx(tx, workspaceId, fromChannelId);
    yield* tx
      .insert(slackDmMerges)
      .values({ channelId: fromChannelId, workspaceId, copyId: link.copyId })
      .onConflictDoUpdate({
        target: slackDmMerges.channelId,
        set: { copyId: link.copyId, retiredAt: null, updatedAt: sql`now()` },
      })
      .pipe(Effect.mapError(toDatabaseError));

    return {
      fromChannelId,
      intoChannelId,
      link,
      affectedUserIds: [...new Set([...memberIds, ...revealed])],
    };
  });

/** The states of a copy still running: its merge waits for it. */
const runningCopyStates = ["queued", "copying"] as const;

const isRunning = (state: string | null) =>
  state !== null && (runningCopyStates as ReadonlyArray<string>).includes(state);

/**
 * The merges to act on, oldest first, at most `limit`: one retired already,
 * or one whose copy is no longer running. For the hourly sweep, or with
 * `copyId` for the copy that just ended. `onlyWorkspaceIds` keeps the
 * answer to those: tests share one Postgres.
 */
export const listSlackDmMerges = (input: {
  readonly limit: number;
  readonly copyId?: string;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  ReadonlyArray<{ readonly workspaceId: string; readonly channelId: string }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const only = input.onlyWorkspaceIds?.filter((id) => uuidShape.test(id));
    if (
      (only !== undefined && only.length === 0) ||
      (input.copyId !== undefined && !uuidShape.test(input.copyId))
    ) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ workspaceId: slackDmMerges.workspaceId, channelId: slackDmMerges.channelId })
      .from(slackDmMerges)
      .leftJoin(slackHistoryCopies, eq(slackHistoryCopies.id, slackDmMerges.copyId))
      .where(
        and(
          or(
            isNotNull(slackDmMerges.retiredAt),
            isNull(slackHistoryCopies.state),
            notInArray(slackHistoryCopies.state, [...runningCopyStates]),
          ),
          input.copyId === undefined ? undefined : eq(slackDmMerges.copyId, input.copyId),
          only === undefined ? undefined : inArray(slackDmMerges.workspaceId, only),
        ),
      )
      .orderBy(asc(slackDmMerges.updatedAt))
      .limit(Math.max(1, input.limit))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listSlackDmMerges"));

/** A merge's row with its copy; the caller locks the row with `.for` once it holds the earlier locks. */
const mergeRowQuery = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly channelId: string },
) =>
  tx
    .select({
      retiredAt: slackDmMerges.retiredAt,
      copyState: slackHistoryCopies.state,
      copyLinkId: slackHistoryCopies.linkId,
      intoChannelId: slackHistoryCopies.channelId,
      fromTs: slackHistoryCopies.fromTs,
      oldestTs: slackHistoryCopies.oldestTs,
    })
    .from(slackDmMerges)
    .leftJoin(slackHistoryCopies, eq(slackHistoryCopies.id, slackDmMerges.copyId))
    .where(
      and(
        eq(slackDmMerges.workspaceId, input.workspaceId),
        eq(slackDmMerges.channelId, input.channelId),
      ),
    );

/**
 * Whether the copy into `intoChannelId` holds every Slack message the
 * conversation shows after `lowerTs` (all of them when `null`): each has a
 * row there, kept or deleted on Slack since. What is older stays out, by
 * design (the 180 days a copy reads).
 */
const uncoveredMessagesInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly fromChannelId: string;
    readonly intoChannelId: string;
    readonly slackChannelId: string;
    readonly lowerTs: string | null;
  },
) => {
  const inInto = alias(slackMessages, "in_into");
  return tx
    .select({ slackTs: slackMessages.slackTs })
    .from(slackMessages)
    .innerJoin(messages, eq(messages.id, slackMessages.messageId))
    .leftJoin(
      inInto,
      and(
        eq(inInto.workspaceId, slackMessages.workspaceId),
        eq(inInto.slackChannelId, slackMessages.slackChannelId),
        eq(inInto.channelId, input.intoChannelId),
        eq(inInto.slackTs, slackMessages.slackTs),
        or(isNotNull(inInto.messageId), isNotNull(inInto.deletedAt)),
      ),
    )
    .where(
      and(
        eq(slackMessages.workspaceId, input.workspaceId),
        eq(slackMessages.slackChannelId, input.slackChannelId),
        eq(slackMessages.channelId, input.fromChannelId),
        isNull(messages.deletedAt),
        input.lowerTs === null
          ? undefined
          : sql`${slackMessages.slackTs}::numeric > ${input.lowerTs}::numeric`,
        isNull(inInto.slackTs),
      ),
    )
    .limit(1)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );
};

/** How many of a message's files are `ready`, for {@link missingFilesInTx}. */
const readyFilesOf = (messageId: SQL | AnyColumn) =>
  sql`(select count(*) from ${messageFiles}
    where ${messageFiles.messageId} = ${messageId} and ${messageFiles.status} = 'ready')`;

/**
 * Whether a message the conversation shows has fewer `ready` files in the
 * Zeke DM's copy of it: `coming` while that copy still has file copies
 * queued (they arrive after its messages), `short` once none is (a file
 * left in Slack: too big, no room, or deleted there), else `none`.
 */
const missingFilesInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly fromChannelId: string;
    readonly intoChannelId: string;
    readonly slackChannelId: string;
  },
): Effect.Effect<"none" | "coming" | "short", DatabaseError> => {
  const inInto = alias(slackMessages, "in_into");
  const copied = alias(messages, "copied");
  const coming = sql<boolean>`exists (select 1 from ${slackFiles}
    where ${slackFiles.messageId} = ${copied.id} and ${slackFiles.state} = 'queued')`;
  return tx
    .select({ coming })
    .from(slackMessages)
    .innerJoin(messages, eq(messages.id, slackMessages.messageId))
    .innerJoin(
      inInto,
      and(
        eq(inInto.workspaceId, slackMessages.workspaceId),
        eq(inInto.slackChannelId, slackMessages.slackChannelId),
        eq(inInto.channelId, input.intoChannelId),
        eq(inInto.slackTs, slackMessages.slackTs),
      ),
    )
    .innerJoin(copied, eq(copied.id, inInto.messageId))
    .where(
      and(
        eq(slackMessages.workspaceId, input.workspaceId),
        eq(slackMessages.slackChannelId, input.slackChannelId),
        eq(slackMessages.channelId, input.fromChannelId),
        isNull(messages.deletedAt),
        isNull(copied.deletedAt),
        sql`${readyFilesOf(messages.id)} > ${readyFilesOf(copied.id)}`,
      ),
    )
    .orderBy(asc(coming))
    .limit(1)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => (row === undefined ? "none" : row.coming ? "coming" : "short")),
    );
};

/** Where a merge stands after {@link settleMergeInTx}. */
type SettledMerge =
  /** Its copy is still running, or the Zeke DM's copies of files are still coming. */
  | { readonly state: "waiting" }
  /** No merge any more: the conversation is gone, or the merge was dropped and it stays. */
  | { readonly state: "gone" }
  /** The conversation is out of every list; `userIds` lost it in this step. */
  | { readonly state: "retired"; readonly userIds: ReadonlyArray<string> };

/**
 * Settles merged conversation `channelId` once its copy stopped running,
 * under the member rows of everyone it lists (1), both channel rows (2)
 * and the Slack lock (3), everything read again under them. It is retired (it
 * leaves every list, nothing can link or promote it again, and its stars
 * move to the Zeke DM) only when the copy is `done`, the Slack DM still
 * linked to the Zeke DM alone, nothing in it could be lost
 * (`mayLoseMessagesInTx`), and the copy holds every Slack message it shows
 * within what the copy reads, with as many ready files. Otherwise the
 * merge is dropped and the conversation stays, except while the copy's
 * files are still coming.
 */
const settleMergeInTx = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly channelId: string },
): Effect.Effect<SettledMerge, DatabaseError> =>
  Effect.gen(function* () {
    const { workspaceId, channelId } = input;
    const waiting: SettledMerge = { state: "waiting" };
    const [first] = yield* mergeRowQuery(tx, input).pipe(Effect.mapError(toDatabaseError));
    if (first === undefined) {
      return { state: "gone" };
    }
    if (first.retiredAt !== null) {
      return { state: "retired", userIds: [] };
    }
    if (isRunning(first.copyState)) {
      return waiting;
    }

    // Removing its members and people needs their member rows (step 4 in
    // `workspaces.ts`); moving stars writes to the Zeke DM, so both channel
    // rows are held, in `id` order.
    const people = yield* peopleOfInTx(tx, input);
    const locked = yield* lockMemberRows(tx, workspaceId, people);
    const channelIds =
      first.intoChannelId === null ? [channelId] : [channelId, first.intoChannelId];
    if (!(yield* lockChannelRows(tx, workspaceId, channelIds)).has(channelId)) {
      return { state: "gone" };
    }
    yield* lockSlackOf(tx, workspaceId);
    // Someone who left the workspace keeps their row in the list but has no
    // member row: only the people and the members must be the ones locked for.
    const heldIds = new Set(locked.map((row) => row.userId));
    const peopleNow = yield* peopleOfInTx(tx, input);
    if (
      peopleNow.length !== people.length ||
      peopleNow.some((id) => !people.includes(id)) ||
      (yield* membersOfInTx(tx, workspaceId, channelId)).some((id) => !heldIds.has(id))
    ) {
      return waiting;
    }
    // A copy's channel never changes, so the links to lock are known before its row is.
    const links =
      first.intoChannelId === null
        ? []
        : yield* lockLinksOfInTx(tx, workspaceId, [channelId, first.intoChannelId]);

    const [row] = yield* mergeRowQuery(tx, input)
      .for("update", { of: slackDmMerges })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return { state: "gone" };
    }
    if (isRunning(row.copyState)) {
      return waiting;
    }
    const drop = tx
      .delete(slackDmMerges)
      .where(eq(slackDmMerges.channelId, channelId))
      .pipe(Effect.mapError(toDatabaseError), Effect.as<SettledMerge>({ state: "gone" }));
    const { copyLinkId, intoChannelId } = row;
    if (
      row.copyState !== "done" ||
      copyLinkId === null ||
      intoChannelId === null ||
      intoChannelId !== first.intoChannelId
    ) {
      return yield* drop;
    }
    const into = links.find((link) => link.id === copyLinkId && link.status === "active");
    if (
      into === undefined ||
      into.channelId !== intoChannelId ||
      links.some((link) => link.channelId === channelId && link.status === "active")
    ) {
      return yield* drop;
    }
    const scope = {
      workspaceId,
      fromChannelId: channelId,
      intoChannelId,
      slackChannelId: into.slackChannelId,
    };
    const lowerTs =
      row.oldestTs === null ? null : copyLowerTs({ fromTs: row.fromTs, oldestTs: row.oldestTs });
    if (
      (yield* mayLoseMessagesInTx(tx, workspaceId, channelId)) ||
      (yield* uncoveredMessagesInTx(tx, { ...scope, lowerTs }))
    ) {
      return yield* drop;
    }
    const files = yield* missingFilesInTx(tx, scope);
    if (files === "short") {
      return yield* drop;
    }
    if (files === "coming") {
      return waiting;
    }

    const userIds = yield* retireConversationInTx(tx, scope);
    yield* tx
      .update(slackDmMerges)
      .set({ retiredAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(slackDmMerges.channelId, channelId))
      .pipe(Effect.mapError(toDatabaseError));
    return { state: "retired", userIds };
  });

/** What one step of a merge did, for the server. */
export interface SlackDmMergeStep {
  /** Nothing more to do: deleted, dropped, or no such merge. */
  readonly done: boolean;
  /** Files whose bytes the server deletes now (`removeChannelStep`). */
  readonly files: ReadonlyArray<FileObjects>;
  /** Who lost the conversation from their list in this step. */
  readonly retiredUserIds: ReadonlyArray<string>;
}

const nothingLeft: SlackDmMergeStep = { done: true, files: [], retiredUserIds: [] };

/**
 * One step of merged conversation `channelId`: settles it
 * ({@link settleMergeInTx}), then a retired one takes one
 * `removeChannelStep`. Its row here goes with the conversation; a step
 * that does not finish, or fails, moves the row to the back.
 */
export const continueSlackDmMerge = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly batches: number;
}): Effect.Effect<SlackDmMergeStep, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !uuidShape.test(input.channelId)) {
      return nothingLeft;
    }
    const drizzle = drizzleOf(yield* Database);
    const toTheBack = drizzle
      .update(slackDmMerges)
      .set({ updatedAt: sql`now()` })
      .where(eq(slackDmMerges.channelId, input.channelId))
      .pipe(Effect.mapError(toDatabaseError));
    // A step that fails goes to the back too, so it never holds up the others.
    return yield* Effect.gen(function* () {
      const settled = yield* inTransaction(drizzle, (tx) => settleMergeInTx(tx, input));
      if (settled.state === "gone") {
        return nothingLeft;
      }
      if (settled.state === "waiting") {
        yield* toTheBack;
        return { done: false, files: [], retiredUserIds: [] };
      }
      // Retired in this step: its people are told even when deleting fails
      // (the next step deletes on).
      const step = yield* removeChannelStep(drizzle, input).pipe(
        Effect.catch((error) =>
          settled.userIds.length === 0
            ? Effect.fail(error)
            : Effect.succeed({ done: false, files: [] as ReadonlyArray<FileObjects> }),
        ),
      );
      if (!step.done) {
        yield* toTheBack;
      }
      return { ...step, retiredUserIds: settled.userIds };
    }).pipe(Effect.tapError(() => Effect.ignore(toTheBack)));
  }).pipe(Effect.withSpan("continueSlackDmMerge"));
