import type { DocPresenceNow, DocSessionState } from "@zeke/doc-sync";
import { docAgentUndoWaitsMillis } from "@zeke/shared/docAgentRunWords";
import { sameDocPresencePeople } from "@zeke/shared/docPresence";
import type { DocPresencePerson, DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
import { base64ToBytes, bytesToBase64 } from "../lib/base64.ts";
import {
  type CommentSelection,
  createEditorOutbox,
  type EditorConfig,
  type EditorTheme,
  type FormatCommand,
  type NativeToEditorMessage,
  readEditorToNative,
  type ToolbarState,
} from "../lib/docEditorBridge.ts";
import {
  commentUnavailableCopy,
  initialToolbarState,
  type LinkPrompt,
  linkPromptFor,
} from "../lib/docFormattingModel.ts";
import {
  noCursors,
  othersInDoc,
  prunedCursors,
  type RemoteCursors,
  withCursor,
} from "../lib/docPresenceModel.ts";
import {
  type DocGone,
  type DocNotice,
  type DocStatusPill,
  docEditorConfig,
  docGoneOf,
  docHistoryAllowed,
  docMetaOf,
  docNoticeOf,
  docPlaceOf,
  docRoleOf,
  docStatusPill,
} from "../lib/docScreenModel.ts";
import { docShareEntryOf } from "../lib/docShareModel.ts";
import type { DocImageInfo } from "../lib/docMediaModel.ts";
import { createDocAgentRunsLink, type DocAgentRunServices } from "./docAgentRunsLink.ts";
import { createDocCommentsController, type DocCommentServices } from "./docCommentsController.ts";
import { createDocHistoryController, type DocHistoryServices } from "./docHistoryController.ts";
import { createDocImageLink, type DocImageMedia, type ImageNotice } from "./docImageLink.ts";
import { createDocMediaLink, type DocMediaLinkServices } from "./docMediaLink.ts";
import { createDocTitleLink } from "./docTitleLink.ts";
import type { DocServices, OpenDocOptions } from "./docServices.ts";
import { type DocSync, phoneDocNotices } from "./docSyncController.ts";

/**
 * The doc screen's link between the doc's sync and the editor's WebView
 * page, in plain TypeScript so Vitest checks it without React Native
 * (`DocEditorView.tsx` only renders what it says).
 *
 * The page renders each keystroke itself and posts the edit afterwards;
 * here it goes to the doc's sync. The room's edits and the doc's copies go
 * the other way through the outbox, which holds them until the page says
 * `ready`. When iOS ends the page's process, the screen loads a new page
 * (`pageKey`) and the page gets the doc's whole copy again on its `ready`.
 *
 * Presence, as the desktop's `useDocSession.ts` keeps it: who else is
 * here goes to the header's faces, and their cursors to the page, only
 * while the doc is live; both clear whenever it is not (Paper M20). The
 * page's own cursor goes to the sync, which sends it to the room.
 *
 * Comments (`docCommentsController.ts`, Paper M5, M6, M11): the link
 * tells them what the person may do and whether the doc is online, and
 * gives the page the open comments to draw; a tap on one comes back as
 * `commentSelected`. A viewer (M10) gets none of it.
 *
 * Version history (`docHistoryController.ts`, Paper M17, M18): the link
 * says when an editor may open it: online, in a doc that has not ended.
 *
 * What agents changed in a Space's doc (`docAgentRunsLink.ts`): the lines
 * under the header, and the changes the page draws while one is looked at.
 *
 * The doc's details and the person's renames are read and sent in
 * `docTitleLink.ts`.
 *
 * Images and link previews (Paper I3, I4): the page asks for what it
 * draws and `docMediaLink.ts` answers from the session's media. A tapped
 * image opens the image sheet, and images go up, in `docImageLink.ts`;
 * what an editor changes there goes to the page by the block's id.
 * Someone who may comment comments on an image as a whole
 * (`pendingBlockComment`); a viewer gets no comment of any kind.
 *
 * When the person's access ends or the doc is deleted (Paper M21), `gone`
 * says so at once and the screen shows an empty page with the modal,
 * never the doc: with edits made here that never reached it, "Save as a
 * new private doc" (`saveCopy`) or Close (`closeGone`, which discards
 * them). Where the screen should go next comes as `leave`, once.
 */

export const docProblemCopy = {
  notOpen: "Zeke couldn't open this doc here. Go back and try again.",
  page: "Zeke couldn't show this doc. Go back and open it again.",
} as const;

/** What the link uses of an open doc. */
export type LinkedDocSync = Pick<
  DocSync,
  | "applyLocalUpdate"
  | "currentCopy"
  | "sendCursor"
  | "flushPending"
  | "close"
  | "saveUnsentCopy"
  | "discardUnsent"
>;

/** What the link uses of the session's doc media. */
export type DocEditorMedia = DocMediaLinkServices & DocImageMedia;

export type { ImageNotice };

/** What the link uses of the session's doc services. */
export interface DocEditorLinkDocs
  extends DocAgentRunServices, DocCommentServices, DocHistoryServices {
  readonly media: DocEditorMedia;
  readonly openDoc: (request: OpenDocOptions) => Promise<LinkedDocSync | null>;
  readonly listedDoc: DocServices["listedDoc"];
  readonly viewerId: DocServices["viewerId"];
  readonly docDetails: DocServices["docDetails"];
  readonly renameDoc: DocServices["renameDoc"];
  readonly onDocsChanged: DocServices["onDocsChanged"];
}

export interface DocEditorLinkOptions {
  readonly docId: string;
  readonly docs: DocEditorLinkDocs;
  /** Sends a message to the page (`react-native-webview`'s `postMessage`). */
  readonly post: (text: string) => void;
  /** A link in the doc was tapped. */
  readonly openLink: (href: string) => void;
  /** Copy was tapped on earlier wording in the doc. */
  readonly copyText: (text: string) => void;
  readonly theme: EditorTheme;
  /** The time the meta line's "Edited …" is measured from. */
  readonly now: number;
}

/** Where the screen goes next, once (`takeLeave`). */
export type DocLeave =
  /** Close on a gone doc: back to where the person came from. */
  | { readonly kind: "back" }
  /** A copy was saved as a new Private doc: it opens, in place of a gone doc (`replace`). */
  | { readonly kind: "doc"; readonly docId: string; readonly replace: boolean };

/** The gone doc's modal, or the rescue banner's action, while one of its buttons runs. */
export interface DocRescueView {
  readonly busy: "save" | "close" | null;
  /** Why the last save failed, said calmly; the modal stays to try again or Close. */
  readonly problem: string | null;
}

/** What the screen shows around the page. */
export interface DocEditorLinkView {
  readonly config: EditorConfig;
  readonly pill: DocStatusPill;
  /** What the top of the doc says (Paper M22), or `null`. */
  readonly notice: DocNotice | null;
  /**
   * The doc is gone for the person (Paper M21): the screen shows no part
   * of it, only an empty page, Back, and the modal. `null` while it is not.
   */
  readonly gone: DocGone | null;
  readonly rescue: DocRescueView;
  /** Whether the doc's `···` offers Version history: an editor, online, the doc not ended. */
  readonly history: boolean;
  /** Where the doc lives ("# launch", "Private"), as its meta line starts; empty until known. */
  readonly place: string;
  /** Whether the keyboard is up for the title or the body: the screen shows "Done". */
  readonly editing: boolean;
  /** Whether the body (not the title) has the keyboard's focus. */
  readonly bodyFocused: boolean;
  /**
   * Whether the formatting bar shows above the keyboard: only for an
   * editor writing in the body (Paper M3, M4), never for the title, a
   * commenter (M11) or a viewer (M10).
   */
  readonly keyboardBar: boolean;
  /** What the formatting bar shows as on. */
  readonly toolbar: ToolbarState;
  /** Whether the selection menu offers Comment: to whoever may comment, never a viewer. */
  readonly commentEnabled: boolean;
  /** Whether the body currently has a commentable DOM text selection (for Android's Comment bar). */
  readonly canCommentSelection: boolean;
  /** The text a comment is being written about, highlighted in the doc, or `null`. */
  readonly pendingComment: CommentSelection | null;
  /** The image a comment is being written about, ringed in the doc, or `null`. */
  readonly pendingBlockComment: BlockCommentDraft | null;
  /** The image whose sheet is open (Paper I4), or `null`. */
  readonly imageSheet: DocImageInfo | null;
  /** An image going up ("Adding image…"), or why one did not, or `null`. */
  readonly imageNotice: ImageNotice | null;
  /** Why Comment did nothing, said calmly, or `null`. */
  readonly commentNotice: string | null;
  /** The link prompt to show, or `null`. */
  readonly linkPrompt: LinkPrompt | null;
  /** The page's `key`: a new one loads a new page, after iOS ended the last one's process. */
  readonly pageKey: number;
  /**
   * Who else is in the doc now, in the room's order (Paper M2, M3); the
   * same list until it changes, and nobody while the doc is not live.
   */
  readonly others: ReadonlyArray<DocPresencePerson>;
  /**
   * The header's Share (Paper M2, M12): for who may edit, never while
   * offline (M20) or once the doc ended; `isOwner` says whether the sheet
   * shows the access list too. `null` shows none (M10, M11).
   */
  readonly share: { readonly isOwner: boolean } | null;
}

/** A comment being written about a whole image block. */
export interface BlockCommentDraft {
  readonly blockId: string;
  /** Its caption or alternative text, as the comment quotes it. */
  readonly quote: string;
}

const noPeople: ReadonlyArray<DocPresencePerson> = [];

const idleRescue: DocRescueView = { busy: null, problem: null };

const sameConfig = (left: EditorConfig, right: EditorConfig) =>
  left.mode === right.mode &&
  left.showComments === right.showComments &&
  left.theme === right.theme &&
  left.placeholder === right.placeholder &&
  left.title === right.title &&
  left.meta === right.meta;

export const createDocEditorLink = (options: DocEditorLinkOptions) => {
  const { docId, docs } = options;
  const outbox = createEditorOutbox(options.post);

  let state: DocSessionState | null = null;
  let theme = options.theme;
  let now = options.now;
  let editing = false;
  /** Whether the body (not the title) has the keyboard's focus. */
  let bodyFocused = false;
  let toolbar: ToolbarState = initialToolbarState;
  let commentSelection = false;
  let pendingComment: CommentSelection | null = null;
  let pendingBlockComment: BlockCommentDraft | null = null;
  let commentNotice: string | null = null;
  let linkPrompt: LinkPrompt | null = null;
  /** The prompt the last address was typed into, with it: shown again if the page refuses it. */
  let lastLink: LinkPrompt | null = null;
  let problem: string | null = null;
  let pageKey = 0;
  /** The page loaded again and has no doc: it gets the doc's whole copy on `ready`. */
  let needsCopy = false;
  /** The open doc's sync, once opened, while the screen shows it. */
  let sync: LinkedDocSync | null = null;
  /** The config the page was last given. */
  let sentConfig: EditorConfig | null = null;
  /** Everyone else in the doc, while it is live. */
  let others: ReadonlyArray<DocPresencePerson> = noPeople;
  /** Their cursors, while it is live: what the page draws. */
  let cursors: RemoteCursors = noCursors;
  /** Whether the page's own cursor went to the sync, and was not cleared since. */
  let sharingCursor = false;
  /** The comments the page draws now, for a page that loads again. */
  let drawnComments: Extract<NativeToEditorMessage, { readonly type: "comments" }> = {
    type: "comments",
    openIds: [],
    activeId: null,
    blocks: [],
  };
  /** Whether the page was given the doc's copy since the screen opened. */
  let snapshotSent = false;
  /**
   * A comment to scroll to, asked before the doc's first copy reached the
   * page (the comments can load while the doc is still read from the
   * phone): sent once, right after that copy and the comments to draw.
   */
  let pendingScroll: string | null = null;
  let rescue: DocRescueView = idleRescue;
  let leave: DocLeave | null = null;
  /** Set once the screen left: answers that come later change nothing. */
  let left = false;

  const comments = createDocCommentsController({
    docId,
    services: docs,
    onHighlights: (openIds, activeId, blocks) => {
      drawnComments = {
        type: "comments",
        openIds: [...openIds],
        activeId,
        blocks: [...blocks].map(([blockId, commentIds]) => ({ blockId, commentIds })),
      };
      outbox.send(drawnComments);
    },
    onScrollTo: (commentId) => {
      if (snapshotSent) {
        outbox.send({ type: "scrollToComment", commentId });
      } else {
        pendingScroll = commentId;
      }
    },
  });

  const history = createDocHistoryController({ docId, services: docs });

  const agentRuns = createDocAgentRunsLink({
    docId,
    services: docs,
    draw: (marks) => outbox.send({ type: "changeMarks", marks }),
    // What an Undo left may be anywhere in the doc.
    reveal: ({ id, undone }) => {
      if (undone !== null) outbox.send({ type: "scrollToChange", group: id });
    },
    beforeUndo: () =>
      sync === null ? Promise.resolve(false) : sync.flushPending(docAgentUndoWaitsMillis),
  });

  const details = createDocTitleLink({
    docId,
    docs,
    canRename: () => view.config.mode === "edit",
    setProblem: (next) => {
      problem = next;
    },
    changed: () => changed(),
  });

  const mediaLink = createDocMediaLink({
    docId,
    media: docs.media,
    send: (message) => outbox.send(message),
    canResolve: () => view.config.mode === "edit",
  });

  const images = createDocImageLink({
    docId,
    media: docs.media,
    send: (message) => outbox.send(message),
    // Read now, not from the last view: an answer can come in the middle of a change.
    canEdit: () => configNow().mode === "edit",
    changed: () => changed(),
  });

  /** Sends a button of the formatting bar to the page, while the person may edit. */
  const command = (next: FormatCommand) => {
    if (view.config.mode === "edit") {
      outbox.send({ type: "command", command: next });
    }
  };

  const configNow = () => {
    const doc = details.doc();
    const requestedTitle = details.requestedTitle();
    const config = docEditorConfig({ state, doc, meta: docMetaOf(doc, now), theme });
    return requestedTitle === undefined ? config : { ...config, title: requestedTitle };
  };

  const live = () => state?.status === "live";

  /** Gives the page the others' cursors now. */
  const sendCursors = () => {
    outbox.send({ type: "cursors", cursors: [...cursors.values()] });
  };

  const setCursors = (next: RemoteCursors) => {
    if (next === cursors) return;
    cursors = next;
    sendCursors();
  };

  /** Who else is here: the header renders only when the list changes. */
  const setOthers = (people: ReadonlyArray<DocPresencePerson>) => {
    // The person's own face never shows; signed out, nobody's does.
    const viewer = docs.viewerId();
    const next = viewer === null ? noPeople : othersInDoc(people, viewer);
    if (sameDocPresencePeople(others, next)) return false;
    others = next;
    return true;
  };

  /** The doc is not live: no faces, no cursors, so none outlives the connection. */
  const forgetPresence = () => {
    setCursors(noCursors);
    setOthers(noPeople);
  };

  /** The page's cursor leaves the doc, for the others. */
  const clearOwnCursor = () => {
    if (!sharingCursor) return;
    sharingCursor = false;
    sync?.sendCursor(null, null);
  };

  const viewNow = (): DocEditorLinkView => {
    const config = configNow();
    const doc = details.doc();
    const commentEnabled = config.mode !== "view" && config.showComments;
    const ended = docGoneOf(state);
    // While a save runs its rescue leaves the doc's state: the modal keeps its buttons until it answers.
    const gone =
      ended === null || ended.canRescue || rescue.busy !== "save"
        ? ended
        : { ...ended, canRescue: true };
    // The page is gone with the doc: nothing it last said (the keyboard) lingers.
    const typing = gone === null && editing;
    return {
      config,
      pill: docStatusPill(state, docRoleOf(state, doc)),
      notice: docNoticeOf(state, problem),
      gone,
      rescue,
      history: docHistoryAllowed(state, doc),
      place: doc === undefined ? "" : docPlaceOf(doc),
      editing: typing,
      bodyFocused: typing && bodyFocused,
      keyboardBar: config.mode === "edit" && typing && bodyFocused,
      toolbar,
      commentEnabled,
      canCommentSelection: commentEnabled && commentSelection,
      pendingComment: commentEnabled ? pendingComment : null,
      pendingBlockComment: commentEnabled ? pendingBlockComment : null,
      ...images.view(gone !== null),
      commentNotice: commentEnabled ? commentNotice : null,
      linkPrompt: config.mode === "edit" ? linkPrompt : null,
      pageKey,
      others: live() ? others : noPeople,
      share: docShareEntryOf(state, doc),
    };
  };

  let view = viewNow();
  const listeners = new Set<() => void>();

  /** After any change: the page gets a config that changed, and the screen renders. */
  const changed = () => {
    images.checkAccess();
    view = viewNow();
    if (sentConfig === null || !sameConfig(sentConfig, view.config)) {
      sentConfig = view.config;
      outbox.send({ type: "config", config: view.config });
    }
    if (view.config.mode === "view") {
      // A viewer has no caret to show: the one they had leaves (the page clears its own too).
      clearOwnCursor();
    }
    if (!live()) {
      forgetPresence();
    }
    if (!view.commentEnabled && (pendingComment !== null || commentNotice !== null)) {
      // Comments are no longer allowed: the draft is cancelled, never revived if they come back.
      pendingComment = null;
      commentNotice = null;
      outbox.send({ type: "draftComment", range: null });
    }
    if (!view.commentEnabled && pendingBlockComment !== null) {
      pendingBlockComment = null;
      outbox.send({ type: "draftBlockComment", blockId: null });
    }
    // A viewer has no comment to scroll to.
    if (!view.commentEnabled) pendingScroll = null;
    // A viewer's comments, sheet and highlights go in the same change (M10).
    // Only a live room's `view` role is authoritative; before Hello, `state.role`
    // can still be a stale cached role from `loadCachedDocMeta`.
    comments.setAccess({
      canComment: view.commentEnabled,
      viewsOnly: state?.role === "view" && state.status === "live",
      offline: state?.status === "offline",
    });
    // The history closes, for good, once the person may no longer see it.
    history.setAllowed(view.history);
    const doc = details.doc();
    agentRuns.setAccess({
      isInSpace:
        view.gone === null && doc !== undefined && doc.kind === "doc" && doc.spaceId !== null,
      canEdit: docRoleOf(state, doc) === "edit",
    });
    for (const listener of listeners) {
      listener();
    }
  };

  /** Replaces the page's whole doc. */
  const sendSnapshot = (update: Uint8Array, docState: DocSessionState) => {
    state = docState;
    needsCopy = false;
    if (problem === docProblemCopy.page) {
      problem = null;
    }
    const config = configNow();
    sentConfig = config;
    outbox.send({ type: "snapshot", update: bytesToBase64(update), config });
    // Images that went up while the page had no doc go in after its copy.
    images.pageShowsDoc();
    // The page draws a new doc with no draft highlight.
    pendingComment = null;
    changed();
    snapshotSent = true;
    if (pendingScroll !== null) {
      const commentId = pendingScroll;
      pendingScroll = null;
      outbox.send({ type: "scrollToComment", commentId });
    }
  };

  /** The doc's whole copy, after every edit queued before, for a page that loaded again. */
  const sendCopy = (open: LinkedDocSync) => {
    needsCopy = false;
    open.currentCopy().then(
      (copy) => {
        if (sync === open) sendSnapshot(copy.update, copy.state);
      },
      () => {
        if (sync === open) {
          problem = docProblemCopy.page;
          changed();
        }
      },
    );
  };

  /**
   * Saves the edits made here that never reached the doc as a new Private
   * doc, from the gone doc's modal (Paper M21) or the read-only notice.
   * Once at a time; a failure stays on screen to try again.
   */
  const saveCopy = async () => {
    const open = sync;
    const gone = docGoneOf(state);
    const offered = gone?.canRescue === true || view.notice?.rescue === true;
    if (open === null || left || rescue.busy !== null || !offered) return;
    rescue = { busy: "save", problem: null };
    changed();
    const answer = await open
      .saveUnsentCopy(details.doc()?.title ?? "")
      .catch(() => ({ status: "error" as const, message: phoneDocNotices.copyFailed }));
    if (left || sync !== open) return;
    if (answer.status === "done") {
      // The copy opens: in place of a gone doc, or over one the person can still read.
      leave = { kind: "doc", docId: answer.value.id, replace: gone !== null };
      rescue = idleRescue;
    } else {
      rescue = { busy: null, problem: answer.message };
    }
    changed();
  };

  /** Close on the gone doc's modal (Paper M21): its unsent edits are discarded, then back. */
  const closeGone = async () => {
    if (left || rescue.busy !== null || docGoneOf(state) === null) return;
    const open = sync;
    rescue = { busy: "close", problem: null };
    changed();
    if (open !== null && state?.hasUnsentRescue === true) {
      await open.discardUnsent().catch(() => undefined);
    }
    if (left) return;
    // Stays busy: the screen is going, and a second tap does nothing.
    leave = { kind: "back" };
    changed();
  };

  /** A comment on a whole image starts: the text draft, if any, gives way to it. */
  const startBlockComment = (draft: BlockCommentDraft) => {
    if (pendingComment !== null) {
      pendingComment = null;
      outbox.send({ type: "draftComment", range: null });
    }
    commentNotice = null;
    pendingBlockComment = draft;
    outbox.send({ type: "draftBlockComment", blockId: draft.blockId });
    changed();
  };

  return {
    view: (): DocEditorLinkView => view,

    /** The doc's comments: what the header's button, the sheets and the page's highlights show. */
    comments,

    /** The doc's Version history (Paper M17, M18): the sheet and the preview. */
    history,

    /** What agents changed in the doc: the lines under the header. */
    agentRuns,

    saveCopy,

    closeGone,

    /** Where the screen goes next, once; `null` while it stays. */
    takeLeave: (): DocLeave | null => {
      const next = leave;
      leave = null;
      return next;
    },

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** The app's appearance, or the minute the meta line is measured from, changed. */
    setLook: (nextTheme: EditorTheme, nextNow: number) => {
      if (nextTheme === theme && nextNow === now) return;
      theme = nextTheme;
      now = nextNow;
      changed();
    },

    /**
     * Opens the doc from the phone's copy at once, and reads its title
     * and role: the phone's copy, then the server's, again whenever the
     * workspace's docs change (someone renamed it). Answers the stop,
     * which closes the doc (writing its copies).
     */
    start: () => {
      left = false;
      mediaLink.start();
      images.start();
      history.start();
      agentRuns.start();
      const leaving = new AbortController();
      details.readListed(leaving.signal);
      details.readDetails(leaving.signal);
      const stopDocsChanged = docs.onDocsChanged(() => details.readDetails(leaving.signal));
      const stopComments = comments.start();

      let opened: LinkedDocSync | null = null;
      docs
        .openDoc({
          docId,
          signal: leaving.signal,
          listener: {
            snapshot: (update, docState) => {
              if (!leaving.signal.aborted) sendSnapshot(update, docState);
            },
            update: (update) => outbox.send({ type: "update", update: bytesToBase64(update) }),
            state: (docState) => {
              if (leaving.signal.aborted) return;
              state = docState;
              changed();
            },
            presence: (here: DocPresenceNow) => {
              if (leaving.signal.aborted || !live()) return;
              // A cursor the room forgot (it hibernated) is dropped here, not by a frame.
              setCursors(prunedCursors(cursors, here.cursorConnections));
              if (setOthers(here.people)) changed();
            },
            cursor: (cursor: DocRemoteCursor) => {
              if (leaving.signal.aborted || !live()) return;
              setCursors(withCursor(cursors, cursor));
            },
          },
        })
        .then(
          (result) => {
            if (result === null) {
              if (!leaving.signal.aborted) {
                problem = docProblemCopy.notOpen;
                changed();
              }
              return;
            }
            if (leaving.signal.aborted) {
              void result.close();
              return;
            }
            opened = result;
            sync = result;
            if (needsCopy) {
              // The page loaded again before the doc opened, and already said `ready`.
              sendCopy(result);
            }
          },
          () => {
            if (!leaving.signal.aborted) {
              problem = docProblemCopy.notOpen;
              changed();
            }
          },
        );

      return () => {
        left = true;
        mediaLink.stop();
        images.stop();
        leaving.abort();
        stopDocsChanged();
        stopComments();
        history.stop();
        agentRuns.stop();
        sync = null;
        snapshotSent = false;
        pendingScroll = null;
        sharingCursor = false;
        // Closing ends the doc's connection: the room drops this phone's cursor with it.
        void opened?.close();
      };
    },

    /** A message from the page. */
    receive: (text: string) => {
      const message = readEditorToNative(text);
      if (message !== undefined && mediaLink.receive(message)) return;
      switch (message?.type) {
        case "ready": {
          outbox.ready();
          if (needsCopy && sync !== null) {
            sendCopy(sync);
          }
          return;
        }
        case "update": {
          const update = base64ToBytes(message.update);
          // The page edits only once a snapshot came, which is after the doc opened.
          if (update === undefined || sync === null) return;
          // The sync refuses it unless the person may edit, and gives the page its copy back.
          sync.applyLocalUpdate(update);
          return;
        }
        case "openLink":
          options.openLink(message.href);
          return;
        case "copyText":
          options.copyText(message.text);
          return;
        case "rename":
          details.rename(message.title);
          return;
        case "focus":
          if (editing !== message.focused || bodyFocused !== message.body) {
            editing = message.focused;
            bodyFocused = message.body;
            changed();
          }
          return;
        case "toolbarState":
          toolbar = message.state;
          changed();
          return;
        case "commentSelection":
          if (commentSelection !== message.canComment) {
            commentSelection = message.canComment;
            changed();
          }
          return;
        case "commentRequested": {
          if (!view.commentEnabled) return;
          const { selection } = message;
          pendingComment = selection;
          commentNotice = null;
          outbox.send({ type: "draftComment", range: { from: selection.from, to: selection.to } });
          changed();
          return;
        }
        case "commentSelected":
          // Never a viewer's: the controller opens only an open comment it knows.
          if (!view.commentEnabled) return;
          comments.selectFromDoc(message.commentId);
          return;
        case "commentUnavailable":
          if (!view.commentEnabled) return;
          commentNotice = commentUnavailableCopy[message.reason];
          changed();
          return;
        case "imageTapped":
          if (view.gone !== null) return;
          // The keyboard goes down under the image's sheet.
          if (editing) outbox.send({ type: "blur" });
          images.openSheet(message.image);
          return;
        case "blockCommentRequested":
          if (!view.commentEnabled) return;
          startBlockComment({ blockId: message.blockId, quote: message.quote });
          return;
        case "linkRejected":
          if (lastLink === null || view.config.mode !== "edit") return;
          linkPrompt = { ...lastLink, problem: message.message };
          changed();
          return;
        case "error":
          problem = docProblemCopy.page;
          changed();
          return;
        case "cursor": {
          if (sync === null) return;
          if (message.anchor === null || message.head === null) {
            clearOwnCursor();
            return;
          }
          // As the desktop's editor: a viewer shares no caret.
          if (view.config.mode === "view") return;
          sharingCursor = true;
          sync.sendCursor(message.anchor, message.head);
          return;
        }
        default:
          return;
      }
    },

    /**
     * iOS ended the page's process. The screen loads a new page (a new
     * `pageKey` remounts the WebView, which loads the inline page again);
     * it gets the doc on its `ready`.
     */
    pageEnded: () => {
      outbox.reset();
      images.pageEnded();
      // The page that had the caret is gone: its cursor leaves, and the new page draws the others'.
      clearOwnCursor();
      if (cursors.size > 0) sendCursors();
      // The new page draws the comments the last one did, and rings the image being commented on.
      if (drawnComments.openIds.length > 0 || drawnComments.activeId !== null) {
        outbox.send(drawnComments);
      }
      if (pendingBlockComment !== null) {
        outbox.send({ type: "draftBlockComment", blockId: pendingBlockComment.blockId });
      }
      agentRuns.pageEnded();
      needsCopy = true;
      editing = false;
      bodyFocused = false;
      toolbar = initialToolbarState;
      commentSelection = false;
      // The new page has no highlight to clear.
      pendingComment = null;
      commentNotice = null;
      linkPrompt = null;
      lastLink = null;
      pageKey += 1;
      changed();
    },

    /** "Done": takes the keyboard's focus out of the page. */
    blur: () => outbox.send({ type: "blur" }),

    /** A button of the formatting bar. */
    command,

    /**
     * Comment, from iOS's selection menu or the formatting bar: the page
     * reads the selection and answers `commentRequested` (or why not).
     */
    requestComment: () => {
      if (!view.commentEnabled) return;
      outbox.send({ type: "requestComment" });
    },

    /** The comment being written was cancelled (or sent): its highlight, or its image's ring, goes. */
    clearPendingComment: () => {
      if (pendingComment === null && pendingBlockComment === null) return;
      if (pendingComment !== null) {
        pendingComment = null;
        outbox.send({ type: "draftComment", range: null });
      }
      if (pendingBlockComment !== null) {
        pendingBlockComment = null;
        outbox.send({ type: "draftBlockComment", blockId: null });
      }
      changed();
    },

    /** The image sheet closed. */
    closeImageSheet: images.closeSheet,

    /** The image sheet's Comment (Paper I4): the sheet closes and the comment sheet opens on it. */
    commentOnImage: (image: DocImageInfo, quote: string) => {
      if (!view.commentEnabled) return;
      images.forgetSheet();
      startBlockComment({ blockId: image.blockId, quote });
    },

    updateImage: images.updateImage,
    deleteImage: images.deleteImage,
    addImage: images.addImage,
    replaceImage: images.replaceImage,
    imagePickProblem: images.imagePickProblem,
    dismissImageNotice: images.dismissImageNotice,
    imageFile: images.imageFile,

    dismissCommentNotice: () => {
      if (commentNotice === null) return;
      commentNotice = null;
      changed();
    },

    /** The formatting bar's Link: a prompt for the selection's link. */
    editLink: () => {
      if (view.config.mode !== "edit") return;
      linkPrompt = linkPromptFor(toolbar);
      // A refusal from before is for an address no longer asked about.
      lastLink = null;
      changed();
    },

    /** The prompt's Apply: the page checks the address, and refuses it with `linkRejected`. */
    applyLink: (typed: string) => {
      if (linkPrompt === null) return;
      lastLink = { ...linkPrompt, value: typed };
      linkPrompt = null;
      command({ kind: "setLink", href: typed });
      changed();
    },

    /** The prompt's Remove. */
    removeLink: () => {
      if (linkPrompt === null) return;
      linkPrompt = null;
      lastLink = null;
      command({ kind: "unsetLink" });
      changed();
    },

    /** The prompt's Cancel. */
    closeLinkPrompt: () => {
      if (linkPrompt === null) return;
      linkPrompt = null;
      lastLink = null;
      changed();
    },
  };
};

export type DocEditorLink = ReturnType<typeof createDocEditorLink>;
