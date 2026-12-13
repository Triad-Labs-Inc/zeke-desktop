import { grantsDmSync } from "@zeke/shared/slackDms";
import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRows } from "../channelRowLock.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  isSlackDmChannel,
  slackAccounts,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
import { type MergedSlackDm, mergeSlackDmInTx } from "./slackDmMerge.ts";
import { lockSlackOf } from "./slackLock.ts";
import { activeMember, conversationPeopleKey, lockMemberRows, uuidShape } from "../workspaces.ts";

/**
 * Promotes matched Slack-only teammates from `conversation_slack_people`
 * into `conversation_people` when a Slack person in an existing synced DM
 * becomes matched to an active Zeke workspace member (by email, connecting
 * their own Slack account, or an admin match).
 *
 * Behaviour:
 * - Runs in its own per-conversation transaction AFTER a match commits,
 *   bounded to `limit` conversations per pass.
 * - Canonical lock order (matching `slackConnections.ts`): member rows of
 *   the conversation's people and the candidates (1) -> channel row, plus
 *   the colliding one's in `id` order (2) -> `lockSlackOf` (3) ->
 *   `slack_people` share (8) -> `slack_dm_syncs` share (11b). Re-reads
 *   every participant match and active membership inside the transaction
 *   under `lockSlackOf` so stale pre-read matches can never grant DM
 *   access.
 * - Preserves DM privacy isolation: if the newly matched Zeke member has
 *   NOT turned DM sync on (`slack_dm_syncs.state != 'active'`), they are
 *   inserted into `conversation_people` with `pending_slack_dm = true` and
 *   NO `channel_members` row; if they DO have DM sync active, they get
 *   `pending_slack_dm = false` and a `channel_members` row immediately.
 * - Updates `channels.people_key` to the canonical mixed/Zeke key. When
 *   another conversation already holds that key (the Zeke DM of the same
 *   people), the transaction runs again holding both channel rows, in `id`
 *   order, and merges the Slack DM into it (`slackDmMerge.ts`), or skips
 *   when that would lose anything.
 */

const peopleKeyIndex = "channels_workspace_id_people_key_idx";

/**
 * Transactions per conversation: a first, one more holding the colliding
 * conversation found, and one if that changed in between.
 */
const promotionTries = 3;

/** Default maximum conversations promoted per pass. */
const defaultPromotionLimit = 50;

export interface PromotedSlackPeopleResult {
  readonly promotedConversations: ReadonlyArray<string>;
  readonly revealedUserIds: ReadonlyArray<string>;
  /** Slack DMs merged into the Zeke DM of the same people (`slackDmMerge.ts`). */
  readonly merged: ReadonlyArray<MergedSlackDm>;
  /** Cursor to continue from when more eligible conversations may remain; `null` when exhausted. */
  readonly nextChannelId: string | null;
}

type PromotionOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "promoted"; readonly revealed: ReadonlyArray<string> }
  | { readonly kind: "merged"; readonly merged: MergedSlackDm }
  | { readonly kind: "retry"; readonly collidingChannelId: string };

const skipped: PromotionOutcome = { kind: "skipped" };

/**
 * One conversation's promotion, in its own transaction.
 * `collidingChannelId` is the conversation found holding the people key
 * last time, whose row this one locks too, in `id` order, before the Slack
 * lock; finding another answers `retry` with it, writing nothing.
 */
