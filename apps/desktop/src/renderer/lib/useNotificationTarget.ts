import { useEffect, useEffectEvent, useRef } from "react";
import type { MessagesController } from "./useMessages.ts";
import type { WorkspacePageController } from "./useWorkspacePage.ts";

/**
 * Acts on a notification's click (`channel.reveal` in the messages view)
 * once per target: shows the channel's page, as the sidebar does when a
 * channel is picked, so a click while the Inbox is shown lands on the
 * message. A channel that is not a conversation shows in Home, even from
 * DMs, and showing it closes Settings, which would hide it (`useWorkspacePage`).
 * A target that names no message (a plain reply, whose thread
 * the main process opened, or a message that did not come) is done then,
 * and the main process is told so; one that names a message is done by
 * the list once it is in view (`useListScroll`'s `reveal`).
 */
export function useNotificationTarget(
  messages: MessagesController,
  pages: WorkspacePageController,
) {
  const channel = messages.view?.channel ?? null;
  const reveal = channel?.reveal;
  const shownFor = useRef<number | undefined>(undefined);
  const doneFor = useRef<number | undefined>(undefined);
  const { act } = messages;
  const showChannel = useEffectEvent((targetChannelId: string | undefined) =>
    pages.show("channel", targetChannelId),
  );
  const id = reveal?.id;
  const namesMessage = reveal !== undefined && reveal.messageId !== null;
  const accountId = channel?.accountId;
  const workspaceId = channel?.workspaceId;
  const channelId = channel?.channelId;
  useEffect(() => {
    if (id === undefined || accountId === undefined || workspaceId === undefined) {
      return;
    }
    if (shownFor.current !== id) {
      shownFor.current = id;
      showChannel(channelId);
    }
    if (!namesMessage && doneFor.current !== id && channelId !== undefined) {
      doneFor.current = id;
      void act(() => window.zeke.revealHandled(accountId, workspaceId, channelId, id));
    }
  }, [id, namesMessage, accountId, workspaceId, channelId, act]);
}
