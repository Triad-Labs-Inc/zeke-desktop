import type {
  MessageFilePlaceView,
  MessageFilesViewEncoded,
  PdfUnopenableReason,
  SlackFilePlaceView,
} from "@zeke/shared";
import type { MessagePdfAnswer } from "../../ipc.ts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { placeName } from "./conversations.ts";
import {
  downloadDoneWords,
  downloadFailedWords,
  type FileState,
  fileStateOf,
  type MessageFileValues,
  type MessagePlace,
  pictureAddress,
  sameFileState,
  type SlackFileDownloadEncoded,
  slackFileStateKey,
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
 * - {@link MessageFilesStoreContext}: the view, in a store read per file
 *   ({@link useFileState}). Only the picture tiles, the file cards and the
 *   large view read it, each its own file's state, which stays the same
 *   object while nothing about that file changes: a download's progress,
 *   pushed every 100 ms, renders the downloading card alone, never
 *   another tile or card, nor a message row.
 * - {@link MessageFileActionsContext}: the calls, and opening the large
 *   view, which never change.
 * - {@link MessagePlaceContext}: the channel a list of messages belongs
 *   to, which each list (the main list, the thread panel) provides, so a
 *   row's files can name their place without the row taking more props.
 */

export const MessagePlaceContext = createContext<MessagePlace | null>(null);

/**
 * The channel a list of messages shows, and the thread for the thread
 * panel's (`threadId`), for {@link MessagePlaceContext}: the same object until one of its values changes, so a list's render
 * renders none of its files.
 */
export const useMessagePlace = (
  entry: AccountWorkspace,
  channel: ChannelEntry,
  threadId: string | null,
): MessagePlace => {
  const name = placeName(channel, entry.accountId);
  return useMemo(
    () => ({
      accountId: entry.accountId,
      workspaceId: entry.workspace.id,
      channelId: channel.id,
      placeName: name,
      threadId,
    }),
    [entry.accountId, entry.workspace.id, channel.id, name, threadId],
  );
};

/** The files view, read one file at a time (see the top of this file). */
export interface MessageFilesStore {
  /** What the view says of the file; the same object until that changes. */
  readonly fileStateOf: (accountId: string, fileId: string) => FileState;
  /** Calls `listener` when the state of that one file changes. */
  readonly subscribe: (accountId: string, fileId: string, listener: () => void) => () => void;
  /** A new view from the main process: tells only the files whose state it changed. */
  readonly setView: (view: MessageFilesViewEncoded | undefined) => void;
}

interface HeldState {
  readonly accountId: string;
  readonly fileId: string;
  state: FileState;
}

const keyOf = (accountId: string, fileId: string) => `${accountId} ${fileId}`;

export function createMessageFilesStore(): MessageFilesStore {
  let view: MessageFilesViewEncoded | undefined;
  // By `accountId fileId`: the states read, kept while a part follows them.
  const held = new Map<string, HeldState>();
  const listeners = new Map<string, Set<() => void>>();

  return {
    fileStateOf: (accountId, fileId) => {
      const key = keyOf(accountId, fileId);
      const found = held.get(key);
      if (found !== undefined) {
        return found.state;
      }
      const state = fileStateOf(view, accountId, fileId);
      held.set(key, { accountId, fileId, state });
      return state;
    },
    subscribe: (accountId, fileId, listener) => {
      const key = keyOf(accountId, fileId);
      const set = listeners.get(key) ?? new Set();
      set.add(listener);
      listeners.set(key, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listeners.delete(key);
          held.delete(key);
        }
      };
    },
    setView: (next) => {
      if (next === view) {
        return;
      }
      view = next;
      const changed: Array<string> = [];
      for (const [key, entry] of held) {
        const state = fileStateOf(view, entry.accountId, entry.fileId);
        if (!sameFileState(entry.state, state)) {
          entry.state = state;
          changed.push(key);
        }
      }
      for (const key of changed) {
        for (const listener of listeners.get(key) ?? []) {
          listener();
        }
      }
    },
  };
}

export const MessageFilesStoreContext = createContext<MessageFilesStore | null>(null);

