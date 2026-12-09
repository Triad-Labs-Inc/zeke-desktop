import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { useCallback, useMemo } from "react";
import { isArchivedChannel } from "../lib/channelManagementModel.ts";
import { mentionCandidates, withSlackSearch } from "../lib/mentionPicker.ts";
import {
  knownPeople,
  mentionNamesOf,
  typingLabel,
  unsentMentionNames,
} from "../lib/messageModel.ts";
import { channelRow, conversationRow } from "../lib/sidebarModel.ts";
import type { Channel, ChannelSlackPerson, Message, WorkspaceRole } from "../lib/wire.ts";
import { linkPreviewsOn } from "../lib/workspaceSettingsModel.ts";
import { useCurrentWorkspace, useWorkspace } from "../state/AppSessionProvider.tsx";
import type { ChannelPeople } from "../state/chatServices.ts";
import { sidebarInputOf } from "../state/workspaceController.ts";

/**
 * What a conversation or thread screen knows of where it is, from the
 * workspace and its own controller: the row for its header, whether the
 * person is in it and may post there (not in an archived channel), their role, the names mentions show by, and whom the
 * `@` picker offers.
 */
export const useChatPlace = (
  channelId: string,
  chat: {
    readonly people: ChannelPeople | null;
    readonly slackSearch: ReadonlyArray<ChannelSlackPerson>;
    readonly viewedChannel?: Channel | null;
  },
) => {
  const { workspace, actions } = useWorkspace();
  const viewerId = workspace.accountId ?? "";
  const listedChannel = workspace.channels.find(({ id }) => id === channelId);
  const channel = listedChannel ?? chat.viewedChannel ?? undefined;
  const conversation = [...workspace.conversations, ...workspace.hiddenConversations].find(
    ({ id }) => id === channelId,
  );
  const input = sidebarInputOf(workspace);
  const row =
    channel !== undefined
      ? channelRow(channel, input)
      : conversation !== undefined
        ? conversationRow(conversation, input)
        : undefined;
  const isChannel = conversation === undefined;
  const isMember =
    conversation !== undefined ||
    (listedChannel !== undefined && listedChannel.isInChannel !== false) ||
    chat.viewedChannel?.isInChannel === true;
  const currentWorkspace = useCurrentWorkspace();
  const role: WorkspaceRole = currentWorkspace?.role ?? "member";
  const showLinkPreviews = currentWorkspace === undefined ? true : linkPreviewsOn(currentWorkspace);
  /** An archived channel stays readable; nobody posts, reacts or edits in it. */
  const isArchived = channel !== undefined && isArchivedChannel(channel);
  const canPost = canPostInChannel({ isInChannel: isMember, isArchived });
  const peopleInChannel = channel?.memberCount ?? conversation?.people.length ?? 0;

  const channelSlackPeople = useMemo(
    (): ReadonlyArray<ChannelSlackPerson> =>
      conversation !== undefined
        ? (conversation.slackPeople ?? []).map((person) => ({ ...person, inChannel: true }))
        : withSlackSearch(chat.people?.slackPeople ?? [], chat.slackSearch),
    [conversation, chat.people, chat.slackSearch],
  );

  const known = useMemo(
    () =>
      knownPeople(
        [...workspace.members, ...(conversation?.people ?? []), ...(chat.people?.members ?? [])],
        channelSlackPeople,
      ),
    [workspace.members, conversation, chat.people, channelSlackPeople],
  );

  const namesOf = useCallback(
    (message: Message) => mentionNamesOf(message, viewerId, known),
    [viewerId, known],
  );

  const unsentNames = useMemo(
    () => unsentMentionNames(viewerId, known, isChannel),
    [viewerId, known, isChannel],
  );

  const candidates = useMemo(
    () =>
      mentionCandidates({
        readerId: viewerId,
        isGuest: role === "guest",
        workspaceMembers: workspace.members,
        channelPeople:
          conversation !== undefined
            ? conversation.people.filter((person) => person.isInWorkspace)
            : chat.people?.members,
        slackPeople: channelSlackPeople,
      }),
    [viewerId, role, workspace.members, conversation, chat.people, channelSlackPeople],
  );

  const typing = typingLabel(
    (workspace.live.typing.get(channelId) ?? [])
      .filter((userId) => userId !== viewerId)
      .map((userId) => known.get(userId)?.name ?? "Someone"),
  );

  return {
    viewerId,
    row,
    channel,
    conversation,
    isChannel,
    isMember,
    isArchived,
    canPost,
    showLinkPreviews,
    role,
    peopleInChannel,
    namesOf,
    unsentNames,
    known,
    candidates,
    typing,
    live: workspace.live.status,
    toggleFavorite: actions.toggleFavorite,
  };
};
