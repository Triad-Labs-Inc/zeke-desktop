import type { ChannelMessagesViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withPutBack } from "./composerText.ts";
import type { ChannelEntry } from "./useChannels.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The messages of the channel on screen. */
export interface MessagesController extends MainProcessView<MessagesViewEncoded> {
  /**
   * Asks the main process to open a link from a message in the system
   * browser. It keeps its identity between renders, so the memoised
   * messages do not render again because of it.
   */
  readonly openLink: (url: string) => void;
  /**
   * What the person typed in a channel and has not sent, kept for as long
   * as the app runs, for the 50 channels typed in most recently. Only the
   * text box reads and writes it.
   */
  readonly draftOf: (entry: AccountWorkspace, channel: ChannelEntry) => string;
  /** Keeps `text` as the channel's draft; an empty text clears it. */
  readonly setDraft: (entry: AccountWorkspace, channel: ChannelEntry, text: string) => void;
  /**
   * Puts a text the main process did not queue back into the channel's
   * draft, before what was typed there since (`withPutBack`). A text box
   * of that channel on screen takes the new draft (`putBackCountOf`).
   */
  readonly putBack: (entry: AccountWorkspace, channel: ChannelEntry, sent: string) => void;
  /**
   * How many times a text was put back into the channel's draft: a text
   * box shows the draft again when it changes. Kept only for channels put
   * back into, so it stays as small as the drafts.
   */
  readonly putBackCountOf: (entry: AccountWorkspace, channel: ChannelEntry) => number;
}

/**
 * How many channels' drafts are kept; the oldest is dropped first. Like
 * the main process's unsent messages, this bounds the memory however many
 * channels someone types in.
 */
const maxDrafts = 50;

const getMessages = () => window.zeke.getMessages();
const onMessagesChanged = (listener: (view: MessagesViewEncoded) => void) =>
  window.zeke.onMessagesChanged(listener);

/**
 * The messages of the channel on screen (see `useMainProcessView`). New
 * messages arrive by themselves: the main process pushes the view when the
 * live connection says the channel moved on. The newest messages are also
 * loaded again whenever the window gets focus, in case a notice was lost
 * while the computer slept. There is no timer.
 */
export function useMessages(): MessagesController {
  const messages = useMainProcessView("messages", getMessages, onMessagesChanged);
  const { act } = messages;
  // A ref, not state: a draft changes on every key press and must never
  // render the page again; only the text box reads it.
  const drafts = useRef(new Map<string, string>());
  // State, unlike the drafts: a text put back must reach a text box of
  // that channel already on screen (the person came back before the
  // main process answered). Rare, so rendering again costs nothing.
  const [putBackCounts, setPutBackCounts] = useState<ReadonlyMap<string, number>>(new Map());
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
  const draftFunctions = useMemo(
    () => ({
      draftOf: (entry: AccountWorkspace, channel: ChannelEntry) =>
        drafts.current.get(draftKey(entry, channel)) ?? "",
      setDraft: (entry: AccountWorkspace, channel: ChannelEntry, text: string) => {
        const key = draftKey(entry, channel);
        // Deleting first moves a changed draft to the end, so the Map's
        // order is oldest change first.
        drafts.current.delete(key);
        if (text === "") {
          return;
        }
        drafts.current.set(key, text);
        for (const oldest of drafts.current.keys()) {
          if (drafts.current.size <= maxDrafts) {
            break;
          }
          drafts.current.delete(oldest);
        }
      },
    }),
    [],
  );
  const putBack = useCallback(
    (entry: AccountWorkspace, channel: ChannelEntry, sent: string) => {
      draftFunctions.setDraft(
        entry,
        channel,
        withPutBack(sent, draftFunctions.draftOf(entry, channel)),
      );
      const key = draftKey(entry, channel);
      setPutBackCounts((current) => new Map(current).set(key, (current.get(key) ?? 0) + 1));
    },
    [draftFunctions],
  );
  const putBackCountOf = useCallback(
    (entry: AccountWorkspace, channel: ChannelEntry) =>
      putBackCounts.get(draftKey(entry, channel)) ?? 0,
    [putBackCounts],
  );
  return { ...messages, openLink, ...draftFunctions, putBack, putBackCountOf };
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
): ChannelMessagesViewEncoded | undefined {
  const current = messages.view?.channel;
  return current !== null &&
    current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id &&
    current.channelId === channel.id
    ? current
    : undefined;
}

/** The key of a channel's draft. */
function draftKey(entry: AccountWorkspace, channel: ChannelEntry) {
  return `${entry.accountId} ${entry.workspace.id} ${channel.id}`;
}
