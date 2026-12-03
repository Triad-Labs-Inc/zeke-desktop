import type { ChannelMessagesViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { draftKeyOf as draftKeyFor } from "@zeke/shared/draftKeys";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withPutBack } from "./composerText.ts";
import type { NamedPerson } from "./mentions.ts";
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
   * What the person typed in a text box and has not sent, kept for as long
   * as the app runs, for the 50 boxes typed in most recently: a channel's
   * box and each thread's, apart, by their {@link draftKeyOf}. Only the
   * text box reads and writes it.
   */
  readonly draftOf: (key: string) => string;
  /** Keeps `text` as the box's draft; an empty text clears it. */
  readonly setDraft: (key: string, text: string) => void;
  /**
   * The people the person picked from the mention picker in that box's
   * draft, kept beside its text (and dropped with it), so the names turn
   * into mentions when it is sent, after switching away and back too.
   */
  readonly pickedOf: (key: string) => ReadonlyArray<NamedPerson>;
  /** Keeps `picked` as the box's picked people; none clears them. */
  readonly setPicked: (key: string, picked: ReadonlyArray<NamedPerson>) => void;
  /** Whether any text box holds text not sent, which restarting the app would lose. */
  readonly hasDrafts: () => boolean;
  /**
   * Puts a text the main process did not queue back into the box's
   * draft, before what was typed there since (`withPutBack`). A text box
   * of that key on screen takes the new draft (`putBackCountOf`).
   */
  readonly putBack: (key: string, sent: string, picked: ReadonlyArray<NamedPerson>) => void;
  /**
   * How many times a text was put back into the box's draft: a text box
   * shows the draft again when it changes. Kept only for boxes put back
   * into, so it stays as small as the drafts.
   */
  readonly putBackCountOf: (key: string) => number;
}

/**
 * How many drafts are kept; the oldest is dropped first. Like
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
  // Beside each draft, the people picked in it; a ref for the same reason.
  const picks = useRef(new Map<string, ReadonlyArray<NamedPerson>>());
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
      draftOf: (key: string) => drafts.current.get(key) ?? "",
      // `setDraft` deletes a draft that empties, so every one kept holds text.
      hasDrafts: () => drafts.current.size > 0,
      setDraft: (key: string, text: string) => {
        // Deleting first moves a changed draft to the end, so the Map's
        // order is oldest change first.
        drafts.current.delete(key);
        if (text === "") {
          picks.current.delete(key);
          return;
        }
        drafts.current.set(key, text);
        for (const oldest of drafts.current.keys()) {
          if (drafts.current.size <= maxDrafts) {
            break;
          }
          drafts.current.delete(oldest);
          picks.current.delete(oldest);
        }
      },
      pickedOf: (key: string) => picks.current.get(key) ?? [],
      setPicked: (key: string, picked: ReadonlyArray<NamedPerson>) => {
        if (picked.length === 0 || !drafts.current.has(key)) {
          picks.current.delete(key);
        } else {
          picks.current.set(key, picked);
        }
      },
    }),
    [],
  );
  const putBack = useCallback(
    (key: string, sent: string, picked: ReadonlyArray<NamedPerson>) => {
      const kept = draftFunctions.pickedOf(key);
      draftFunctions.setDraft(key, withPutBack(sent, draftFunctions.draftOf(key)));
      draftFunctions.setPicked(key, [
        ...picked,
        ...kept.filter((person) => !picked.some((other) => other.userId === person.userId)),
      ]);
      setPutBackCounts((current) => new Map(current).set(key, (current.get(key) ?? 0) + 1));
    },
    [draftFunctions],
  );
  const putBackCountOf = useCallback((key: string) => putBackCounts.get(key) ?? 0, [putBackCounts]);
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

/**
 * The key of a text box's draft: the channel's own box, or with
 * `parentMessageId` the box of that thread's panel, so the two never share
 * a draft: the one key of a box (`@zeke/shared/draftKeys`), which the main
 * process's attachments use too.
 */
export function draftKeyOf(
  entry: AccountWorkspace,
  channel: ChannelEntry,
  parentMessageId: string | undefined,
) {
  return draftKeyFor({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    channelId: channel.id,
    parentMessageId: parentMessageId ?? null,
  });
}

