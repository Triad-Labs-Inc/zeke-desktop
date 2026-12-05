import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  toDatabaseError,
} from "../Database.ts";
import { lockChannelRow } from "../channelRowLock.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  slackDmSyncs,
  slackPeople,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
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
 * - Canonical lock order (matching `slackConnections.ts`): channel row (2)
 *   -> `lockSlackOf` (3) -> `slack_people` share (8) -> `slack_dm_syncs`
 *   share (11b). Re-reads every participant match and active membership
 *   inside the transaction under `lockSlackOf` so stale pre-read matches
 *   can never grant DM access.
 * - Preserves DM privacy isolation: if the newly matched Zeke member has
 *   NOT turned DM sync on (`slack_dm_syncs.state != 'active'`), they are
 *   inserted into `conversation_people` with `pending_slack_dm = true` and
 *   NO `channel_members` row; if they DO have DM sync active, they get
 *   `pending_slack_dm = false` and a `channel_members` row immediately.
 * - Updates `channels.people_key` to the canonical mixed/Zeke key; skips
 *   safely if another conversation in the workspace already holds that key.
 */

const peopleKeyIndex = "channels_workspace_id_people_key_idx";

/** Default maximum conversations promoted per pass. */
const defaultPromotionLimit = 50;

export interface PromotedSlackPeopleResult {
  readonly promotedConversations: ReadonlyArray<string>;
  readonly revealedUserIds: ReadonlyArray<string>;
  /** Cursor to continue from when more eligible conversations may remain; `null` when exhausted. */
  readonly nextChannelId: string | null;
}

export const promoteMatchedSlackPeople = (
  workspaceId: string,
  options: { readonly limit?: number; readonly afterChannelId?: string } = {},
): Effect.Effect<PromotedSlackPeopleResult, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId)) {
      return { promotedConversations: [], revealedUserIds: [], nextChannelId: null };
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
      return { promotedConversations: [], revealedUserIds: [], nextChannelId: null };
    }
    const lastChannelId = pages.at(-1)?.channelId ?? null;

    const promotedConversations: Array<string> = [];
    const revealedUserIds = new Set<string>();

    for (const { channelId, matchedUserIds: candidateMatchedUserIds } of pages) {
      const outcome = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          // Step 1: lock candidate member rows and keep ONLY active members (canonical lock order).
          const lockedMembers = yield* lockMemberRows(tx, workspaceId, candidateMatchedUserIds);
          const lockedMemberSet = new Set(
            lockedMembers.filter((member) => member.isActive).map((member) => member.userId),
          );
          if (lockedMemberSet.size === 0) {
            return { promoted: false, revealed: [] as Array<string> };
          }
          // Step 2: lock channel row.
          const visibility = yield* lockChannelRow(tx, workspaceId, channelId);
          if (visibility === null) {
            return { promoted: false, revealed: [] as Array<string> };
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
              row.matchedUserId !== null && lockedMemberSet.has(row.matchedUserId),
          );
          if (toPromote.length === 0) {
            return { promoted: false, revealed: [] as Array<string> };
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

          // Skip safely if another conversation in the workspace already holds `nextKey`.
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
            return { promoted: false, revealed: [] as Array<string> };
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
          }

          yield* tx
            .update(channels)
            .set({ peopleKey: nextKey })
            .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)))
            .pipe(Effect.mapError(toDatabaseError));

          return { promoted: true, revealed };
        }),
      ).pipe(
        Effect.catchIf(
          (error) => isUniqueViolation(error, peopleKeyIndex),
          () => Effect.succeed({ promoted: false, revealed: [] as Array<string> }),
        ),
      );

      if (outcome.promoted) {
        promotedConversations.push(channelId);
        for (const userId of outcome.revealed) {
          revealedUserIds.add(userId);
        }
      }
    }

    return {
      promotedConversations,
      revealedUserIds: [...revealedUserIds],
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
