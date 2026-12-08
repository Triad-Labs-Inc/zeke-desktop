import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import {
  readStateOf,
  type UnreadState,
  withChannel,
  type WithReload,
  withUnreadHold,
} from "./unreadLists.ts";

/** Optimistic unread preview computed from loaded messages before `markChannelUnread` answers. */
export interface OptimisticUnreadPosition {
  readonly lastReadSequence: number;
  readonly unreadCount: number;
  readonly mentionCount: number;
}

/** Pre-optimistic baseline saved so a failed `markChannelUnread` rolls back cleanly. */
export interface PendingUnreadMark {
  readonly markId: string;
  /** Whether an optimistic preview was applied (vs. hold-only when no preview was known). */
  readonly hasOptimistic: boolean;
  /** Whether an earlier own mark-unread was confirmed by the server while this newer mark was pending. */
  readonly confirmedSuperseded: boolean;
  readonly previous: {
    readonly lastReadSequence: number;
    readonly unreadCount: number;
    readonly mentionCount: number;
    readonly hiddenUnread: number;
    readonly hiddenMentions: number;
    readonly countedThrough: number;
    readonly newAfterSequence: number | null;
    readonly lineMayStart: boolean;
  };
}

/**
 * Optimistically applies "Mark unread" on channel `key` before the server
 * answers: holds the visit unread, moves the "NEW" line and read position
 * (when `optimistic` is known), updates sidebar unread/mention counts, and
 * records the baseline so {@link withMarkUnreadFailed} can roll back cleanly
 * if the server refuses. Always updates `pendingUnreadMark.markId` so a newer
 * mark supersedes any older in-flight mark even when `optimistic` is absent.
 */
export const withOptimisticMarkUnread = (
  state: UnreadState,
  key: ChannelKey,
  markId: string,
  optimistic?: OptimisticUnreadPosition,
): UnreadState => {
  const held = withUnreadHold(state, key, true);
  const channel = readStateOf(held, key);
  if (channel === undefined) {
    return held;
  }
  const visit =
    held.visit !== undefined && isSameChannel(held.visit.key, key) ? held.visit : undefined;
  const previous = channel.pendingUnreadMark?.previous ?? {
    lastReadSequence: channel.lastReadSequence,
    unreadCount: channel.unreadCount,
    mentionCount: channel.mentionCount,
    hiddenUnread: channel.hiddenUnread,
    hiddenMentions: channel.hiddenMentions,
    countedThrough: channel.countedThrough,
    newAfterSequence: visit?.newAfterSequence ?? null,
    lineMayStart: visit?.lineMayStart ?? false,
  };
  const confirmedSuperseded = channel.pendingUnreadMark?.confirmedSuperseded ?? false;
  const order = held.lastOrder + 1;
  if (optimistic === undefined) {
    return withChannel({ ...held, lastOrder: order }, key, {
      ...channel,
      unreadMarkedAt: order,
      pendingUnreadMark: {
        markId,
        hasOptimistic: channel.pendingUnreadMark?.hasOptimistic ?? false,
        confirmedSuperseded,
        previous,
      },
    });
  }
  const lastReadSequence = Math.max(
    0,
    Math.min(optimistic.lastReadSequence, channel.countedThrough),
  );
  const next = withChannel({ ...held, lastOrder: order }, key, {
    ...channel,
    lastReadSequence,
    unreadCount: Math.min(Math.max(0, optimistic.unreadCount), unreadCountCap),
    mentionCount: Math.min(Math.max(0, optimistic.mentionCount), unreadCountCap),
    hiddenUnread: 0,
    hiddenMentions: 0,
    markBlocked: false,
    unreadMarkedAt: order,
    pendingUnreadMark: {
      markId,
      hasOptimistic: true,
      confirmedSuperseded,
      previous,
    },
  });
  return visit === undefined
    ? next
    : {
        ...next,
        visit: {
          ...visit,
          lineMayStart: false,
          newAfterSequence: lastReadSequence,
          holdUnread: true,
        },
      };
};

/**
 * Rolls back an optimistic "Mark unread" when the server refuses it (or no
 * session token is available). Ignored if a newer optimistic mark unread
 * superseded `markId`.
 */
export const withMarkUnreadFailed = (
  state: UnreadState,
  key: ChannelKey,
  markId: string,
): WithReload => {
  const channel = readStateOf(state, key);
  if (channel === undefined) {
    return { state: withUnreadHold(state, key, false), needsReload: false };
  }
  const pending = channel.pendingUnreadMark;
  if (pending === undefined) {
    return { state: withUnreadHold(state, key, false), needsReload: false };
  }
  if (pending.markId !== markId) {
    return { state, needsReload: false };
  }
  if (!pending.hasOptimistic) {
    const cleared = withChannel(state, key, { ...channel, pendingUnreadMark: undefined });
    return {
      state: withUnreadHold(cleared, key, false),
      needsReload: pending.confirmedSuperseded,
    };
  }
  const { previous } = pending;
  const next = withChannel(state, key, {
    ...channel,
    lastReadSequence: Math.max(previous.lastReadSequence, channel.confirmedReadSequence),
    unreadCount: previous.unreadCount,
    mentionCount: previous.mentionCount,
    hiddenUnread: previous.hiddenUnread,
    hiddenMentions: previous.hiddenMentions,
    pendingUnreadMark: undefined,
  });
  const visit = next.visit;
  const restored =
    visit !== undefined && isSameChannel(visit.key, key)
      ? {
          ...next,
          visit: {
            ...visit,
            lineMayStart: previous.lineMayStart,
            newAfterSequence: previous.newAfterSequence,
            holdUnread: false,
          },
        }
      : next;
  return {
    state: restored,
    needsReload:
      channel.countedThrough > previous.countedThrough ||
      channel.confirmedReadSequence > previous.lastReadSequence ||
      pending.confirmedSuperseded,
  };
};
