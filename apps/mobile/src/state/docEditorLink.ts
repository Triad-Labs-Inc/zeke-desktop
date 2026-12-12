import type { DocSessionState } from "@zeke/doc-sync";
import {
  base64ToBytes,
  bytesToBase64,
  type CommentSelection,
  createEditorOutbox,
  type EditorConfig,
  type EditorTheme,
  type FormatCommand,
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
  type DocStatusPill,
  docEditorConfig,
  docMetaOf,
  docRoleOf,
  docStatusPill,
  renamedTitle,
} from "../lib/docScreenModel.ts";
import type { Doc, DocDetails } from "../lib/wire.ts";
import type { DocServices, OpenDocOptions } from "./docServices.ts";
import type { DocSync } from "./docSyncController.ts";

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
 */

export const docProblemCopy = {
  notOpen: "Zeke couldn't open this doc here. Go back and try again.",
  page: "Zeke couldn't show this doc. Go back and open it again.",
} as const;

/** What the link uses of an open doc. */
export type LinkedDocSync = Pick<DocSync, "applyLocalUpdate" | "currentCopy" | "close">;

/** What the link uses of the session's doc services. */
export interface DocEditorLinkDocs {
  readonly openDoc: (request: OpenDocOptions) => Promise<LinkedDocSync | null>;
  readonly listedDoc: DocServices["listedDoc"];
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
  readonly theme: EditorTheme;
  /** The time the meta line's "Edited …" is measured from. */
  readonly now: number;
}

