import type { MessageFilePlaceView, MessageFilesViewEncoded } from "@zeke/shared";
import { createContext, useContext, useMemo } from "react";
import { placeName } from "./conversations.ts";
import {
  type FileState,
  fileStateOf,
  type MessageFileValues,
  type MessagePlace,
} from "./messageFiles.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * The files of saved messages, as the window sees them. The main process
 * keeps what it knows of each file beyond the message (gone, waiting for
 * the connection, downloads: `src/main/messageFiles`); the app shell's
 * `MessageFilesProvider` (`message-files-provider.tsx`) follows that view
 * and hands it out through three contexts, so each part re-renders only
 * for what it reads:
 *
 * - {@link MessageFilesContext}: the view. Only the picture tiles, the
 *   file cards and the large view read it, so a download's progress
 *   renders them and never a message row.
 * - {@link MessageFileActionsContext}: the calls, and opening the large
 *   view, which never change.
 * - {@link MessagePlaceContext}: the channel a list of messages belongs
 *   to, which each list (the main list, the thread panel) provides, so a
 *   row's files can name their place without the row taking more props.
 */

export const MessagePlaceContext = createContext<MessagePlace | null>(null);

/**
 * The channel a list of messages shows, for {@link MessagePlaceContext}:
 * the same object until one of its values changes, so a list's render
 * renders none of its files.
 */
export const useMessagePlace = (entry: AccountWorkspace, channel: ChannelEntry): MessagePlace => {
  const name = placeName(channel, entry.accountId);
  return useMemo(
    () => ({
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      channelId: channel.id,
      placeName: name,
    }),
    [entry.accountId, entry.workspace.id, channel.id, name],
  );
};

export const MessageFilesContext = createContext<MessageFilesViewEncoded | undefined>(undefined);

/** One message's pictures to open large, and which of them first. */
export interface LargeViewRequest {
  readonly place: MessagePlace;
  readonly messageId: string;
  /** The message's pictures, in order; the arrows move through these alone. */
  readonly images: ReadonlyArray<MessageFileValues>;
  readonly index: number;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly sentAt: string;
  /** What the focus goes back to once the large view closes: the picture pressed. */
  readonly opener: HTMLElement | null;
}

export interface MessageFileActions {
  /** Saves the file to the Downloads folder and shows it in Finder. */
  readonly download: (place: MessageFilePlaceView) => Promise<unknown>;
  readonly showInFinder: (accountId: string, fileId: string) => Promise<unknown>;
  /** Try again: a picture that waited for the connection loads again now. */
  readonly retry: (accountId: string, fileId: string) => Promise<unknown>;
  /** Opens the window's one large view. */
  readonly openLarge: (request: LargeViewRequest) => void;
}

const noActions: MessageFileActions = {
  download: () => Promise.resolve(),
  showInFinder: () => Promise.resolve(),
  retry: () => Promise.resolve(),
  openLarge: () => undefined,
};

export const MessageFileActionsContext = createContext<MessageFileActions>(noActions);

export const useMessageFileActions = () => useContext(MessageFileActionsContext);

/** {@link fileStateOf} for the view on screen; only file tiles, cards and the large view call it. */
export const useFileState = (accountId: string, fileId: string): FileState =>
  fileStateOf(useContext(MessageFilesContext), accountId, fileId);
