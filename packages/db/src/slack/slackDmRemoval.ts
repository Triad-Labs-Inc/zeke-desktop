import { and, asc, desc, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow } from "../channelRowLock.ts";
import { tombstoneRows } from "../messageDeletes.ts";
import { fileObjectColumns, type FileObjects, markedRemoving } from "../messageFileRows.ts";
import {
  channelMembers,
  channels,
  messageFiles,
  messages,
  slackDmSyncLinks,
  slackDmSyncs,
  slackFiles,
  slackLinks,
  slackMessages,
} from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { peopleKey, uuidShape } from "../workspaces.ts";

/**
 * Batched removal of Slack-origin copies from direct messages after a
 * member stops DM sync with `removeCopies: true`.
 *
 * Guarantees:
 * - Strictly serialized against concurrent opt-in / discovery via the
 *   canonical lock order (`slackConnections.ts`): channel row (2) ->
 *   `lockSlackOf` (3) -> `slack_dm_syncs` (11b) -> `slack_links` &
 *   `slack_dm_sync_links` (12) -> `slack_messages` (15) -> `slack_files`
 *   (15c) -> `message_files` & `messages` tombstones (16).
 * - If another participant activated DM sync on the conversation, this
 *   user's removing link row is dropped and NO files or messages are
 *   touched.
 * - Clears `boundary_ts` / `last_seen_ts` on the inactive `slack_links` row
 *   as soon as removal touches the conversation, so re-enabling DM sync
 *   (by this user or another participant) reserves a fresh 180-day copy.
 * - On surviving conversations (notes space, pre-existing Zeke DMs, or
 *   Slack-created DMs containing Zeke-authored messages/replies), Slack-
 *   origin messages are tombstoned through `tombstoneRows` and their
 *   `slack_messages` rows are removed: sequence high-water marks and the
 *   history-band placeholder stay intact, Zeke replies under tombstoned
 *   Slack parents survive, and desktop caches learn of every removal via
 *   `MessagesChanged` and `listMessagesChangedAfter`.
 * - Files are marked `removing` inside the same locked transaction and
 *   returned so the server deletes their R2 bytes via `removeFilesNow`.
 * - Empty Slack-created non-notes conversations (`created_conversation = true`
 *   and zero non-deleted messages left) are deleted once no `removing`
 *   `message_files` rows remain in that channel.
 */

const dmRemovalBatchSize = 200;

/** Change metadata emitted to connected rooms when a surviving DM's copies are tombstoned. */
export interface RemovedDmChannelChange {
  readonly channelId: string;
  readonly change: number;
  readonly countsChanged: boolean;
  readonly mentionsRemoved: boolean;
  readonly countedSequence: number | null;
}

/** One step's result from {@link continueSlackDmRemoval}. */
export interface SlackDmRemovalStepResult {
  readonly done: boolean;
  /** File objects marked `removing` whose R2 bytes the server deletes now. */
  readonly files: ReadonlyArray<FileObjects>;
  /** True when an empty Slack-created conversation still waits on `removing` file rows before channel deletion. */
  readonly filesWaiting: boolean;
  /** Channels whose Slack copies were tombstoned in this step (for `MessagesChanged`). */
  readonly changedChannels: ReadonlyArray<RemovedDmChannelChange>;
  /** Empty Slack-created conversations deleted in this step. */
  readonly removedChannelIds: ReadonlyArray<string>;
  /** Users whose conversation list changed (for `NotesRefreshed`). */
  readonly affectedUserIds: ReadonlyArray<string>;
}

const emptyStep = (done: boolean): SlackDmRemovalStepResult => ({
  done,
  files: [],
  filesWaiting: false,
  changedChannels: [],
  removedChannelIds: [],
  affectedUserIds: [],
});

