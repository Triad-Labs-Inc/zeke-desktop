import type { ChannelSlackPerson } from "@zeke/shared";
import { useCallback, useMemo } from "react";
import type { ComposerMentions } from "../components/mention-picker.tsx";
import type { MentionPeople } from "./mentionPeople.ts";
import { mentionCandidates, type NamedPerson } from "./mentions.ts";
import { isSyncedWithSlack } from "./slackSync.ts";
import {
  candidatesOf,
  type ChannelEntry,
  type ChannelsController,
  channelsOf,
  loadCandidates,
  loadChannelPeopleQuietly,
  searchChannelSlackPeople,
} from "./useChannels.ts";
import { presenceOf, type WorkspaceLive } from "./useLive.ts";
import { type MembersController, membersOf } from "./useMembers.ts";
import type { AccountWorkspace } from "./workspaces.ts";

const noSlackMentionPeople: ReadonlyArray<ChannelSlackPerson> = [];

/**
 * What mentions need on a channel or DM page, from what the window already
 * has: the picker's people (`mentionCandidates`: the channel's people, from
 * its loaded people or a conversation's, plus Slack-only people for synced
 * channels and Slack-bridged DMs, then the workspace's members, or for a guest
 * only the people they may message), the words and count for the broadcast
 * warning, presence, and the people at hand for what the server has not named
 * yet (`MentionPeople`).
 *
 * Built once per change of its sources, never on message ticks, so the rows
 * that read `MentionPeople` do not render again for nothing.
 */
export function useMentionSources(
  entry: AccountWorkspace,
  channel: ChannelEntry | undefined,
  sources: {
    channels: ChannelsController;
    members: MembersController;
    live: WorkspaceLive | undefined;
  },
): { composerMentions: ComposerMentions; mentionPeople: MentionPeople } {
  const { channels, members, live } = sources;
  const workspaceMembers = membersOf(members, entry)?.members;
  const peopleView = channelsOf(channels, entry)?.people;
  const channelPeopleView =
    channel !== undefined && peopleView?.channelId === channel.id ? peopleView : undefined;
  const conversationPeople = channel?.conversation?.people;
  const conversationSlackPeople = channel?.conversation?.slackPeople;
  const loadedPeople =
    channelPeopleView !== undefined &&
    (channelPeopleView.status === "loaded" || channelPeopleView.people.length > 0)
      ? channelPeopleView.people
      : undefined;
  const syncedChannel =
    channel !== undefined && channel.conversation === null && isSyncedWithSlack(channel);
  const loadedSlackPeople =
    syncedChannel &&
    channelPeopleView !== undefined &&
    (channelPeopleView.status === "loaded" || (channelPeopleView.slackPeople?.length ?? 0) > 0)
      ? channelPeopleView.slackPeople
      : undefined;
  const messageable = candidatesOf(channels, entry)?.people;
  const isGuest = entry.workspace.role === "guest";
  const inChannel = channel !== undefined && channel.conversation === null;
  const readerId = entry.accountId;

  const slackMentionPeople = useMemo((): ReadonlyArray<ChannelSlackPerson> => {
    if (conversationSlackPeople !== undefined && conversationSlackPeople.length > 0) {
      return conversationSlackPeople.map((person) => ({ ...person, inChannel: true }));
    }
    if (!syncedChannel || loadedSlackPeople === undefined || loadedSlackPeople.length === 0) {
      return noSlackMentionPeople;
    }
    return loadedSlackPeople;
  }, [conversationSlackPeople, syncedChannel, loadedSlackPeople]);

  // Inactive Slack accounts in a DM stay in `mentionPeople` so existing chips
  // and edits keep their names, but are excluded from new `@` picker candidates.
  const pickableSlackPeople = useMemo((): ReadonlyArray<ChannelSlackPerson> => {
    if (slackMentionPeople.length === 0) {
      return noSlackMentionPeople;
    }
    return slackMentionPeople.some((person) => person.inactive === true)
      ? slackMentionPeople.filter((person) => person.inactive !== true)
      : slackMentionPeople;
  }, [slackMentionPeople]);

  const candidates = useMemo(
    () =>
      mentionCandidates({
        readerId,
        isGuest,
        workspaceMembers: (workspaceMembers ?? []).filter((member) => !member.accessEnded),
        messageable: messageable ?? [],
        channelPeople: conversationPeople?.filter((person) => person.isInWorkspace) ?? loadedPeople,
        slackPeople: pickableSlackPeople,
      }),
    [
      readerId,
      isGuest,
      workspaceMembers,
      messageable,
      conversationPeople,
      loadedPeople,
      pickableSlackPeople,
    ],
  );

  const mentionPeople = useMemo((): MentionPeople => {
    const people = new Map<string, NamedPerson>();
    for (const person of slackMentionPeople) {
      people.set(person.id, { userId: person.id, name: person.name, slack: true });
    }
    for (const list of [workspaceMembers, messageable, loadedPeople, conversationPeople]) {
      for (const person of list ?? []) {
        people.set(person.userId, person);
      }
    }
    return { people: [...people.values()], inChannel };
  }, [
    slackMentionPeople,
    workspaceMembers,
    messageable,
    loadedPeople,
    conversationPeople,
    inChannel,
  ]);

  const slackPeopleHasMore = syncedChannel && channelPeopleView?.slackPeopleHasMore === true;
  const channelId = channel?.id;
  const searchSlackPeople = useCallback(
    (query: string): Promise<void> =>
      channelId === undefined
        ? Promise.resolve()
        : searchChannelSlackPeople(entry.accountId, entry.workspace.id, channelId, query),
    [entry.accountId, entry.workspace.id, channelId],
  );

  const composerMentions: ComposerMentions = {
    candidates,
    inChannel,
    channelName: channel?.name ?? "",
    peopleInChannel: channel?.memberCount ?? 0,
    presenceOf: (userId) => presenceOf(live, userId),
    ...(slackPeopleHasMore ? { onSearchSlackPeople: searchSlackPeople } : {}),
    onPickerOpen: () => {
      // A guest's picker lists the people they may message, loaded once.
      if (isGuest && messageable === undefined) {
        void loadCandidates(channels, entry);
      }
      // Ensure channel members and Slack-only people are loaded (including
      // from Threads/Inbox panes where the header people button is absent).
      if (
        channel !== undefined &&
        channel.conversation === null &&
        (channelPeopleView === undefined || channelPeopleView.status === "unreachable")
      ) {
        loadChannelPeopleQuietly(entry.accountId, entry.workspace.id, channel.id);
      }
    },
  };
  return { composerMentions, mentionPeople };
}