/** What a row of the messages can ask for, in the channel on screen. */
export interface MessageActions {
  /** Opens the thread of `parentMessageId` in the panel, in place of any other. */
  readonly openThread: (parentMessageId: string) => Promise<unknown>;
  /** Try again on an unsent message, of the channel or of the open thread. */
  readonly retryUnsent: (clientMessageId: string) => Promise<unknown>;
  /** Delete on an unsent message, of the channel or of the open thread. */
  readonly deleteUnsent: (clientMessageId: string) => Promise<unknown>;
  /** Save in an edit box: `text` as the new text of the person's message `messageId`. */
  readonly saveEdit: (messageId: string, text: string) => Promise<boolean>;
  /** Try again on an edit that was not saved. */
  readonly retryEdit: (messageId: string) => Promise<unknown>;
  /** Cancel on an edit that was not saved: the message keeps its saved text. */
  readonly cancelEdit: (messageId: string) => Promise<unknown>;
  /**
   * Delete in the confirmation: deletes the saved message `messageId`.
   * Answers the view the main process answered with, `undefined` when the
   * call failed.
   */
  readonly deleteMessage: (messageId: string) => Promise<MessagesViewEncoded | undefined>;
  /** Try again on a delete that was not done. */
  readonly retryDelete: (messageId: string) => Promise<unknown>;
  /** Cancel on a delete that was not done: the message stays. */
  readonly cancelDelete: (messageId: string) => Promise<unknown>;
  /** A press of a reaction: adds (`on`) or takes back the person's `emoji` on `messageId`. */
  readonly setReaction: (messageId: string, emoji: string, on: boolean) => Promise<unknown>;
  /** Try again on a press of a reaction that did not take. */
  readonly retryReaction: (messageId: string, emoji: string) => Promise<unknown>;
  /** Dismiss on a press of a reaction that did not take: the pill stays as the server has it. */
  readonly dismissReactionFailure: (messageId: string, emoji: string) => Promise<unknown>;
  /** The author's ×: removes the preview of link `url` of their message `messageId`. */
  readonly removeLinkPreviews: (messageId: string, urls: ReadonlyArray<string>) => Promise<unknown>;
  /** More › Show previews: brings back every preview the author removed of `messageId`. */
  readonly showLinkPreviews: (messageId: string) => Promise<unknown>;
  /** Try again on a Remove preview or Show previews that did not take. */
  readonly retryLinkPreviewChange: (messageId: string) => Promise<unknown>;
  /** Dismiss on a Remove preview or Show previews that did not take. */
  readonly dismissLinkPreviewFailure: (messageId: string) => Promise<unknown>;
  /** "Open in Slack" on `messageId`: the main process opens the Slack address it holds for it. */
  readonly openInSlack: (messageId: string) => void;
  /**
   * "Open in Slack" on the card of the Slack file at `position` of
   * `messageId`: the main process opens the Slack address it holds for it.
   */
  readonly openSlackFile: (messageId: string, position: number) => void;
  /** Try again on "Not sent to Slack" under `messageId`: the server sends it to Slack again. */
  readonly retrySlackSync: (messageId: string) => Promise<unknown>;
}

/**
 * The calls a row of `channel` makes, each naming the channel, so a click
 * that lands after the channel changed does nothing to another. They keep
 * their identity while the channel does, so the memoised rows do not
 * render again because of them.
 */
export function useMessageActions(
  messages: MessagesController,
  entry: AccountWorkspace,
  channel: ChannelEntry,
): MessageActions {
  const { act } = messages;
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const channelId = channel.id;
  return useMemo(
    () => ({
      openThread: (parentMessageId: string) =>
        act(() => window.zeke.openThread(accountId, workspaceId, channelId, parentMessageId)),
      retryUnsent: (clientMessageId: string) =>
        act(() =>
          window.zeke.retryUnsentMessage(accountId, workspaceId, channelId, clientMessageId),
        ),
      deleteUnsent: (clientMessageId: string) =>
        act(() =>
          window.zeke.deleteUnsentMessage(accountId, workspaceId, channelId, clientMessageId),
        ),
      saveEdit: (messageId: string, text: string) =>
        act(() => window.zeke.editMessage(accountId, workspaceId, channelId, messageId, text)).then(
          (view) => view?.channel?.edits.some((edit) => edit.messageId === messageId) ?? false,
        ),
      retryEdit: (messageId: string) =>
        act(() => window.zeke.retryMessageEdit(accountId, workspaceId, channelId, messageId)),
      cancelEdit: (messageId: string) =>
        act(() => window.zeke.cancelMessageEdit(accountId, workspaceId, channelId, messageId)),
      deleteMessage: (messageId: string) =>
        act(() => window.zeke.deleteMessage(accountId, workspaceId, channelId, messageId)),
      retryDelete: (messageId: string) =>
        act(() => window.zeke.retryMessageDelete(accountId, workspaceId, channelId, messageId)),
      cancelDelete: (messageId: string) =>
        act(() => window.zeke.cancelMessageDelete(accountId, workspaceId, channelId, messageId)),
      setReaction: (messageId: string, emoji: string, on: boolean) =>
        act(() => window.zeke.setReaction(accountId, workspaceId, channelId, messageId, emoji, on)),
      retryReaction: (messageId: string, emoji: string) =>
        act(() => window.zeke.retryReaction(accountId, workspaceId, channelId, messageId, emoji)),
      dismissReactionFailure: (messageId: string, emoji: string) =>
        act(() =>
          window.zeke.dismissReactionFailure(accountId, workspaceId, channelId, messageId, emoji),
        ),
      removeLinkPreviews: (messageId: string, urls: ReadonlyArray<string>) =>
        act(() =>
          window.zeke.removeLinkPreviews(accountId, workspaceId, channelId, messageId, urls),
        ),
      showLinkPreviews: (messageId: string) =>
        act(() => window.zeke.showLinkPreviews(accountId, workspaceId, channelId, messageId)),
      retryLinkPreviewChange: (messageId: string) =>
        act(() => window.zeke.retryLinkPreviewChange(accountId, workspaceId, channelId, messageId)),
      dismissLinkPreviewFailure: (messageId: string) =>
        act(() =>
          window.zeke.dismissLinkPreviewFailure(accountId, workspaceId, channelId, messageId),
        ),
      openInSlack: (messageId: string) => {
        void act(() => window.zeke.openInSlack(accountId, workspaceId, channelId, messageId));
      },
      openSlackFile: (messageId: string, position: number) => {
        void act(() =>
          window.zeke.openSlackFile(accountId, workspaceId, channelId, messageId, position),
        );
      },
      retrySlackSync: (messageId: string) =>
        act(() => window.zeke.retrySlackSync(accountId, workspaceId, channelId, messageId)),
    }),
    [act, accountId, workspaceId, channelId],
  );
}
