import { docAgentChangedItems } from "@zeke/shared/docAgentRunsView";
import { docAgentUndoWaitsMillis } from "@zeke/shared/docAgentRunWords";
import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { base64ToBytes, bytesToBase64 } from "../lib/base64.ts";
import {
  type BoardCommand,
  type BoardCommentPlaced,
  type BoardCommentSpot,
  type BoardPageConfig,
  type BoardPageComments,
  type BoardPageStatus,
  type BoardPlace,
  createBoardOutbox,
  readBoardToNative,
} from "../lib/boardBridge.ts";
import { boardCommentsOf, type CommentPlaceLabel } from "../lib/boardCommentsModel.ts";
import { type CommentText, emptyCommentText } from "../lib/docCommentsModel.ts";
import type { EditorTheme } from "../lib/docEditorBridge.ts";
import { noCursors, type RemoteCursors } from "../lib/docPresenceModel.ts";
import { type DocNotice, docUnsupportedNoticeOf } from "../lib/docScreenModel.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import { type BoardCardsLink, createBoardCardsLink } from "./boardCardsLink.ts";
import { createDocAgentRunsLink, type DocAgentRunServices } from "./docAgentRunsLink.ts";
import { createDocCommentsController, type DocCommentServices } from "./docCommentsController.ts";
import { createDocImageLink, type DocImageMedia, type ImageNotice } from "./docImageLink.ts";
import {
  createDocScreenLink,
  type DocScreenView,
  type ScreenDocServices,
  type ScreenDocSync,
} from "./docScreenLink.ts";
import type { DocServices } from "./docServices.ts";
import type { DocsListController } from "./docsListController.ts";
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
export type BoardDocSync = ScreenDocSync &
  Pick<DocSync, "sendPlace" | "currentCopy" | "flushPending">;

/** What the link uses of the session's doc services. */
export interface BoardDocServices
  extends ScreenDocServices<BoardDocSync>, DocCommentServices, DocAgentRunServices {
  readonly boardCards: DocServices["boardCards"];
  readonly onPlaceChanged: DocServices["onPlaceChanged"];
  readonly media: DocImageMedia & {
    readonly imageDataUrl: (docId: string, imageId: string) => Promise<string | null>;
  };
}

export type BoardInsets = BoardPageConfig["insets"];

export interface DocBoardLinkOptions {
  readonly docId: string;
  readonly docs: BoardDocServices;
  /** The workspace's docs: a card of one no longer among them shows nothing more. */
  readonly docsList: Pick<DocsListController, "getSnapshot" | "subscribe">;
  readonly viewId: string;
  /** The board asks for something the screen shows itself. */
  readonly onRequest: (request: BoardScreenRequest) => void;
  /** Sends a message to the page. */
  readonly post: (text: string) => void;
  readonly theme: EditorTheme;
  readonly insets: BoardInsets;
  readonly setTimer?: SetTimer;
  readonly now?: () => number;
}

/** What the board asks of its screen. */
export type BoardScreenRequest =
  | { readonly kind: "picture" | "card" }
  | {
      readonly kind: "openCard";
      readonly target: WhiteboardCardTarget;
      /** For a message that is a reply, the message its thread is under. */
      readonly parentMessageId: string | null;
    };

/** A comment being written, and what it is on. */
export interface BoardCommentDraft {
  readonly key: number;
  readonly place: BoardCommentSpot;
  readonly quote: string;
  readonly label: string;
}

/** What the screen shows. */
export interface DocBoardView extends DocScreenView {
  /** Whether the page has a board to show: before, there is nothing kept here and the room did not answer yet. */
  readonly hasBoard: boolean;
  /** What the board says of itself; `null` until its page shows it. */
  readonly status: BoardPageStatus | null;
  readonly commentDraft: BoardCommentDraft | null;
  /** What each comment is on. */
  readonly commentLabels: ReadonlyMap<string, CommentPlaceLabel>;
  /** A picture going up, or why one did not. */
  readonly pictureNotice: ImageNotice | null;
  /** Whether the picture that failed can be sent again as it is. */
  readonly canRetryPicture: boolean;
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
  a.canComment === b.canComment &&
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
  const outbox = createBoardOutbox(options.post, () => images.pageShowsDoc());
  const after = options.setTimer ?? setTimer;
  const now = options.now ?? Date.now;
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

