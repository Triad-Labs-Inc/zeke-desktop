import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import { base64ToBytes, bytesToBase64 } from "../lib/base64.ts";
import {
  type BoardCommand,
  type BoardPageConfig,
  type BoardPageStatus,
  type BoardPlace,
  createBoardOutbox,
  readBoardToNative,
} from "../lib/boardBridge.ts";
import type { EditorTheme } from "../lib/docEditorBridge.ts";
import { noCursors, type RemoteCursors } from "../lib/docPresenceModel.ts";
import { type DocNotice, docUnsupportedNoticeOf } from "../lib/docScreenModel.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import {
  createDocScreenLink,
  type DocScreenView,
  type ScreenDocServices,
  type ScreenDocSync,
} from "./docScreenLink.ts";
import type { DocSync } from "./docSyncController.ts";

/**
 * A whiteboard's screen on the phone, in plain TypeScript: the doc's sync
 * and all that lies around the board (`docScreenLink.ts`) on one side, and
 * on the other the board's page in a WebView, which holds the copy that is
 * drawn and edited (`editor-web/src/boardHost.tsx`), over the messages of
 * `lib/boardBridge.ts`.
 *
 * The page keeps nothing: each edit made on it comes here at once and goes
 * to the sync, which keeps it on the phone and sends it. When the OS ends
 * the page's process, a new page gets the whole copy again and opens where
 * the last one was (`pageEnded`).
 */

/** What the link uses of an open doc. */
export type BoardDocSync = ScreenDocSync & Pick<DocSync, "sendPlace" | "currentCopy">;

/** What the link uses of the session's doc services. */
export interface BoardDocServices extends ScreenDocServices<BoardDocSync> {
  readonly media: {
    readonly imageDataUrl: (docId: string, imageId: string) => Promise<string | null>;
  };
}

export type BoardInsets = BoardPageConfig["insets"];

export interface DocBoardLinkOptions {
  readonly docId: string;
  readonly docs: BoardDocServices;
  /** Sends a message to the page. */
  readonly post: (text: string) => void;
  readonly theme: EditorTheme;
  readonly insets: BoardInsets;
  readonly setTimer?: SetTimer;
}

/** What the screen shows. */
export interface DocBoardView extends DocScreenView {
  /** Whether the page has a board to show: before, there is nothing kept here and the room did not answer yet. */
  readonly hasBoard: boolean;
  /** What the board says of itself; `null` until its page shows it. */
  readonly status: BoardPageStatus | null;
  /** The page's `key`: a new one loads a new page. */
  readonly pageKey: number;
}

export const boardNoticeCopy = {
  page: "Zeke couldn't show this whiteboard. Go back and open it again.",
  nearlyFull: "This whiteboard is nearly full.",
  full: "This whiteboard is full. Delete something to add more.",
} as const;

/** An empty Yjs document takes two bytes: a board that was ever made holds more. */
const emptyUpdateBytes = 2;

/** The others' places go to the page at most this often: each message carries everyone's. */
const peopleIntervalMs = 50;

const setTimer: SetTimer = (run, millis) => {
  const timer = setTimeout(run, millis);
  return () => clearTimeout(timer);
};

const sameConfig = (a: BoardPageConfig, b: BoardPageConfig) =>
  a.canEdit === b.canEdit &&
  a.theme === b.theme &&
  a.insets.bottom === b.insets.bottom &&
  a.insets.left === b.insets.left &&
  a.insets.right === b.insets.right;

/** What the board adds to the notices every document has; those that need an answer come first. */
const noticeOf = (
  view: DocScreenView,
  status: BoardPageStatus | null,
  pageFailed: boolean,
): DocNotice | null => {
  if (view.gone !== null) return null;
  if (view.notice?.rescue === true) return view.notice;
  if (pageFailed) return { tone: "problem", text: boardNoticeCopy.page, rescue: false };
  // The board says so itself.
  if (
    status?.isNewerFormat === true &&
    view.notice?.text === docUnsupportedNoticeOf("whiteboard")
  ) {
    return null;
  }
  if (view.notice !== null) return view.notice;
  if (status === null || !status.canEdit || status.level === "roomy") return null;
  return status.level === "full"
    ? { tone: "problem", text: boardNoticeCopy.full, rescue: false }
    : { tone: "quiet", text: boardNoticeCopy.nearlyFull, rescue: false };
};

