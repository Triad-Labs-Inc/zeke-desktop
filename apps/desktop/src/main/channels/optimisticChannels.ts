import type { ChannelView } from "@zeke/shared";
import {
  addChannel,
  addConversation,
  channelOf,
  type ChannelsState,
  type RememberedChannel,
  removeChannel,
  replaceChannel,
  type StartedChannelsLoad,
  startLoad,
  updateBrowseChannel,
  withBumpedChannelVersion,
  withHiddenConversation,
  withoutHideOut,
} from "./channelLists.ts";
import { rememberChoice, selectedChannelId } from "./viewedChannels.ts";

/**
 * Pure optimistic transitions and race-safe rollbacks for `Channels`:
 * hiding a conversation, starring/unstarring, leaving, joining, and
 * single-field channel edits (`rename`, `setDescription`, `setArchived`).
 *
 * Each preview drops any earlier in-flight list load (`load: undefined`) so
 * a stale server list cannot flicker the change back; `Channels` tracks
 * whether a load was dropped and starts a replacement load if rollback leaves
 * the workspace in `status: "loading"`.
 */

/**
 * Marks `channelId` of the person's list starred (`favorite`) or not, as
 * the person asked or the server answered; the same state when it already
 * is, or when the list lacks it. Nothing else moves: Favorites is the
 * window's grouping of the same list.
 */
export const setFavoriteHere = (
  state: ChannelsState,
  channelId: string,
  favorite: boolean,
): ChannelsState => {
  const channel = state.channels.find((candidate) => candidate.id === channelId);
  if (channel === undefined || (channel.isFavorite === true) === favorite) {
    return state;
  }
  return {
    ...state,
    channels: state.channels.map((candidate) =>
      candidate.id === channelId ? { ...candidate, isFavorite: favorite } : candidate,
    ),
  };
};

/**
 * Sets the count of pins of `channelId` (`ChannelView.pinnedCount`) as the
 * room or a pin's answer said it, wherever the state holds it: the list,
 * the hidden conversations, and the channel being viewed. The same state
 * when nothing changes.
 */
export const setPinnedCountHere = (
  state: ChannelsState,
  channelId: string,
  pinnedCount: number,
): ChannelsState => {
  const withCount = (channel: ChannelView) =>
    channel.id === channelId && (channel.pinnedCount ?? 0) !== pinnedCount
      ? { ...channel, pinnedCount }
      : channel;
  const changes = (list: ReadonlyArray<ChannelView>) =>
    list.some((channel) => withCount(channel) !== channel);
  const viewed = state.viewedChannel === null ? null : withCount(state.viewedChannel);
  if (
    !changes(state.channels) &&
    !changes(state.hiddenConversations) &&
    viewed === state.viewedChannel
  ) {
    return state;
  }
  return {
    ...state,
    channels: state.channels.map(withCount),
    hiddenConversations: state.hiddenConversations.map(withCount),
    viewedChannel: viewed,
  };
};

/**
 * Optimistically stars or unstars `channelId`, dropping any earlier in-flight
 * list load so a stale list cannot flicker the star back.
 */
export const setFavoriteOptimistically = (
  state: ChannelsState,
  channelId: string,
  favorite: boolean,
): readonly [boolean | undefined, ChannelsState] => {
  const channel = state.channels.find((candidate) => candidate.id === channelId);
  if (channel === undefined) {
    return [undefined, state];
  }
  const before = channel.isFavorite === true;
  if (before === favorite) {
    return [undefined, state];
  }
  return [before, setFavoriteHere({ ...state, load: undefined }, channelId, favorite)];
};

/** Reverts an optimistic star change only if the channel still holds `expected`. */
export const restoreFavoriteIfUnchanged = (
  state: ChannelsState,
  channelId: string,
  expected: boolean,
  before: boolean,
): ChannelsState => {
  const channel = state.channels.find((candidate) => candidate.id === channelId);
  if (channel === undefined || (channel.isFavorite === true) !== expected) {
    return state;
  }
  return setFavoriteHere(state, channelId, before);
};

/**
 * Optimistically hides `channelId` as soon as the person asks: removes it
 * from the sidebar list (advancing selection cleanly), records it in
 * `hiddenConversations`, snapshots it in `hidesOut` for rollback, and drops
 * any earlier in-flight list load so a stale response cannot put it back.
 */