/** One message's pictures to open large, and which of them first. */
export interface LargeViewRequest {
  readonly place: MessagePlace;
  readonly messageId: string;
  /** The message's pictures, in order; the arrows move through these alone. */
  readonly images: ReadonlyArray<MessageFileValues>;
  readonly index: number;
  /** For the author's avatar; `null` for someone only in Slack or an account that no longer exists. */
  readonly authorId: string | null;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly sentAt: string;
  /** What the focus goes back to once the large view closes: the picture pressed. */
  readonly opener: HTMLElement | null;
}

/** One message's PDF to open in the reader. */
export interface PdfReaderRequest {
  readonly place: MessagePlace;
  readonly messageId: string;
  readonly file: MessageFileValues;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly sentAt: string;
  /** What the focus goes back to once the reader closes: the tile pressed. */
  readonly opener: HTMLElement | null;
}

export interface MessageFileActions {
  /** Saves the file to the Downloads folder and shows it in Finder. */
  readonly download: (place: MessageFilePlaceView) => Promise<unknown>;
  readonly showInFinder: (accountId: string, fileId: string) => Promise<unknown>;
  /** Try again: a picture that waited for the connection loads again now. */
  readonly retry: (accountId: string, fileId: string) => Promise<unknown>;
  /** A video or a sound did not play: the main process judges whether it ever can (`unplayable`). */
  readonly playFailed: (accountId: string, fileId: string) => Promise<unknown>;
  /** Saves a Slack file left in Slack to the Downloads folder, through the server. */
  readonly downloadSlackFile: (place: SlackFilePlaceView) => Promise<unknown>;
  readonly showSlackFileInFinder: (
    accountId: string,
    messageId: string,
    position: number,
  ) => Promise<unknown>;
  /** Opens the window's one large view. */
  readonly openLarge: (request: LargeViewRequest) => void;
  /** Opens the window's one PDF reader. */
  readonly openPdf: (request: PdfReaderRequest) => void;
  /** A held PDF's bytes, read by the main process with the account's token, for the reader alone. */
  readonly readPdf: (place: MessageFilePlaceView) => Promise<MessagePdfAnswer>;
  /** Copies the image under a point of the window, for the large view's Copy image. */
  readonly copyImageAt: (x: number, y: number) => Promise<boolean>;
  /** The reader could not open a PDF it was handed whole: its tile turns a card for the run. */
  readonly pdfOpenFailed: (
    accountId: string,
    fileId: string,
    reason: PdfUnopenableReason,
  ) => Promise<unknown>;
}

const noActions: MessageFileActions = {
  download: () => Promise.resolve(),
  showInFinder: () => Promise.resolve(),
  retry: () => Promise.resolve(),
  playFailed: () => Promise.resolve(),
  downloadSlackFile: () => Promise.resolve(),
  showSlackFileInFinder: () => Promise.resolve(),
  openLarge: () => undefined,
  openPdf: () => undefined,
  readPdf: () => Promise.resolve({ status: "unavailable" }),
  copyImageAt: () => Promise.resolve(false),
  pdfOpenFailed: () => Promise.resolve(),
};

export const MessageFileActionsContext = createContext<MessageFileActions>(noActions);

export const useMessageFileActions = () => useContext(MessageFileActionsContext);

const noFileState = fileStateOf(undefined, "", "");
const noSubscription = () => () => {};

/**
 * {@link fileStateOf} for the view on screen, for one file: renders only
 * when that file's state changes. Only file tiles, cards and the large
 * view call it.
 */
export const useFileState = (accountId: string, fileId: string): FileState => {
  const store = useContext(MessageFilesStoreContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? noSubscription() : store.subscribe(accountId, fileId, listener),
    [store, accountId, fileId],
  );
  return useSyncExternalStore(
    subscribe,
    () => store?.fileStateOf(accountId, fileId) ?? noFileState,
  );
};

/**
 * This run's download of the Slack file at `position` of `messageId`, read
 * through the same store as a file's state (its key is
 * `slackFileStateKey`): renders only when that download changes. Only a
 * Slack file's card calls it.
 */