  let places: ReadonlyMap<string, BoardCommentPlaced> = new Map();
  let draft: BoardCommentDraft | null = null;
  let draftKey = 0;
  /** What was written of a comment and not sent: it outlives its sheet. */
  let unsent: CommentText = emptyCommentText;
  /** The comments as the page draws them now, and as the screen numbers them. */
  let sentComments = "";
  let numbered = boardCommentsOf([], places, null);
  let numberedFrom: ReadonlyArray<unknown> = [];
  /** A comment to bring into view once the page knows where it stands. */
  let wanted: string | null = null;
  let active: string | null = null;
  /** The picture that did not go up, for another try. */
  let failedPicture: Uint8Array<ArrayBuffer> | null = null;

  /** Those who wait for the page's edits, by the `id` of their `flush`. */
  const flushes = new Map<number, (isFlushed: boolean) => void>();
  let lastFlush = 0;

  /** Whether every edit made on the page by now is here; not known of a page that goes or stays silent. */
  const flushPage = (withinMillis: number): Promise<boolean> => {
    // A page without its copy has nothing anyone made on it.
    if (!outbox.hasCopy()) return Promise.resolve(true);
    return new Promise((resolve) => {
      lastFlush += 1;
      const id = lastFlush;
      const finish = (isFlushed: boolean) => {
        cancelWait();
        flushes.delete(id);
        resolve(isFlushed);
      };
      const cancelWait = after(() => finish(false), withinMillis);
      flushes.set(id, finish);
      command({ kind: "flush", id });
    });
  };

  const endFlushes = () => {
    for (const finish of flushes.values()) finish(false);
  };

  /** Whether the doc's room has every edit made here, on the page too. */
  const flushAll = async (): Promise<boolean> => {
    const startedAt = now();
    if (!(await flushPage(docAgentUndoWaitsMillis)) || sync === null) return false;
    return sync.flushPending(Math.max(0, docAgentUndoWaitsMillis - (now() - startedAt)));
  };

  const comments = createDocCommentsController({
    docId,
    services: docs,
    onHighlights: () => undefined,
    onScrollTo: (commentId) => {
      wanted = commentId;
      showWanted();
    },
  });

  const showWanted = () => {
    // A page that is loading again would drop it.
    if (wanted === null || !outbox.hasCopy()) return;
    if ((places.get(wanted)?.order ?? null) === null) return;
    outbox.send({ type: "command", command: { kind: "showComment", commentId: wanted } });
    wanted = null;
  };

  /** Numbers the comments, and tells the page of those it draws when any differs. */
  const placeComments = () => {
    const { enabled, comments: all, activeCommentId } = comments.view();
    if (!enabled) draft = null;
    const from = [all, places, activeCommentId];
    if (from.some((each, index) => each !== numberedFrom[index])) {
      numberedFrom = from;
      numbered = boardCommentsOf(all, places, activeCommentId);
    }
    if (activeCommentId !== active) {
      active = activeCommentId;
      if (active !== null) wanted = active;
    }
    const next: BoardPageComments = {
      pins: enabled ? numbered.pins : [],
      openId: activeCommentId,
      draft: draft?.place ?? null,
    };
    const text = JSON.stringify(next);
    if (text !== sentComments && (enabled || sentComments !== "")) {
      sentComments = text;
      outbox.send({ type: "comments", comments: next });
    }
    showWanted();
  };

  const cards: BoardCardsLink = createBoardCardsLink({
    services: docs.boardCards,
    viewId: options.viewId,
    send: (changes) => outbox.send({ type: "cards", cards: changes }),
  });

  const images = createDocImageLink({
    docId,
    media: docs.media,
    send: (message) => {
      if (message.type !== "insertImage") return;
      const { id: assetId, width, height } = message.image;
      command({ kind: "addPicture", picture: { assetId, width, height } });
    },
    canEdit: () => screen.view().canEdit,
    changed: () => screen.changed(),
  });

  const agentRuns = createDocAgentRunsLink({
    docId,
    services: docs,
    draw: (marks) => outbox.send({ type: "changes", items: docAgentChangedItems(marks) }),
    // They may be anywhere on the board.
    reveal: () => command({ kind: "showChanges" }),
    beforeUndo: flushAll,
  });

  const readDocsList = () => {
    const { status: listStatus, fromCache, problem, docs: listed } = options.docsList.getSnapshot();
    // Only the server's own list says what the person may open.
    if (listStatus !== "ready" || fromCache || problem !== null) return;
    if (listed === listedDocs) return;
    listedDocs = listed;
    cards.docsListed(new Map(listed.map((doc) => [doc.id, doc])));
  };
  let listedDocs: unknown = null;

