import type { ChannelAccess, ThreadSeen } from "@zeke/db";
import { Effect } from "effect";
import { Rooms } from "./Rooms.ts";

/**
 * What a person changed of their own, told only to their own connections
 * so their other computers follow: a thread's seen position
 * (`messageRoutes.ts`), a follow (`threadRoutes.ts`), Inbox items read
 * (`inboxRoutes.ts`), saved items (`savedItemRoutes.ts`, and the
 * reminder sweep) and drafts (`draftRoutes.ts`, and a send). Kept apart
 * from `tellRooms.ts`, which holds every notice to others.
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

/**
 * The person marked Inbox items read: their own other computers hear it
 * (`InboxChanged`), so they read the Inbox again. Nobody else hears it.
 */
export const tellInboxChanged = (owner: {
  readonly workspaceId: string;
  readonly userId: string;
}) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(owner.workspaceId, { kind: "InboxChanged", userId: owner.userId });
  });

/**
 * The person's saved items changed, or one of their reminders fired
 * (`remindedItemId`): their own connections hear `SavedItemsChanged` with
 * their due count, so their other computers follow. Nobody else hears it.
 */
export const tellSavedItemsChanged = (
  owner: { readonly workspaceId: string; readonly userId: string },
  dueCount: number,
  remindedItemId: string | null = null,
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(owner.workspaceId, {
      kind: "SavedItemsChanged",
      userId: owner.userId,
      dueCount,
      remindedItemId,
    });
  });

/**
 * The person's draft was saved at `updatedAt`, or sent or deleted (`null`):
 * their own connections hear `MessageDraftChanged`. Nobody else learns that
 * anyone has a draft, and the room gets neither its text nor its place.
 */
export const tellMessageDraftChanged = (
  owner: { readonly workspaceId: string; readonly userId: string },
  draftId: string,
  updatedAt: Date | null,
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(owner.workspaceId, {
      kind: "MessageDraftChanged",
      userId: owner.userId,
      draftId: draftId.toLowerCase(),
      updatedAt: updatedAt === null ? null : updatedAt.toISOString(),
    });
  });
