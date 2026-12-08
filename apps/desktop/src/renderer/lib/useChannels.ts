import type { ChannelsViewEncoded, ConversationCandidatesView } from "@zeke/shared";
import { useEffect } from "react";
import { type MainProcessActions, useMainProcessActions } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
export type ChannelEntry = WorkspaceChannels["channels"][number];
export type ChannelPerson = NonNullable<WorkspaceChannels["people"]>["people"][number];

export type ChannelsController = MainProcessActions<ChannelsViewEncoded>;

const getChannels = () => window.zeke.getChannels();
const onChannelsChanged = (listener: (view: ChannelsViewEncoded) => void) =>
  window.zeke.onChannelsChanged(listener);

/**
 * The channels of the selected workspace (see `useMainProcessActions`).
 * The main process loads the list again when the live connection says it
 * changed; the window also asks whenever it gets focus, in case a notice
 * was lost while the computer slept.
 */
export function useChannels(): ChannelsController {
  const channels = useMainProcessActions("channels", getChannels, onChannelsChanged);
  const { act } = channels;
  useEffect(() => {
    const refresh = () => {
      void act(() => window.zeke.refreshChannels());
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [act]);
  return channels;
}

/**
 * The channels view, only when it is about `entry`, the workspace on
 * screen: a view the main process has not replaced yet (just after a
 * change of selection) never shows another workspace's channels.
 */
export function channelsOf(
  channels: ChannelsController,
  entry: AccountWorkspace,
): WorkspaceChannels | undefined {
  return channelsFor(channels, { accountId: entry.accountId, workspaceId: entry.workspace.id });
}

/** The channels view, only when it is about `workspace` (see `channelsOf`). */
export function channelsFor(
  channels: ChannelsController,
  workspace: { readonly accountId: string; readonly workspaceId: string },
): WorkspaceChannels | undefined {
  const current = channels.view?.workspace;
  return current?.accountId === workspace.accountId && current.workspaceId === workspace.workspaceId
    ? current
    : undefined;
}

/**
 * The channel on screen, if any: one of the person's channels, or the
 * public channel they are viewing without having joined it.
 */
export function selectedChannelOf(shown: WorkspaceChannels | undefined): ChannelEntry | undefined {
  if (shown === undefined) {
    return undefined;
  }
  if (shown.viewedChannel !== null && shown.viewedChannel.id === shown.selectedChannelId) {
    return shown.viewedChannel;
  }
  return shown.channels.find((channel) => channel.id === shown.selectedChannelId);
}

/**
 * A channel the window knows by `channelId`: listed, a direct message
 * hidden from Home (the DMs list shows those), or the one viewed without
 * being listed.
 */
export function knownChannelOf(
  shown: WorkspaceChannels | undefined,
  channelId: string,
): ChannelEntry | undefined {
  if (shown === undefined) {
    return undefined;
  }
  return (
    shown.channels.find((channel) => channel.id === channelId) ??
    shown.hiddenConversations?.find((channel) => channel.id === channelId) ??
    (shown.viewedChannel?.id === channelId ? shown.viewedChannel : undefined)
  );
}

/**
 * Every joined channel and conversation the window knows for `shown`: listed
 * first, then hidden conversations, each id once. Leaves out `viewedChannel`
 * (an unjoined preview) because quick-switcher recents only cover joined places.
 */
export function knownChannelsOf(shown: WorkspaceChannels | undefined): Array<ChannelEntry> {
  if (shown === undefined) {
    return [];
  }
  const hidden = shown.hiddenConversations;
  if (hidden === undefined || hidden.length === 0) {
    return [...shown.channels];
  }
  const seen = new Set(shown.channels.map((channel) => channel.id));
  return [...shown.channels, ...hidden.filter((channel) => !seen.has(channel.id))];
}

/**
 * What people type, turned into the shape of a channel name as they type:
 * lowercase, with spaces as hyphens. Anything else that does not fit is
 * left for `isChannelName` to point out.
 */
export function toChannelName(text: string) {
  return text.toLowerCase().replaceAll(/\s/g, "-");
}

/** "1 person", "3 people". */
export function peopleCount(count: number) {
  return count === 1 ? "1 person" : `${count} people`;
}

/** The people the person may message, when the channels view is about `entry`. */
export function candidatesOf(
  channels: ChannelsController,
  entry: AccountWorkspace,
): ConversationCandidatesView | null {
  return channelsOf(channels, entry)?.candidates ?? null;
}

/** Asks the main process for the people the person may message. */
export function loadCandidates(channels: ChannelsController, entry: AccountWorkspace) {
  return channels.act(() =>
    window.zeke.loadConversationCandidates(entry.accountId, entry.workspace.id),
  );
}

/**
 * Loads a channel's members (and Slack-only people for synced channels) in the
 * background without showing an error notice if offline.
 */
export function loadChannelPeopleQuietly(
  accountId: string,
  workspaceId: string,
  channelId: string,
) {
  window.zeke
    .loadChannelPeopleQuietly(accountId, workspaceId, channelId)
    .catch((error: unknown) => console.error("Could not load the channel's people", error));
}

/**
 * Searches the server for unmatched Slack-only people mentionable in a
 * Slack-linked channel beyond its initial page cap, merging hits into the
 * channel's held `slackPeople` without showing an error notice if offline.
 */
export function searchChannelSlackPeople(
  accountId: string,
  workspaceId: string,
  channelId: string,
  query: string,
): Promise<void> {
  return window.zeke
    .searchChannelSlackPeople(accountId, workspaceId, channelId, query)
    .then(() => undefined)
    .catch((error: unknown) => {
      console.error("Could not search Slack people", error);
    });
}