  const configOf = (canEdit: boolean): BoardPageConfig => ({
    canEdit,
    canComment: comments.view().enabled,
    theme,
    insets,
  });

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
      commentDraft: draft,
      commentLabels: numbered.labels,
      pictureNotice: images.view(view.gone !== null).imageNotice,
      canRetryPicture: view.canEdit && failedPicture !== null,
      pageKey,
    }),
    onView: (view, state) => {
      comments.setAccess({
        canComment: view.canComment,
        viewsOnly: state?.role === "view" && state.status === "live",
        offline: state?.status === "offline",
      });
      images.checkAccess();
      agentRuns.setAccess({
        isInSpace: view.gone === null && typeof view.doc?.spaceId === "string",
        canEdit: view.role === "edit",
      });
      if (view.gone !== null) cards.stop();
      const config = configOf(view.canEdit);
      if (sentConfig === null || sameConfig(sentConfig, config)) return;
      sentConfig = config;
      outbox.send({ type: "config", config });
    },
    onSnapshot: (update) => {
      copy += 1;
      // What the page still says of the copy before is dropped, so its `flushed` means nothing.
      endFlushes();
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

  comments.subscribe(() => {
    placeComments();
    screen.changed();
  });

  const uploadPicture = async (bytes: Uint8Array<ArrayBuffer>) => {
    failedPicture = null;
    await images.addImage(bytes);
    if (images.view(false).imageNotice?.busy !== false) return;
    failedPicture = bytes;
    screen.changed();
  };

  return {
    ...screen,
    command,
    comments,
    cards,
    /** What agents changed on the board: the lines under the header. */
    agentRuns,

    /** What is written of a comment and not sent is there for the next one, wherever it stands. */
    keepComment: (written: CommentText) => {
      unsent = written;
    },
    /** `sent` arrived, perhaps after its sheet closed: what was written since stays. */
    commentSent: (sent: CommentText) => {
      if (unsent === sent) unsent = emptyCommentText;
    },
    /** The comment was sent, given up, or its sheet closed. */
    endComment: () => {
      if (draft === null) return;
      draft = null;
      placeComments();
      screen.changed();
    },
    unsentComment: (): CommentText => unsent,

    /** Uploads a picture and puts it on the board; what happened is the view's `pictureNotice`. */
    addPicture: uploadPicture,
    retryPicture: () => {
      if (failedPicture !== null) void uploadPicture(failedPicture);
    },
    picturePickProblem: (why: string) => {
      failedPicture = null;
      images.imagePickProblem(why);
    },
    dismissPictureNotice: () => {
      failedPicture = null;
      images.dismissImageNotice();
      screen.changed();
    },

    /** The app came to the front, or left it. */
    setVisible: cards.setVisible,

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
        case "cardsShown":
          cards.shown(message.targets);
          return;
        case "openCard": {
          const opening = cards.opening(message.target);
          if (opening !== null) {
            options.onRequest({ kind: "openCard", target: message.target, ...opening });
          }
          return;
        }
        case "addRequest":
          if (screen.view().canEdit) options.onRequest({ kind: message.kind });
          return;
        case "commentPlaces":
          places = new Map(message.places.map((each) => [each.id, each]));
          placeComments();
          screen.changed();
          return;
        case "openComment":
          if (comments.view().activeCommentId === message.commentId) comments.openSheet();
          comments.selectFromDoc(message.commentId);
          return;
        case "startComment": {
          if (!comments.view().enabled) return;
          const { quote, label } = message;
          draftKey += 1;
          draft = { key: draftKey, place: message.place, quote, label };
          placeComments();
          screen.changed();
          return;
        }
        case "flushed":
          flushes.get(message.id)?.(true);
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
      endFlushes();
      setPlace(null);
      needsCopy = true;
      status = null;
      pageKey += 1;
      cards.pageEnded();
      images.pageEnded();
      sentComments = "";
      wanted = active;
      placeComments();
      agentRuns.pageEnded();
      if (cursors.size > 0) sendPeople();
      screen.changed();
    },

    /** Opens the board; answers the stop, which closes it. */
    start: () => {
      const stopComments = comments.start();
      const stopHearing = docs.onPlaceChanged(cards.stop);
      const stopList = options.docsList.subscribe(readDocsList);
      images.start();
      readDocsList();
      cards.start();
      agentRuns.start();
      const stop = screen.start();
      return () => {
        cards.stop();
        images.stop();
        agentRuns.stop();
        endFlushes();
        stopHearing();
        stopList();
        stopComments();
        sync = null;
        cancelPeople?.();
        cancelPeople = null;
        stop();
      };
    },
  };
};

export type DocBoardLink = ReturnType<typeof createDocBoardLink>;