export const startHide = (state: ChannelsState, channelId: string): ChannelsState => {
  const hidden = state.channels.find((channel) => channel.id === channelId);
  if (hidden === undefined || hidden.conversation === null) {
    return state;
  }
  const hidesOut = new Map(state.hidesOut);
  hidesOut.set(channelId, hidden);
  const [, removed] = removeChannel({ ...state, load: undefined }, channelId);
  return {
    ...removed,
    hidesOut,
    hiddenConversations: withHiddenConversation(removed.hiddenConversations, hidden),
  };
};

/**
 * The server confirmed the hide of `channelId`. Clears its pending snapshot
 * and starts a canonical reload once no other optimistic hides remain in
 * flight (preventing an intermediate reload from flickering a sibling hide).
 */
export const finishHide = (
  state: ChannelsState,
  channelId: string,
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const hidesOut = withoutHideOut(state.hidesOut, channelId);
  if (hidesOut.size > 0) {
    return [undefined, { ...state, hidesOut, needsReloadAfterHide: true }];
  }
  return startLoad({ ...state, hidesOut, needsReloadAfterHide: false });
};

/**
 * The server refused the hide of `channelId`. Restores the conversation from
 * its `hidesOut` snapshot only if nothing newer (a live reload, a message
 * bump, a re-open, or `ChannelNotFound` removal) has already settled it.
 */
export const rollbackHide = (
  state: ChannelsState,
  channelId: string,
  restartIfLoading = false,
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const snapshot = state.hidesOut.get(channelId);
  const hidesOut = withoutHideOut(state.hidesOut, channelId);
  let next: ChannelsState = { ...state, hidesOut };
  if (snapshot !== undefined && !state.channels.some((channel) => channel.id === channelId)) {
    next = addConversation(next, snapshot);
    if (next.viewedChannel?.id === channelId) {
      next = { ...next, viewedChannel: null };
    }
  }
  if (
    hidesOut.size === 0 &&
    (next.needsReloadAfterHide || (restartIfLoading && next.load === undefined))
  ) {
    return startLoad({ ...next, needsReloadAfterHide: false });
  }
  return [undefined, next];
};

/**
 * Optimistically removes `channelId` when the person leaves it: advances
 * selection, updates Browse to show it unjoined, increments `listVersion` so
 * a concurrent join cannot clobber it, and drops any earlier in-flight load.
 */
export const leaveChannelHere = (state: ChannelsState, channelId: string): ChannelsState => {
  const channel = state.channels.find((candidate) => candidate.id === channelId);
  if (channel === undefined || channel.conversation !== null) {
    return state;
  }
  return {
    ...state,
    channels: state.channels.filter((candidate) => candidate.id !== channelId),
    channelVersions: withBumpedChannelVersion(state.channelVersions, channelId),
    load: undefined,
    people: state.people?.channelId === channelId ? null : state.people,
    browse: updateBrowseChannel(state.browse, channelId, (candidate) => ({
      ...candidate,
      isInChannel: false,
      memberCount: Math.max(0, candidate.memberCount - 1),
    })),
  };
};

/** Restores a channel optimistically left if the server refused the leave. */
export const restoreLeftChannel = (state: ChannelsState, before: ChannelView): ChannelsState => {
  const restored = addChannel(state, before);
  return {
    ...restored,
    // Clear viewedChannel if the person clicked Preview on the channel while leave was in flight.
    viewedChannel: restored.viewedChannel?.id === before.id ? null : restored.viewedChannel,
    browse: updateBrowseChannel(restored.browse, before.id, () => before),
  };
};

/** Snapshot needed to roll back an optimistic join without clobbering later navigation. */
export interface OptimisticJoinSnapshot {
  readonly channel: ChannelView;
  readonly remembered: ReadonlyArray<RememberedChannel>;
  readonly viewedChannel: ChannelView | null;
}

/**
 * Optimistically adds `channel` when the person joins it: adds it to the
 * sidebar, marks it joined in Browse, selects it in memory (disk persistence
 * waits for server confirmation), bumps `listVersion`, and drops any earlier
 * in-flight list load.
 */
