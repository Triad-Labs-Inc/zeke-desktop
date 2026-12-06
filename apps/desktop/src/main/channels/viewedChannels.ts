import type { ChannelView } from "@zeke/shared";
import type { ChannelsState, RememberedChannel } from "./channelLists.ts";

/**
 * Which channel is on screen (`channelLists.ts` keeps the rest of the
 * lists): the channel being viewed (a public channel opened from Browse,
 * or a hidden conversation opened from the DMs list), else the person's
 * remembered choice in the workspace. Plain values and pure functions over
 * `ChannelsState`; see the rules in `channelLists.ts`.
 */

/**
 * How many workspaces' choices are remembered. Each is three ids, so the
 * file stays small however many workspaces someone has passed through;
 * the oldest choice is dropped first.
 */
export const maxRememberedChannels = 100;

/** The channel being viewed, with its fields from `channels` when they list it. */
export const freshViewedChannel = (
  viewed: ChannelView | null,
  channels: ReadonlyArray<ChannelView>,
) => (viewed === null ? null : (channels.find((channel) => channel.id === viewed.id) ?? viewed));

/**
 * The channel being viewed after a whole list of the person's channels
 * was put in place: with its fields from that list when it lists it (a
 * conversation back in the list; `adoptViewedChannel` then remembers it).
 * A hidden conversation being viewed takes its fields from the hidden
 * ones, and stops being viewed when neither names it: it is gone, or no
 * longer reachable.
 */
export const viewedAfterList = (
  viewed: ChannelView | null,
  channels: ReadonlyArray<ChannelView>,
  hiddenConversations: ReadonlyArray<ChannelView>,
) => {
  if (viewed === null) {
    return null;
  }
  const listed = channels.find((channel) => channel.id === viewed.id);
  if (listed !== undefined || viewed.conversation === null) {
    return listed ?? viewed;
  }
  return hiddenConversations.find((conversation) => conversation.id === viewed.id) ?? null;
};

/** The remembered choice of the target's workspace, if any. */
const rememberedFor = (state: ChannelsState) =>
  state.remembered.find(
    (entry) =>
      entry.accountId === state.target?.accountId &&
      entry.workspaceId === state.target?.workspaceId,
  )?.channelId;

/**
 * The channel on screen: the one being viewed, else the remembered one if
 * the person is still in it, else "general", else the first, else `null`.
 */
export const selectedChannelId = (state: ChannelsState): string | null => {
  if (state.viewedChannel !== null) {
    return state.viewedChannel.id;
  }
  const remembered = rememberedFor(state);
  const chosen =
    state.channels.find((channel) => channel.id === remembered) ??
    state.channels.find((channel) => channel.isGeneral) ??
    state.channels[0];
  return chosen?.id ?? null;
};

/** Whether the person is in `channelId`, as far as the list knows. */
export const isListed = (state: ChannelsState, channelId: string) =>
  state.channels.some((channel) => channel.id === channelId);

/**
 * The remembered choices with `choice` first, in place of its workspace's
 * earlier one, keeping at most {@link maxRememberedChannels}.
 */
export const rememberChannel = (
  remembered: ReadonlyArray<RememberedChannel>,
  choice: RememberedChannel,
): ReadonlyArray<RememberedChannel> =>
  [
    choice,
    ...remembered.filter(
      (entry) => entry.accountId !== choice.accountId || entry.workspaceId !== choice.workspaceId,
    ),
  ].slice(0, maxRememberedChannels);

/**
 * The state with `choice` remembered as the person's choice in its
 * workspace, and no channel viewed any more: what choosing, creating or
 * joining a channel does.
 */
export const rememberChoice = (state: ChannelsState, choice: RememberedChannel): ChannelsState => ({
  ...state,
  remembered: rememberChannel(state.remembered, choice),
  viewedChannel: null,
});

/**
 * Starts viewing `channelId`, a public channel the loaded Browse list shows
 * and the person is not in. Returns `undefined` for any other channel: the
 * window asked for something it does not offer.
 */
export const startViewingChannel = (
  state: ChannelsState,
  channelId: string,
): ChannelsState | undefined => {
  const channel = state.browse?.channels.find((candidate) => candidate.id === channelId);
  if (
    state.target === undefined ||
    channel === undefined ||
    channel.visibility !== "public" ||
    channel.isInChannel ||
    isListed(state, channelId)
  ) {
    return undefined;
  }
  return { ...state, viewedChannel: channel };
};

/**
 * Starts viewing `channelId`, a conversation the person hid that the DMs
 * list shows (`hiddenConversations`), without bringing it back to the
 * list. Returns `undefined` for any other channel: the window asked for
 * something it does not offer.
 */
export const startViewingConversation = (
  state: ChannelsState,
  channelId: string,
): ChannelsState | undefined => {
  const conversation = state.hiddenConversations.find((candidate) => candidate.id === channelId);
  if (state.target === undefined || conversation === undefined || isListed(state, channelId)) {
    return undefined;
  }
  return { ...state, viewedChannel: conversation };
};

/** Whether the channel being viewed is a hidden conversation, out of the list. */
export const isViewingHiddenConversation = (state: ChannelsState, channelId?: string) =>
  state.viewedChannel !== null &&
  state.viewedChannel.conversation !== null &&
  (channelId === undefined || state.viewedChannel.id === channelId) &&
  !isListed(state, state.viewedChannel.id);

/**
 * When a load shows the person is now in the channel being viewed (they
 * joined it elsewhere), it stops being viewed and becomes their remembered
 * choice, as a join would make it, so it stays on screen. Returns the
 * remembered choices to write, or `undefined` when nothing changed.
 */
export const adoptViewedChannel = (
  state: ChannelsState,
): readonly [ReadonlyArray<RememberedChannel> | undefined, ChannelsState] => {
  const { target, viewedChannel } = state;
  if (target === undefined || viewedChannel === null || !isListed(state, viewedChannel.id)) {
    return [undefined, state];
  }
  const next = rememberChoice(state, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    channelId: viewedChannel.id,
  });
  return [next.remembered, next];
};