const promoteOneInTx = (
  drizzle: EffectPgDatabase,
  input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly candidateMatchedUserIds: ReadonlyArray<string>;
    readonly collidingChannelId: string | null;
  },
): Effect.Effect<PromotionOutcome, DatabaseError> =>
  inTransaction(drizzle, (tx) =>
    Effect.gen(function* () {
      const { workspaceId, channelId } = input;
      // A plain read, so a merge can lock the member rows of the whole set of people;
      // checked again under the locks below.
      const peopleBefore = yield* tx
        .select({ userId: conversationPeople.userId })
        .from(conversationPeople)
        .where(
          and(
            eq(conversationPeople.workspaceId, workspaceId),
            eq(conversationPeople.channelId, channelId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));

      // Step 1: lock member rows (the candidates and the conversation's people) and keep
      // ONLY active candidates (canonical lock order).
      const lockedMembers = yield* lockMemberRows(tx, workspaceId, [
        ...new Set([...input.candidateMatchedUserIds, ...peopleBefore.map((row) => row.userId)]),
      ]);
      const activeUserSet = new Set(
        lockedMembers.filter((member) => member.isActive).map((member) => member.userId),
      );
      const activeCandidates = new Set(
        input.candidateMatchedUserIds.filter((userId) => activeUserSet.has(userId)),
      );
      if (activeCandidates.size === 0) {
        return skipped;
      }
      // Step 2: lock the channel row, and the colliding one's.
      const lockedChannels = yield* lockChannelRows(
        tx,
        workspaceId,
        input.collidingChannelId === null ? [channelId] : [channelId, input.collidingChannelId],
      );
      if (!lockedChannels.has(channelId)) {
        return skipped;
      }
      // Step 3: workspace Slack lock serializes against concurrent match changes.
      yield* lockSlackOf(tx, workspaceId);

      // Step 8: re-read current conversation Slack people & their matches FOR SHARE under lock.
      const currentSlack = yield* tx
        .select({
          slackPersonId: conversationSlackPeople.slackPersonId,
          matchedUserId: slackPeople.matchedUserId,
        })
        .from(conversationSlackPeople)
        .innerJoin(
          slackPeople,
          and(
            eq(slackPeople.id, conversationSlackPeople.slackPersonId),
            eq(slackPeople.workspaceId, conversationSlackPeople.workspaceId),
          ),
        )
        .where(
          and(
            eq(conversationSlackPeople.workspaceId, workspaceId),
            eq(conversationSlackPeople.channelId, channelId),
          ),
        )
        .orderBy(asc(slackPeople.id))
        .for("share")
        .pipe(Effect.mapError(toDatabaseError));

      // Promote ONLY matches whose member row was locked and verified active in Step 1.
      const toPromote = currentSlack.filter(
        (row): row is { readonly slackPersonId: string; readonly matchedUserId: string } =>
          row.matchedUserId !== null && activeCandidates.has(row.matchedUserId),
      );
      if (toPromote.length === 0) {
        return skipped;
      }

      // Step 11b: read active DM syncs for the matched users under lock.
      const matchedIds = [...new Set(toPromote.map((entry) => entry.matchedUserId))];
      const activeSyncSet = new Set(
        (yield* tx
          .select({ userId: slackDmSyncs.userId })
          .from(slackDmSyncs)
          .where(
            and(
              eq(slackDmSyncs.workspaceId, workspaceId),
              inArray(slackDmSyncs.userId, matchedIds),
              eq(slackDmSyncs.state, "active"),
            ),
          )
          .for("share")
          .pipe(Effect.mapError(toDatabaseError))).map((row) => row.userId),
      );

      const currentUsers = yield* tx
        .select({ userId: conversationPeople.userId })
        .from(conversationPeople)
        .where(
          and(
            eq(conversationPeople.workspaceId, workspaceId),
            eq(conversationPeople.channelId, channelId),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));

      const promotedSlackIdSet = new Set(toPromote.map((entry) => entry.slackPersonId));
      const remainingSlackIds = currentSlack
        .map((entry) => entry.slackPersonId)
        .filter((id) => !promotedSlackIdSet.has(id));
      const existingUserSet = new Set(currentUsers.map((entry) => entry.userId));
      const allUserIds = [...new Set([...existingUserSet, ...matchedIds])];
      const nextKey = conversationPeopleKey({
        userIds: allUserIds,
        slackPersonIds: remainingSlackIds,
      });

      const [collision] = yield* tx
        .select({ id: channels.id })
        .from(channels)
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            eq(channels.kind, "conversation"),
            eq(channels.peopleKey, nextKey),
            ne(channels.id, channelId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(toDatabaseError));
      if (collision !== undefined) {
        if (!lockedChannels.has(collision.id)) {
          return { kind: "retry", collidingChannelId: collision.id } as const;
        }
        // Every person of the set must be an active member whose row step 1 holds.
        if (!allUserIds.every((userId) => activeUserSet.has(userId))) {
          return skipped;
        }
        const mergedDm = yield* mergeSlackDmInTx(tx, {
          workspaceId,
          fromChannelId: channelId,
          intoChannelId: collision.id,
          userIds: allUserIds,
        });
        return mergedDm === undefined ? skipped : ({ kind: "merged", merged: mergedDm } as const);
      }

      yield* tx
        .delete(conversationSlackPeople)
        .where(
          and(
            eq(conversationSlackPeople.workspaceId, workspaceId),
            eq(conversationSlackPeople.channelId, channelId),
            inArray(conversationSlackPeople.slackPersonId, [...promotedSlackIdSet]),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));

      const newUserIds = matchedIds.filter((userId) => !existingUserSet.has(userId));
      const revealed = newUserIds.filter((userId) => activeSyncSet.has(userId));
      if (newUserIds.length > 0) {
        yield* tx
          .insert(conversationPeople)
          .values(
            newUserIds.map((matchedUserId) => ({
              workspaceId,
              channelId,
              userId: matchedUserId,
              pendingSlackDm: !activeSyncSet.has(matchedUserId),
            })),
          )
          .onConflictDoNothing()
          .pipe(Effect.mapError(toDatabaseError));
      }
      if (revealed.length > 0) {
        yield* tx
          .insert(channelMembers)
          .values(
            revealed.map((matchedUserId) => ({
              workspaceId,
              channelId,
              userId: matchedUserId,
            })),
          )
          .onConflictDoNothing()
          .pipe(Effect.mapError(toDatabaseError));

        // Also register `slack_dm_sync_links` (`active`) for newly revealed active DM
        // syncers who have connected DM scopes and have not stopped this Slack DM, so
        // outbound parity (`dmOutboundAllowedSql`), `canStop`, and read marks work immediately.
        const [workspace] = yield* tx
          .select({
            status: slackWorkspaces.status,
            slackTeamId: slackWorkspaces.slackTeamId,
            allowDmSync: slackWorkspaces.allowDmSync,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace?.status === "connected" && workspace.allowDmSync) {
          const [activeLink] = yield* tx
            .select({
              id: slackLinks.id,
              slackChannelId: slackLinks.slackChannelId,
            })
            .from(slackLinks)
            .innerJoin(
              slackChannels,
              and(
                eq(slackChannels.workspaceId, slackLinks.workspaceId),
                eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
                isSlackDmChannel,
              ),
            )
            .where(
              and(
                eq(slackLinks.workspaceId, workspaceId),
                eq(slackLinks.channelId, channelId),
                eq(slackLinks.status, "active"),
              ),
            )
            .for("update", { of: slackLinks })
            .pipe(Effect.mapError(toDatabaseError));
          if (activeLink !== undefined) {
            const scopedAccounts = yield* tx
              .select({ userId: slackAccounts.userId, scopes: slackAccounts.scopes })
              .from(slackAccounts)
              .where(
                and(
                  eq(slackAccounts.workspaceId, workspaceId),
                  eq(slackAccounts.slackTeamId, workspace.slackTeamId),
                  eq(slackAccounts.status, "connected"),
                  isNotNull(slackAccounts.tokenCiphertext),
                  inArray(slackAccounts.userId, revealed),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
            const stoppedRows = yield* tx
              .select({ userId: slackDmSyncLinks.userId })
              .from(slackDmSyncLinks)
              .where(
                and(
                  eq(slackDmSyncLinks.workspaceId, workspaceId),
                  eq(slackDmSyncLinks.slackChannelId, activeLink.slackChannelId),
                  eq(slackDmSyncLinks.state, "stopped"),
                  inArray(slackDmSyncLinks.userId, revealed),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
            const stoppedSet = new Set(stoppedRows.map((row) => row.userId));
            const linkUserIds = scopedAccounts
              .filter((row) => grantsDmSync(row.scopes) && !stoppedSet.has(row.userId))
              .map((row) => row.userId);
            if (linkUserIds.length > 0) {
              yield* tx
                .insert(slackDmSyncLinks)
                .values(
                  linkUserIds.map((userId) => ({
                    workspaceId,
                    userId,
                    linkId: activeLink.id,
                    slackChannelId: activeLink.slackChannelId,
                    state: "active" as const,
                  })),
                )
                .onConflictDoNothing()
                .pipe(Effect.mapError(toDatabaseError));
            }
          }
        }
      }

      yield* tx
        .update(channels)
        .set({ peopleKey: nextKey })
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)))
        .pipe(Effect.mapError(toDatabaseError));

      return { kind: "promoted", revealed } as const;
    }),
  );

export const promoteMatchedSlackPeople = (
  workspaceId: string,
  options: { readonly limit?: number; readonly afterChannelId?: string } = {},
): Effect.Effect<PromotedSlackPeopleResult, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId)) {
      return { promotedConversations: [], revealedUserIds: [], merged: [], nextChannelId: null };
    }
    const limit = Math.max(1, options.limit ?? defaultPromotionLimit);
    const afterChannelId =
      options.afterChannelId !== undefined && uuidShape.test(options.afterChannelId)
        ? options.afterChannelId
        : undefined;
    const drizzle = drizzleOf(yield* Database);
    const pages = yield* drizzle
      .select({
        channelId: conversationSlackPeople.channelId,
        matchedUserIds: sql<
          ReadonlyArray<string>
        >`array_agg(distinct ${slackPeople.matchedUserId})`,
      })
      .from(conversationSlackPeople)
      .innerJoin(
        slackPeople,
        and(
          eq(slackPeople.id, conversationSlackPeople.slackPersonId),
          eq(slackPeople.workspaceId, conversationSlackPeople.workspaceId),
          isNotNull(slackPeople.matchedUserId),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(
        and(
          eq(conversationSlackPeople.workspaceId, workspaceId),
          afterChannelId === undefined
            ? undefined
            : gt(conversationSlackPeople.channelId, afterChannelId),
        ),
      )
      .groupBy(conversationSlackPeople.channelId)
      .orderBy(asc(conversationSlackPeople.channelId))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));

    if (pages.length === 0) {
      return { promotedConversations: [], revealedUserIds: [], merged: [], nextChannelId: null };
    }
    const lastChannelId = pages.at(-1)?.channelId ?? null;

    const promotedConversations: Array<string> = [];
    const revealedUserIds = new Set<string>();
    const merged: Array<MergedSlackDm> = [];

    for (const { channelId, matchedUserIds: candidateMatchedUserIds } of pages) {
      let collidingChannelId: string | null = null;
      for (let tries = 0; tries < promotionTries; tries += 1) {
        const outcome: PromotionOutcome = yield* promoteOneInTx(drizzle, {
          workspaceId,
          channelId,
          candidateMatchedUserIds,
          collidingChannelId,
        }).pipe(
          Effect.catchIf(
            (error) => isUniqueViolation(error, peopleKeyIndex),
            () => Effect.succeed(skipped),
          ),
        );
        if (outcome.kind === "retry") {
          collidingChannelId = outcome.collidingChannelId;
          continue;
        }
        if (outcome.kind === "promoted") {
          promotedConversations.push(channelId);
          for (const userId of outcome.revealed) {
            revealedUserIds.add(userId);
          }
        } else if (outcome.kind === "merged") {
          merged.push(outcome.merged);
        }
        break;
      }
    }

    return {
      promotedConversations,
      revealedUserIds: [...revealedUserIds],
      merged,
      nextChannelId: pages.length >= limit ? lastChannelId : null,
    };
  }).pipe(Effect.withSpan("promoteMatchedSlackPeople"));