export const useSlackFileDownload = (
  accountId: string,
  messageId: string,
  position: number,
): SlackFileDownloadEncoded | undefined =>
  useFileState(accountId, slackFileStateKey(messageId, position)).slackDownload;

/**
 * The tries of one picture's `<img>` (a tile's, or the large view's): its
 * attempt is the view's (`fileAttempt`, which grows when pictures that
 * waited load again) plus the person's own Try agains, and it counts as
 * failed only for the attempt that failed, so a new attempt loads again.
 */
export function usePictureTries(fileAttempt: number) {
  const [tries, setTries] = useState(0);
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const attempt = fileAttempt + tries;
  return {
    failed: failedAt === attempt,
    /** {@link pictureAddress} for this picture's tries. */
    addressOf: (base: string) => pictureAddress(base, failedAt !== null, attempt),
    /** The `<img>`'s `onError`. */
    loadFailed: () => setFailedAt(attempt),
    /** The person's Try again. */
    tryAgain: () => setTries((current) => current + 1),
  };
}

const noIds: ReadonlyArray<string> = [];

/**
 * Whether each of `fileIds` is no longer available, as one string of `1`
 * (gone) and `0`, so the large view renders only when one of them changes,
 * never for a download's progress.
 */
export const useUnavailableFiles = (
  accountId: string,
  fileIds: ReadonlyArray<string> = noIds,
): ReadonlyArray<boolean> => {
  const store = useContext(MessageFilesStoreContext);
  const key = fileIds.join(" ");
  const subscribe = useCallback(
    (listener: () => void) => {
      if (store === null) {
        return noSubscription();
      }
      const stops = (key === "" ? [] : key.split(" ")).map((fileId) =>
        store.subscribe(accountId, fileId, listener),
      );
      return () => {
        for (const stop of stops) {
          stop();
        }
      };
    },
    [store, accountId, key],
  );
  const flags = useSyncExternalStore(subscribe, () =>
    fileIds
      .map((fileId) => ((store?.fileStateOf(accountId, fileId).unavailable ?? false) ? "1" : "0"))
      .join(""),
  );
  return useMemo(() => Array.from(flags, (flag) => flag === "1"), [flags]);
};

/** What a list's polite region says of a download its card started, and how often it said it. */
export interface DownloadAnnouncer {
  readonly announce: (text: string) => void;
  readonly get: () => { readonly text: string; readonly count: number };
  readonly subscribe: (listener: () => void) => () => void;
}

export function createDownloadAnnouncer(): DownloadAnnouncer {
  let said = { text: "", count: 0 };
  const listeners = new Set<() => void>();
  return {
    announce: (text) => {
      said = { text, count: said.count + 1 };
      for (const listener of listeners) {
        listener();
      }
    },
    get: () => said,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The list's one polite region for downloads (`DownloadAnnouncements` in
 * `message-files.tsx`): a file card that started a download says there,
 * once, that it was saved or failed, never its progress.
 */
export const DownloadAnnouncerContext = createContext<DownloadAnnouncer | null>(null);

/**
 * Says once, in its list's polite region (`DownloadAnnouncements` in `message-files.tsx`),
 * how a download a card started ended: saved, or failed (gone, Slack
 * unreachable or asking to wait included). Answers `markAsked`, which the
 * card calls on its press: only a download its own press started is
 * announced (the same file can show in both lists, and the large view has
 * its own line).
 */
export function useDownloadAnnouncement(status: string | undefined, name: string): () => void {
  const announcer = useContext(DownloadAnnouncerContext);
  const asked = useRef(false);
  const shownStatus = useRef(status);
  useEffect(() => {
    const before = shownStatus.current;
    shownStatus.current = status;
    if (!asked.current || before === status || status === "downloading") {
      return;
    }
    asked.current = false;
    if (status === "done") {
      announcer?.announce(downloadDoneWords(name));
    } else if (status !== undefined) {
      announcer?.announce(downloadFailedWords(name, status === "gone"));
    }
  }, [status, announcer, name]);
  return () => {
    asked.current = true;
  };
}