export const joinChannelHere = (
  state: ChannelsState,
  accountId: string,
  workspaceId: string,
  channel: ChannelView,
): readonly [OptimisticJoinSnapshot, ChannelsState] => {
  const snapshot: OptimisticJoinSnapshot = {
    channel,
    remembered: state.remembered,
    viewedChannel: state.viewedChannel,
  };
  const joined: ChannelView = {
    ...channel,
    isInChannel: true,
    memberCount: channel.memberCount + 1,
  };
  const added = rememberChoice(
    addChannel(
      {
        ...state,
        load: undefined,
        channelVersions: withBumpedChannelVersion(state.channelVersions, channel.id),
      },
      joined,
    ),
    { accountId, workspaceId, channelId: channel.id },
  );
  return [
    snapshot,
    {
      ...added,
      browse: updateBrowseChannel(added.browse, channel.id, () => joined),
    },
  ];
};

/** Restores an optimistic join if the server refused it, preserving later user navigation. */
export const restoreJoinedChannel = (
  state: ChannelsState,
  snapshot: OptimisticJoinSnapshot,
): ChannelsState => {
  const wasStillSelected = selectedChannelId(state) === snapshot.channel.id;
  return {
    ...state,
    channels: state.channels.filter((candidate) => candidate.id !== snapshot.channel.id),
    remembered: wasStillSelected ? snapshot.remembered : state.remembered,
    viewedChannel: wasStillSelected ? snapshot.viewedChannel : state.viewedChannel,
    browse: updateBrowseChannel(state.browse, snapshot.channel.id, () => snapshot.channel),
  };
};

/** A single-field optimistic patch and its exact per-field rollback. */
export interface ChannelFieldPatch {
  readonly apply: (channel: ChannelView) => ChannelView;
  readonly matches: (channel: ChannelView) => boolean;
  readonly revert: (channel: ChannelView) => ChannelView;
}

/** Builds a field-scoped patch for `name`, `description`, or `archivedAt`. */
export const channelFieldPatch = (
  before: ChannelView,
  change:
    | { readonly kind: "name"; readonly value: string }
    | { readonly kind: "description"; readonly value: string | null }
    | {
        readonly kind: "archivedAt";
        readonly value: Exclude<ChannelView["archivedAt"], undefined>;
      },
): ChannelFieldPatch => {
  if (change.kind === "name") {
    return {
      apply: (channel) => ({ ...channel, name: change.value }),
      matches: (channel) => channel.name === change.value,
      revert: (channel) => ({ ...channel, name: before.name }),
    };
  }
  if (change.kind === "description") {
    return {
      apply: (channel) => ({ ...channel, description: change.value }),
      matches: (channel) => (channel.description ?? null) === change.value,
      revert: (channel) => ({ ...channel, description: before.description ?? null }),
    };
  }
  const targetMs = change.value?.epochMilliseconds ?? null;
  return {
    apply: (channel) => ({ ...channel, archivedAt: change.value }),
    matches: (channel) => (channel.archivedAt?.epochMilliseconds ?? null) === targetMs,
    revert: (channel) => ({ ...channel, archivedAt: before.archivedAt ?? null }),
  };
};

/**
 * Applies a single-field optimistic update (`rename`, `setDescription`,
 * `setArchived`) and drops any earlier in-flight list load.
 */
export const applyChannelFieldOptimistically = (
  state: ChannelsState,
  channelId: string,
  patch: ChannelFieldPatch,
): ChannelsState => {
  const current = channelOf(state, channelId);
  if (current === undefined || current.conversation !== null) {
    return state;
  }
  return replaceChannel({ ...state, load: undefined }, patch.apply(current));
};

/**
 * Reverts ONLY the single field patched by `patch` if that field still equals
 * the optimistic value, preserving concurrent updates to unrelated fields
 * (such as `isFavorite`, `memberCount`, or another field's edit).
 */
export const revertChannelFieldIfUnchanged = (
  state: ChannelsState,
  channelId: string,
  patch: ChannelFieldPatch,
): ChannelsState => {
  const current = channelOf(state, channelId);
  if (current === undefined || !patch.matches(current)) {
    return state;
  }
  return replaceChannel(state, patch.revert(current));
};
