import type { MessagesViewEncoded } from "@zeke/shared";
import { useCallback, useEffect, useState } from "react";
import type { ChannelEntry } from "./useChannels.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
export type MessageEntry = ChannelMessages["messages"][number];

/**
 * The messages of the channel on screen. Unlike the other controllers,
 * `act` resolves to the view the call answered with, because the text box
 * reads it to know whether its message was saved.
 */
export interface MessagesController extends MainProcessView<MessagesViewEncoded> {
  /**
   * Asks the main process to open a link from a message in the system
   * browser. It keeps its identity between renders, so the memoised
   * messages do not render again because of it.
   */
  readonly openLink: (url: string) => void;
  /**
   * What the person typed and has not sent, per channel (see `draftKey`),
   * for as long as the app runs. Only the text box reads and writes it.
   */
  readonly drafts: Map<string, string>;
}

const getMessages = () => window.zeke.getMessages();
const onMessagesChanged = (listener: (view: MessagesViewEncoded) => void) =>
  window.zeke.onMessagesChanged(listener);

/**
 * The messages of the channel on screen (see `useMainProcessView`).
 * Nothing is live yet, so the newest messages are loaded again whenever
 * the window gets focus: coming back to the app shows what others wrote
 * meanwhile. There is no timer.
 */
export function useMessages(): MessagesController {
  const messages = useMainProcessView("messages", getMessages, onMessagesChanged);
  const { act } = messages;
  const [drafts] = useState(() => new Map<string, string>());
  useEffect(() => {
    const refresh = () => {
      void act(() => window.zeke.refreshMessages());
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [act]);
  const openLink = useCallback(
    (url: string) => {
      void act(() => window.zeke.openMessageLink(url));
    },
    [act],
  );
  return { ...messages, openLink, drafts };
}

/**
 * The messages view, only when it is about `channel` in `entry`, the
 * channel on screen: a view the main process has not replaced yet (just
 * after a change of channel) never shows another channel's messages.
 */
export function messagesOf(
  messages: MessagesController,
  entry: AccountWorkspace,
  channel: ChannelEntry,
): ChannelMessages | undefined {
  const current = messages.view?.channel;
  return current !== null &&
    current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id &&
    current.channelId === channel.id
    ? current
    : undefined;
}

/** The key of a channel's draft in `MessagesController.drafts`. */
export function draftKey(entry: AccountWorkspace, channel: ChannelEntry) {
  return `${entry.accountId} ${entry.workspace.id} ${channel.id}`;
}