export const createDocBoardLink = (options: DocBoardLinkOptions) => {
  const { docId, docs } = options;
  const outbox = createBoardOutbox(options.post);
  const after = options.setTimer ?? setTimer;
  let theme = options.theme;
  let insets = options.insets;
  let sync: BoardDocSync | null = null;
  /** The number of the sync's copy the page is on, or is to be on. */
  let copy = 0;
  let hasBoard = false;
  /** The page loaded again and has no board: it gets the whole copy on its `ready`. */
  let needsCopy = false;
  let sentConfig: BoardPageConfig | null = null;
  let place: BoardPlace | null = null;
  let status: BoardPageStatus | null = null;
  let pageFailed = false;
  let pageKey = 0;
  let cursors: RemoteCursors = noCursors;
  let cancelPeople: (() => void) | null = null;
  let isPlaced = false;

  const configOf = (canEdit: boolean): BoardPageConfig => ({ canEdit, theme, insets });

  const sendPeople = () => {
    cancelPeople?.();
    cancelPeople = null;
    outbox.send({
      type: "people",
      people: [...cursors.values()].flatMap(({ connectionId, userId, name, board }) =>
        board === undefined ? [] : [{ connectionId, userId, name, board }],
      ),
    });
  };

  const sendCopy = (update: Uint8Array) => {
    needsCopy = false;
    pageFailed = false;
    const config = configOf(screen.view().canEdit);
    sentConfig = config;
    outbox.send({ type: "snapshot", copy, update: bytesToBase64(update), config, place });
  };

  const screen = createDocScreenLink<BoardDocSync, DocBoardView>({
    docId,
    kind: "whiteboard",
    docs,
    viewOf: (view) => ({
      ...view,
      notice: noticeOf(view, status, pageFailed),
      hasBoard: hasBoard || view.synced,
      status,
      pageKey,
    }),
    onView: (view) => {
      const config = configOf(view.canEdit);
      if (sentConfig === null || sameConfig(sentConfig, config)) return;
      sentConfig = config;
      outbox.send({ type: "config", config });
    },
    onSnapshot: (update) => {
      copy += 1;
      if (update.length > emptyUpdateBytes) hasBoard = true;
      sendCopy(update);
    },
    onUpdate: (update) => {
      hasBoard = true;
      outbox.send({ type: "update", update: bytesToBase64(update) });
    },
    onCursors: (next) => {
      cursors = next;
      cancelPeople ??= after(sendPeople, peopleIntervalMs);
    },
    onOpened: (opened) => {
      sync = opened;
    },
  });

  /** The whole copy, after every edit queued before, for a page that loaded again. */
  const sendCopyAgain = (open: BoardDocSync) => {
    needsCopy = false;
    open.currentCopy().then(
      (current) => {
        if (sync === open) sendCopy(current.update);
      },
      () => {
        if (sync !== open) return;
        pageFailed = true;
        screen.changed();
      },
    );
  };

  const setPlace = (cursor: DocBoardCursor | null) => {
    if (cursor === null && !isPlaced) return;
    isPlaced = cursor !== null;
    sync?.sendPlace(cursor === null ? null : { kind: "board", board: cursor });
  };

  const answerPicture = (assetId: string) => {
    const asked = pageKey;
    const answer = (dataUrl: string | null) => {
      if (asked === pageKey) outbox.send({ type: "picture", assetId, dataUrl });
    };
    docs.media.imageDataUrl(docId, assetId).then(answer, () => answer(null));
  };

  const command = (next: BoardCommand) => outbox.send({ type: "command", command: next });

  return {
    ...screen,
    command,

    /** The phone's appearance or the room at its edges changed. */
    setLook: (nextTheme: EditorTheme, nextInsets: BoardInsets) => {
      theme = nextTheme;
      insets = nextInsets;
      screen.changed();
    },

    /** A message from the page. */
    receive: (text: string) => {
      const message = readBoardToNative(text);
      switch (message?.type) {
        case "ready":
          outbox.ready();
          if (needsCopy && sync !== null) sendCopyAgain(sync);
          return;
        case "update": {
          const update = message.copy === copy ? base64ToBytes(message.update) : undefined;
          // The sync refuses it unless the person may edit, and gives the page its copy back.
          if (update !== undefined) screen.applyLocalUpdate(update);
          return;
        }
        case "cursor":
          setPlace(message.cursor);
          return;
        case "status":
          status = message.status;
          screen.changed();
          return;
        case "place":
          place = message.place;
          return;
        case "pictureRequest":
          answerPicture(message.assetId);
          return;
        case "error":
          pageFailed = true;
          screen.changed();
          return;
        default:
          return;
      }
    },

    /** The OS ended the page's process: the screen loads a new page, which opens where this one was. */
    pageEnded: () => {
      outbox.reset();
      setPlace(null);
      needsCopy = true;
      status = null;
      pageKey += 1;
      if (cursors.size > 0) sendPeople();
      screen.changed();
    },

    /** Opens the board; answers the stop, which closes it. */
    start: () => {
      const stop = screen.start();
      return () => {
        sync = null;
        cancelPeople?.();
        cancelPeople = null;
        stop();
      };
    },
  };
};

export type DocBoardLink = ReturnType<typeof createDocBoardLink>;
