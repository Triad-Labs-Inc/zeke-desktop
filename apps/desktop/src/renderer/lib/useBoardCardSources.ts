import { useLayoutEffect, useMemo, useRef } from "react";
import type { RecentMessage } from "./boardCardSearch.ts";
import { isConversation, placeName } from "./conversations.ts";
import type { BoardCardSources } from "./useBoardCards.ts";
import { type ChannelsController, channelsOf, knownChannelsOf } from "./useChannels.ts";
import { type MembersController, membersOf } from "./useMembers.ts";
import type { MessagesController } from "./useMessages.ts";
import type { WorkspacePageController } from "./useWorkspacePage.ts";
import type { AccountWorkspace } from "./workspaces.ts";

const nobody: ReadonlyArray<never> = [];
const recentKept = 3;

/** What a whiteboard's cards need of the window, the same object until any of it changes. */
export function useBoardCardSources(
  entry: AccountWorkspace | undefined,
  channels: ChannelsController,
  members: MembersController,
  messages: MessagesController,
  pages: WorkspacePageController,
): BoardCardSources {
  const listed = entry === undefined ? undefined : channelsOf(channels, entry);
  const known = useMemo(() => knownChannelsOf(listed), [listed]);
  const people = (entry === undefined ? undefined : membersOf(members, entry)?.members) ?? nobody;
  const open = useRef(pages.openMessage);
  useLayoutEffect(() => {
    open.current = pages.openMessage;
  });
  const accountId = entry?.accountId;
  const workspaceId = entry?.workspace.id;
  const shown = messages.view?.channel ?? null;
  const recentMessages = useMemo((): ReadonlyArray<RecentMessage> => {
    const channel = known.find(({ id }) => id === shown?.channelId);
    if (
      shown === null ||
      channel === undefined ||
      accountId === undefined ||
      shown.accountId !== accountId ||
      shown.workspaceId !== workspaceId
    ) {
      return nobody;
    }
    return shown.messages
      .filter(({ event, deleted }) => event === null && !deleted)
      .slice(-recentKept)
      .toReversed()
      .map(({ id, author, slackAuthor, text, files }) => ({
        channelId: channel.id,
        messageId: id,
        author: author?.name ?? slackAuthor?.name ?? "Someone",
        text,
        fileCount: files?.length ?? 0,
        place: isConversation(channel) ? placeName(channel, accountId) : `# ${channel.name}`,
        isConversation: isConversation(channel),
      }));
  }, [known, shown, accountId, workspaceId]);
  return useMemo(
    () => ({
      channels: known,
      people,
      recentMessages,
      openMessage: (target, inConversation) =>
        open.current({ target, isConversation: inConversation }),
    }),
    [known, people, recentMessages],
  );
}