/** Lists `(workspaceId, userId)` members stuck in `removing` for 10+ minutes for the sweep. */
export const listSlackDmRemovals = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  ReadonlyArray<{ readonly workspaceId: string; readonly userId: string }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const workspaceFilter =
      input.onlyWorkspaceIds === undefined
        ? undefined
        : inArray(
            slackDmSyncs.workspaceId,
            input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
          );
    return yield* drizzle
      .select({ workspaceId: slackDmSyncs.workspaceId, userId: slackDmSyncs.userId })
      .from(slackDmSyncs)
      .where(
        and(
          eq(slackDmSyncs.state, "removing"),
          lte(slackDmSyncs.updatedAt, sql`now() - interval '10 minutes'`),
          workspaceFilter,
        ),
      )
      .orderBy(asc(slackDmSyncs.updatedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listSlackDmRemovals"));

/** Transitions `slack_dm_syncs` from `removing` to `off` when no removing links remain. */
const finishUserRemovalIfEmpty = (
  drizzle: ReturnType<typeof drizzleOf>,
  workspaceId: string,
  userId: string,
): Effect.Effect<boolean, DatabaseError> =>
  inTransaction(drizzle, (tx) =>
    Effect.gen(function* () {
      yield* lockSlackOf(tx, workspaceId);
      const [remaining] = yield* tx
        .select({ linkId: slackDmSyncLinks.linkId })
        .from(slackDmSyncLinks)
        .where(
          and(
            eq(slackDmSyncLinks.workspaceId, workspaceId),
            eq(slackDmSyncLinks.userId, userId),
            eq(slackDmSyncLinks.state, "removing"),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(toDatabaseError));
      if (remaining !== undefined) {
        return false;
      }
      yield* tx
        .update(slackDmSyncs)
        .set({
          state: "off",
          revokedReason: null,
          discoveryDue: false,
          cursor: null,
          leaseId: null,
          leaseUntil: null,
          pausedUntil: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(slackDmSyncs.workspaceId, workspaceId),
            eq(slackDmSyncs.userId, userId),
            eq(slackDmSyncs.state, "removing"),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      return true;
    }),
  );

const clearSlackMessageIdentityInTx = (
  tx: Transaction,
  workspaceId: string,
  channelId: string,
  messageIds: ReadonlyArray<string>,
) =>
  messageIds.length === 0
    ? Effect.void
    : tx
        .update(messages)
        .set({
          slackAuthorId: null,
          // Free Slack's deterministic client_message_id so re-enabling DM sync can re-import this message.
          clientMessageId: sql`gen_random_uuid()`,
        })
        .where(
          and(
            eq(messages.workspaceId, workspaceId),
            eq(messages.channelId, channelId),
            inArray(messages.id, [...messageIds]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

const deleteRemovingLinkInTx = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  linkId: string,
) =>
  tx
    .delete(slackDmSyncLinks)
    .where(
      and(
        eq(slackDmSyncLinks.workspaceId, workspaceId),
        eq(slackDmSyncLinks.userId, userId),
        eq(slackDmSyncLinks.linkId, linkId),
        eq(slackDmSyncLinks.state, "removing"),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

type BatchOutcome =
  | { readonly kind: "not-removing" }
  | {
      readonly kind: "done-conversation";
      readonly removedChannel: boolean;
      readonly affectedUsers: ReadonlyArray<string>;
    }
  | {
      readonly kind: "more";
      readonly files: ReadonlyArray<FileObjects>;
      readonly changedChannel: RemovedDmChannelChange;
    }
  | { readonly kind: "files-waiting"; readonly files: ReadonlyArray<FileObjects> };

/**
 * Runs one locked batch transaction on one DM conversation being removed.
 * Follows canonical lock order: channel row (2) -> `lockSlackOf` (3) ->
 * `slack_dm_syncs` (11b) -> `slack_links` & `slack_dm_sync_links` (12) ->
 * `slack_messages` (15) -> `slack_files` (15c) -> `message_files` &
 * `messages` tombstones (16).
 */
const removeConversationBatchInTx = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly linkId: string;
    readonly channelId: string;
    readonly createdConversation: boolean;
  },
): Effect.Effect<BatchOutcome, DatabaseError> =>
  Effect.gen(function* () {
    // Step 2: lock channel row first.
    const visibility = yield* lockChannelRow(tx, input.workspaceId, input.channelId);
    // Step 3: acquire workspace Slack lock to serialize against opt-in / discovery.
    yield* lockSlackOf(tx, input.workspaceId);

    // Step 11b: confirm this member is still in `removing` state.
    const [sync] = yield* tx
      .select({ state: slackDmSyncs.state })
      .from(slackDmSyncs)
      .where(
        and(eq(slackDmSyncs.workspaceId, input.workspaceId), eq(slackDmSyncs.userId, input.userId)),
      )
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    if (sync?.state !== "removing") {
      return { kind: "not-removing" as const };
    }

    if (visibility === null) {
      yield* deleteRemovingLinkInTx(tx, input.workspaceId, input.userId, input.linkId);
      return { kind: "done-conversation" as const, removedChannel: false, affectedUsers: [] };
    }

    // Step 12: recheck under BOTH channel lock and Slack lock whether any other participant has DM sync active.
    const [otherActive] = yield* tx
      .select({ userId: slackDmSyncLinks.userId })
      .from(slackDmSyncLinks)
      .innerJoin(
        slackDmSyncs,
        and(
          eq(slackDmSyncs.workspaceId, slackDmSyncLinks.workspaceId),
          eq(slackDmSyncs.userId, slackDmSyncLinks.userId),
          eq(slackDmSyncs.state, "active"),
        ),
      )
      .innerJoin(
        slackLinks,
        and(eq(slackLinks.id, slackDmSyncLinks.linkId), eq(slackLinks.channelId, input.channelId)),
      )
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, input.workspaceId),
          eq(slackDmSyncLinks.state, "active"),
          ne(slackDmSyncLinks.userId, input.userId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (otherActive !== undefined) {
      yield* deleteRemovingLinkInTx(tx, input.workspaceId, input.userId, input.linkId);
      return { kind: "done-conversation" as const, removedChannel: false, affectedUsers: [] };
    }

    // Clear saved boundary/last_seen_ts on inactive link so restarting DM sync imports full 180-day history.
    yield* tx
      .update(slackLinks)
      .set({ boundaryTs: null, lastSeenTs: null })
      .where(
        and(
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.id, input.linkId),
          ne(slackLinks.status, "active"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));

    // Step 15/16: select up to one batch of non-deleted Slack-origin messages in this DM.
    const batch = yield* tx
      .select({
        id: messages.id,
        sequence: messages.sequence,
        authorUserId: messages.authorUserId,
        parentMessageId: messages.parentMessageId,
        alsoInChannel: messages.alsoInChannel,
        fileCount: messages.fileCount,
      })
      .from(messages)
      .innerJoin(
        slackMessages,
        and(
          eq(slackMessages.workspaceId, messages.workspaceId),
          eq(slackMessages.channelId, messages.channelId),
          eq(slackMessages.messageId, messages.id),
          eq(slackMessages.origin, "slack"),
        ),
      )
      .where(
        and(
          eq(messages.workspaceId, input.workspaceId),
          eq(messages.channelId, input.channelId),
          isNull(messages.deletedAt),
        ),
      )
      .orderBy(desc(messages.sequence))
      .limit(dmRemovalBatchSize)
      .pipe(Effect.mapError(toDatabaseError));

    if (batch.length > 0) {
      const batchIds = batch.map((row) => row.id);
      const withFiles = batch.filter((row) => row.fileCount > 0).map((row) => row.id);

      // Step 15: remove `slack_messages` mapping rows before tombstoning `messages` (15 -> 16).
      yield* tx
        .delete(slackMessages)
        .where(
          and(
            eq(slackMessages.workspaceId, input.workspaceId),
            eq(slackMessages.channelId, input.channelId),
            eq(slackMessages.origin, "slack"),
            inArray(slackMessages.messageId, batchIds),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));

      // Step 15c: drop any `slack_files` metadata rows for these messages.
      yield* tx
        .delete(slackFiles)
        .where(inArray(slackFiles.messageId, batchIds))
        .pipe(Effect.mapError(toDatabaseError));

      // Mark copied files `removing` inside the same locked transaction so R2 bytes can be deleted after commit.
      const removedFiles =
        withFiles.length === 0
          ? []
          : yield* tx
              .update(messageFiles)
              .set(markedRemoving)
              .where(
                and(
                  eq(messageFiles.workspaceId, input.workspaceId),
                  eq(messageFiles.channelId, input.channelId),
                  inArray(messageFiles.messageId, withFiles),
                  ne(messageFiles.status, "removing"),
                ),
              )
              .returning(fileObjectColumns)
              .pipe(Effect.mapError(toDatabaseError));

      // Step 16: tombstone via `tombstoneRows` so sequences stay monotonic, replies uncount safely, and caches catch up.
      const tombstoned = yield* tombstoneRows(
        tx,
        { workspaceId: input.workspaceId, channelId: input.channelId, userId: "" },
        batch,
      );
      yield* clearSlackMessageIdentityInTx(tx, input.workspaceId, input.channelId, batchIds);

      return {
        kind: "more" as const,
        files: removedFiles,
        changedChannel: {
          channelId: input.channelId,
          change: tombstoned.change,
          countsChanged: tombstoned.countsChanged,
          mentionsRemoved: tombstoned.mentionsRemoved,
          countedSequence: tombstoned.countedSequence,
        },
      };
    }

    // No live Slack-origin messages remain: drop any leftover `slack_messages` (`origin = 'slack'`) rows
    // (such as retention-tombstoned or skipped markers) and rotate any referenced tombstones'
    // deterministic `client_message_id` (step 15 -> 16) so re-enabling DM sync never hits the unique index.
    const leftoverMapped = yield* tx
      .delete(slackMessages)
      .where(
        and(
          eq(slackMessages.workspaceId, input.workspaceId),
          eq(slackMessages.channelId, input.channelId),
          eq(slackMessages.origin, "slack"),
        ),
      )
      .returning({ messageId: slackMessages.messageId })
      .pipe(Effect.mapError(toDatabaseError));
    const leftoverMessageIds = leftoverMapped
      .map((row) => row.messageId)
      .filter((id): id is string => id !== null);
    yield* clearSlackMessageIdentityInTx(
      tx,
      input.workspaceId,
      input.channelId,
      leftoverMessageIds,
    );

    const [channelRow] = yield* tx
      .select({ peopleKey: channels.peopleKey })
      .from(channels)
      .where(and(eq(channels.workspaceId, input.workspaceId), eq(channels.id, input.channelId)))
      .pipe(Effect.mapError(toDatabaseError));
    const isNotes = channelRow?.peopleKey === peopleKey([input.userId]);

    const [liveMessageLeft] = yield* tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, input.workspaceId),
          eq(messages.channelId, input.channelId),
          isNull(messages.deletedAt),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));

    // Delete empty Slack-created non-notes conversations ONLY after all `removing` file rows are gone.
    if (!isNotes && input.createdConversation && liveMessageLeft === undefined) {
      const stillRemovingFiles = yield* tx
        .select(fileObjectColumns)
        .from(messageFiles)
        .where(
          and(
            eq(messageFiles.workspaceId, input.workspaceId),
            eq(messageFiles.channelId, input.channelId),
            eq(messageFiles.status, "removing"),
          ),
        )
        .limit(dmRemovalBatchSize)
        .pipe(Effect.mapError(toDatabaseError));
      if (stillRemovingFiles.length > 0) {
        return { kind: "files-waiting" as const, files: stillRemovingFiles };
      }

      const memberRows = yield* tx
        .select({ userId: channelMembers.userId })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.workspaceId, input.workspaceId),
            eq(channelMembers.channelId, input.channelId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      yield* deleteRemovingLinkInTx(tx, input.workspaceId, input.userId, input.linkId);
      yield* tx
        .delete(channels)
        .where(and(eq(channels.workspaceId, input.workspaceId), eq(channels.id, input.channelId)))
        .pipe(Effect.mapError(toDatabaseError));
      return {
        kind: "done-conversation" as const,
        removedChannel: true,
        affectedUsers: [...new Set([input.userId, ...memberRows.map((row) => row.userId)])],
      };
    }

    // Surviving conversation (notes space, pre-existing Zeke DM, or DM with Zeke-authored messages):
    // tombstones and history-band placeholder stay so sequence high-water marks never regress.
    yield* deleteRemovingLinkInTx(tx, input.workspaceId, input.userId, input.linkId);
    return {
      kind: "done-conversation" as const,
      removedChannel: false,
      affectedUsers: [],
    };
  });

/**
 * Runs one step (up to `batches` batches of 200 messages) of DM copy
 * removal for `(workspaceId, userId)`.
 */
export const continueSlackDmRemoval = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly batches: number;
}): Effect.Effect<SlackDmRemovalStepResult, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return emptyStep(true);
    }
    const drizzle = drizzleOf(yield* Database);
    const [target] = yield* drizzle
      .select({
        linkId: slackDmSyncLinks.linkId,
        channelId: slackLinks.channelId,
        createdConversation: slackLinks.createdConversation,
      })
      .from(slackDmSyncLinks)
      .leftJoin(slackLinks, eq(slackLinks.id, slackDmSyncLinks.linkId))
      .where(
        and(
          eq(slackDmSyncLinks.workspaceId, input.workspaceId),
          eq(slackDmSyncLinks.userId, input.userId),
          eq(slackDmSyncLinks.state, "removing"),
        ),
      )
      .orderBy(asc(slackDmSyncLinks.updatedAt))
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));

    if (target === undefined) {
      return emptyStep(yield* finishUserRemovalIfEmpty(drizzle, input.workspaceId, input.userId));
    }

    if (target.channelId === null) {
      yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          yield* lockSlackOf(tx, input.workspaceId);
          yield* deleteRemovingLinkInTx(tx, input.workspaceId, input.userId, target.linkId);
        }),
      );
      return emptyStep(yield* finishUserRemovalIfEmpty(drizzle, input.workspaceId, input.userId));
    }

    const targetChannelId = target.channelId;
    const files: Array<FileObjects> = [];
    let changedChannel: RemovedDmChannelChange | null = null;
    let removedChannel = false;
    let affectedUserIds: ReadonlyArray<string> = [];
    let filesWaiting = false;
    let conversationDone = false;
    let abortedByOther = false;

    const maxBatches = Math.max(1, input.batches);
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      const outcome = yield* inTransaction(drizzle, (tx) =>
        removeConversationBatchInTx(tx, {
          workspaceId: input.workspaceId,
          userId: input.userId,
          linkId: target.linkId,
          channelId: targetChannelId,
          createdConversation: target.createdConversation ?? false,
        }),
      );
      if (outcome.kind === "not-removing") {
        // Preserve any already-committed batches' `changedChannels` and `files` instead of discarding them.
        abortedByOther = true;
        break;
      }
      if (outcome.kind === "files-waiting") {
        files.push(...outcome.files);
        filesWaiting = true;
        break;
      }
      if (outcome.kind === "more") {
        files.push(...outcome.files);
        changedChannel =
          changedChannel === null
            ? outcome.changedChannel
            : {
                channelId: outcome.changedChannel.channelId,
                change: Math.max(changedChannel.change, outcome.changedChannel.change),
                countsChanged: changedChannel.countsChanged || outcome.changedChannel.countsChanged,
                mentionsRemoved:
                  changedChannel.mentionsRemoved || outcome.changedChannel.mentionsRemoved,
                countedSequence:
                  changedChannel.countedSequence === null
                    ? outcome.changedChannel.countedSequence
                    : outcome.changedChannel.countedSequence === null
                      ? changedChannel.countedSequence
                      : Math.max(
                          changedChannel.countedSequence,
                          outcome.changedChannel.countedSequence,
                        ),
              };
        // Stop after returning files so the server deletes R2 bytes before we check empty-channel deletion.
        if (outcome.files.length > 0) {
          break;
        }
        continue;
      }
      conversationDone = true;
      if (outcome.removedChannel) {
        removedChannel = true;
        // Channel was deleted: no need to emit MessagesChanged for a deleted channel.
        changedChannel = null;
      }
      affectedUserIds = outcome.affectedUsers;
      break;
    }

    const done =
      abortedByOther ||
      (conversationDone &&
        !filesWaiting &&
        (yield* finishUserRemovalIfEmpty(drizzle, input.workspaceId, input.userId)));

    return {
      done,
      files,
      filesWaiting,
      changedChannels: changedChannel === null ? [] : [changedChannel],
      removedChannelIds: removedChannel ? [targetChannelId] : [],
      affectedUserIds,
    };
  }).pipe(Effect.withSpan("continueSlackDmRemoval"));
