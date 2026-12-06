import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { channelFavorites, channelMembers, channels, workspaceMembers } from "./schema.ts";
import { activeMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Favorites: the channels and conversations a person starred, shown in
 * their own sidebar's "Favorites". They belong to the person, so only the
 * person's own rows are read or written, and a list reads them beside the
 * channel or conversation (`isFavorite` in `channels.ts` and
 * `conversations.ts`), never one query per row.
 */

/**
 * Stars (`favorite`) or unstars the channel or conversation `access`
 * names for the person, and answers what is stored. Starring a starred one,
 * or unstarring one that is not, succeeds and changes nothing.
 *
 * Only someone in the channel has favorites there: someone who only sees a
 * public channel fails with {@link WorkspaceRoleNotAllowed}, the tag every
 * refused channel action uses. The transaction reads the person's
 * `channel_members` row again with their active `workspace_members` row,
 * and holds a share lock on the first, so someone removed, or a guest
 * whose end date passed, since `access` was read fails the same way, and
 * nobody can leave the channel until the write is done.
 */
export const setChannelFavorite = (
  access: ChannelAccess,
  favorite: boolean,
): Effect.Effect<boolean, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!access.isInChannel) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Follow the package lock order (workspaces.ts): lock the channel row
        // (step 3) before `channel_members` (step 4), so starring never
        // deadlocks with a concurrent leave/delete that locks `channels` first.
        const [channelRow] = yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
          )
          .for("key share")
          .pipe(Effect.mapError(toDatabaseError));
        if (channelRow === undefined) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [inChannel] = yield* tx
          .select({ userId: channelMembers.userId })
          .from(channelMembers)
          .innerJoin(
            workspaceMembers,
            and(
              eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
              eq(workspaceMembers.userId, channelMembers.userId),
            ),
          )
          .where(
            and(
              eq(channelMembers.workspaceId, access.workspaceId),
              eq(channelMembers.channelId, access.channelId),
              eq(channelMembers.userId, access.userId),
              activeMember,
            ),
          )
          .for("share", { of: channelMembers })
          .pipe(Effect.mapError(toDatabaseError));
        if (inChannel === undefined) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (favorite) {
          yield* tx
            .insert(channelFavorites)
            .values({
              channelId: access.channelId,
              workspaceId: access.workspaceId,
              userId: access.userId,
            })
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));
        } else {
          yield* tx
            .delete(channelFavorites)
            .where(
              and(
                eq(channelFavorites.workspaceId, access.workspaceId),
                eq(channelFavorites.channelId, access.channelId),
                eq(channelFavorites.userId, access.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return favorite;
      }),
    );
  }).pipe(Effect.withSpan("setChannelFavorite"));