/**
 * Lists connected workspaces that still have matched active members in
 * `conversation_slack_people`, ordered by `workspace_id` with optional keyset
 * pagination (`afterWorkspaceId`), so the hourly sweep reaches every pending
 * workspace even if earlier workspaces retain persistent key collisions.
 */
export const listWorkspacesWithPendingDmPromotion = (input: {
  readonly limit: number;
  readonly afterWorkspaceId?: string;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const only = input.onlyWorkspaceIds?.filter((id) => uuidShape.test(id));
    if (only !== undefined && only.length === 0) {
      return [];
    }
    const afterWorkspaceId =
      input.afterWorkspaceId !== undefined && uuidShape.test(input.afterWorkspaceId)
        ? input.afterWorkspaceId
        : undefined;
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .selectDistinct({ workspaceId: conversationSlackPeople.workspaceId })
      .from(conversationSlackPeople)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, conversationSlackPeople.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .innerJoin(
        slackPeople,
        and(
          eq(slackPeople.workspaceId, conversationSlackPeople.workspaceId),
          eq(slackPeople.id, conversationSlackPeople.slackPersonId),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(
        and(
          isNotNull(slackPeople.matchedUserId),
          afterWorkspaceId === undefined
            ? undefined
            : gt(conversationSlackPeople.workspaceId, afterWorkspaceId),
          only === undefined ? undefined : inArray(conversationSlackPeople.workspaceId, only),
        ),
      )
      .orderBy(asc(conversationSlackPeople.workspaceId))
      .limit(Math.max(1, input.limit))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listWorkspacesWithPendingDmPromotion"));