/** What the screen shows around the page. */
export interface DocEditorLinkView {
  readonly config: EditorConfig;
  readonly pill: DocStatusPill;
  /** A problem to show over the doc, or `null`. */
  readonly notice: string | null;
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
  /** Whether iOS's selection menu offers Comment: to whoever may comment, never a viewer. */
  readonly commentEnabled: boolean;
  /** The text a comment is being written about, highlighted in the doc, or `null`. */
  readonly pendingComment: CommentSelection | null;
  /** Why Comment did nothing, said calmly, or `null`. */
  readonly commentNotice: string | null;
  /** The link prompt to show, or `null`. */
  readonly linkPrompt: LinkPrompt | null;
  /** The page's `key`: a new one loads a new page, after iOS ended the last one's process. */
  readonly pageKey: number;
}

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
  let doc: Doc | DocDetails | undefined;
  let theme = options.theme;
  let now = options.now;
  let editing = false;
  /** Whether the body (not the title) has the keyboard's focus. */
  let bodyFocused = false;
  let toolbar: ToolbarState = initialToolbarState;
  let pendingComment: CommentSelection | null = null;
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
  /** Counts renames asked: details asked before one never undo its title. */
  let renames = 0;
  /**
   * The title the person asked for last, until the server has it: it is
   * what the page shows, and what the next title is compared with, so
   * `A` → `B` → `A` sends `A` again after `B`.
   */
  let requestedTitle: string | undefined;
  /** Whether a rename is with the server: one at a time, the latest asked goes next. */
  let renaming = false;
  /** Counts details asked: an older answer never replaces a newer one's. */
  let detailsAsked = 0;
  let detailsShown = 0;
  /** The config the page was last given. */
  let sentConfig: EditorConfig | null = null;

  /** Sends a button of the formatting bar to the page, while the person may edit. */
  const command = (next: FormatCommand) => {
    if (view.config.mode === "edit") {
      outbox.send({ type: "command", command: next });
    }
  };

  const configNow = () => {
    const config = docEditorConfig({ state, doc, meta: docMetaOf(doc, now), theme });
    return requestedTitle === undefined ? config : { ...config, title: requestedTitle };
  };

  const viewNow = (): DocEditorLinkView => {
    const config = configNow();
    const commentEnabled = config.mode !== "view" && config.showComments;
    return {
      config,
      pill: docStatusPill(state, docRoleOf(state, doc)),
      notice: problem ?? state?.problem ?? null,
      editing,
      bodyFocused,
      keyboardBar: config.mode === "edit" && editing && bodyFocused,
      toolbar,
      commentEnabled,
      pendingComment: commentEnabled ? pendingComment : null,
      commentNotice: commentEnabled ? commentNotice : null,
      linkPrompt: config.mode === "edit" ? linkPrompt : null,
      pageKey,
    };
  };

  let view = viewNow();
  const listeners = new Set<() => void>();

  /** After any change: the page gets a config that changed, and the screen renders. */
  const changed = () => {
    view = viewNow();
    if (sentConfig === null || !sameConfig(sentConfig, view.config)) {
      sentConfig = view.config;
      outbox.send({ type: "config", config: view.config });
    }
    if (!view.commentEnabled && (pendingComment !== null || commentNotice !== null)) {
      // Comments are no longer allowed: the draft is cancelled, never revived if they come back.
      pendingComment = null;
      commentNotice = null;
      outbox.send({ type: "draftComment", range: null });
    }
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
    // The page draws a new doc with no draft highlight.
    pendingComment = null;
    changed();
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

  /** Sends `title` to the server; once it answers, the title asked meanwhile, if any, follows. */
  const sendRename = (title: string) => {
    renaming = true;
    void docs.renameDoc(docId, title).then((result) => {
      renaming = false;
      const latest = requestedTitle;
      if (result.ok) {
        doc = result.value;
        problem = null;
      }
      if (latest !== undefined && latest !== title) {
        // The person asked for another title meanwhile: it is their last word,
        // sent unless the server already has it.
        if (latest === doc?.title) {
          requestedTitle = undefined;
        } else {
          sendRename(latest);
        }
        changed();
        return;
      }
      requestedTitle = undefined;
      if (!result.ok) {
        // The page shows the title it had.
        problem = result.problem;
      }
      changed();
    });
  };

  const rename = (draft: string) => {
    const title = renamedTitle(draft, requestedTitle ?? doc?.title ?? "");
    if (title === undefined || view.config.mode !== "edit") {
      return;
    }
    renames += 1;
    requestedTitle = title;
    if (!renaming) {
      sendRename(title);
    }
    changed();
  };

  /**
   * Reads the doc's title, role and sharing from the server. A rename
   * asked since, or still with the server, is newer than these details'
   * title: the doc keeps the title the person asked for.
   */
  const readDetails = (signal: AbortSignal) => {
    detailsAsked += 1;
    const asked = detailsAsked;
    const renamesAsked = renames;
    const renamingAsked = renaming;
    void docs.docDetails(docId).then((result) => {
      if (signal.aborted || !result.ok || asked < detailsShown) return;
      detailsShown = asked;
      const titleCurrent = renamesAsked === renames && !renamingAsked && !renaming;
      doc = titleCurrent
        ? result.value
        : { ...result.value, title: doc?.title ?? result.value.title };
      changed();
    });
  };

  return {
    view: (): DocEditorLinkView => view,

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
      const leaving = new AbortController();
      void docs.listedDoc(docId).then((listed) => {
        if (!leaving.signal.aborted && doc === undefined && listed !== undefined) {
          doc = listed;
          changed();
        }
      });
      readDetails(leaving.signal);
      const stopDocsChanged = docs.onDocsChanged(() => readDetails(leaving.signal));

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
            // Faces and others' cursors come with presence on the phone.
            presence: () => undefined,
            cursor: () => undefined,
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
        leaving.abort();
        stopDocsChanged();
        sync = null;
        void opened?.close();
      };
    },

    /** A message from the page. */
    receive: (text: string) => {
      const message = readEditorToNative(text);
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
        case "rename":
          rename(message.title);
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
        case "commentRequested": {
          if (!view.commentEnabled) return;
          const { selection } = message;
          pendingComment = selection;
          commentNotice = null;
          outbox.send({ type: "draftComment", range: { from: selection.from, to: selection.to } });
          changed();
          return;
        }
        case "commentUnavailable":
          if (!view.commentEnabled) return;
          commentNotice = commentUnavailableCopy[message.reason];
          changed();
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
      needsCopy = true;
      editing = false;
      bodyFocused = false;
      toolbar = initialToolbarState;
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

    /** The comment being written was cancelled (or sent): its highlight goes. */
    clearPendingComment: () => {
      if (pendingComment === null) return;
      pendingComment = null;
      outbox.send({ type: "draftComment", range: null });
      changed();
    },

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
