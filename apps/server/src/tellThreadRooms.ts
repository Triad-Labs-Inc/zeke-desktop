import type { ChannelAccess, ThreadSeen } from "@zeke/db";
import { Effect } from "effect";
import { Rooms } from "./Rooms.ts";

/**
 * What a thread's follower changed, told only to their own connections:
 * a seen position (`messageRoutes.ts`) and a follow (`threadRoutes.ts`).
 * Kept apart from `tellRooms.ts`, which holds every notice to others.
 */

/**
 * The person moved their seen position in a thread: their own other
 * computers hear it (`ThreadRead`), so the thread's "New" clears there
 * too. Nobody else hears it.
 */
export const tellThreadRead = (access: ChannelAccess, seen: ThreadSeen) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ThreadRead",
      userId: access.userId,
      channelId: access.channelId,
      parentMessageId: seen.parentMessageId,
      lastSeenSequence: seen.lastSeenSequence,
    });
  });

/**
 * The person followed or unfollowed a thread: their own other computers
 * hear it (`ThreadFollow`), so its state there follows at once. Nobody
 * else hears it.
 */
export const tellThreadFollow = (access: ChannelAccess, seen: ThreadSeen) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ThreadFollow",
      userId: access.userId,
      channelId: access.channelId,
      parentMessageId: seen.parentMessageId,
      following: seen.following,
      lastSeenSequence: seen.lastSeenSequence,
    });
  });
