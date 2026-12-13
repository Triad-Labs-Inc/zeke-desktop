import {
  createEditorOutbox,
  type EditorConfig,
  readEditorToNative,
} from "../lib/docEditorBridge.ts";
import { docHistoryCopy, versionProblemOf } from "../lib/docHistoryModel.ts";
import type { Doc, DocVersionSummary } from "../lib/wire.ts";
import { createDocMediaLink, type DocMediaLinkServices } from "./docMediaLink.ts";
import type { DocServices } from "./docServices.ts";

/**
 * A doc's Version history on the phone (Paper M17, M18), in plain
 * TypeScript so Vitest checks it without React Native; the doc screen's
 * link (`docEditorLink.ts`) owns one and says when it is `allowed`.
 *
 * - Only an editor, online, in a doc that has not ended, may see it: an
 *   older version can hold text from before the doc was shared, which a
 *   viewer or commenter must not see. Nothing is asked of the server
 *   otherwise, and the moment it is no longer allowed (the role drops, the
 *   phone goes offline, the doc ends) the list and preview close, and stay
 *   closed when it is allowed again.
 * - The list loads each time it opens, newest first; picking a version
 *   reads its Yjs state for a read-only preview in a page of its own,
 *   never the open doc's.
 * - "Open as a new doc" makes a new Private doc of the person's own from
 *   the version (`copyDocVersion`); nothing here writes to the open doc.
 * - Every answer is checked against what was asked last: a list, a
 *   version or a copy that answers after the history closed, another
 *   version was picked, or the screen left, changes nothing.
 */

export type DocHistoryServices = Pick<
  DocServices,
  "listDocVersions" | "getDocVersion" | "copyDocVersion"
>;

interface DocHistoryList {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly versions: ReadonlyArray<DocVersionSummary>;
  readonly problem: string | null;
}

/** The version shown read-only (Paper M18). */
export type DocVersionPreview =
  | { readonly status: "loading"; readonly version: DocVersionSummary }
  | { readonly status: "error"; readonly version: DocVersionSummary; readonly problem: string }
  | {
      readonly status: "ready";
      readonly version: DocVersionSummary;
      /** The version's whole Yjs state, in base64, for the preview's page only. */
      readonly snapshot: string;
    };

export interface DocHistoryView {
  /** Whether the person may see the history now: an editor, online, in a doc that has not ended. */
  readonly allowed: boolean;
  /** Whether the list's sheet is open (Paper M17). */
  readonly open: boolean;
  readonly list: DocHistoryList;
  /** The version shown, or `null` (Paper M18). */
  readonly preview: DocVersionPreview | null;
  /** Whether "Open as a new doc" is on its way. */
  readonly copying: boolean;
  /** Why the last "Open as a new doc" failed, or `null`. */
  readonly copyProblem: string | null;
  /** The new doc a version was opened as, for the screen to open once (`takeOpenedDoc`). */
  readonly openedDoc: Doc | null;
}

const noVersions: ReadonlyArray<DocVersionSummary> = [];

const idleList: DocHistoryList = { status: "idle", versions: noVersions, problem: null };

const closedView: DocHistoryView = {
  allowed: false,
  open: false,
  list: idleList,
  preview: null,
  copying: false,
  copyProblem: null,
  openedDoc: null,
};

export const createDocHistoryController = (options: {
  readonly docId: string;
  readonly services: DocHistoryServices;
}) => {
  const { docId, services } = options;
  let view = closedView;
  /** Grows whenever the history closes or is no longer allowed: older answers are dropped. */
  let generation = 0;
  /** Grows with every list read, so an older list never replaces a newer one. */
  let listReads = 0;
  /** Grows with every version picked or the preview closed. */
  let previewReads = 0;
  let stopped = false;
  const listeners = new Set<() => void>();

  const update = (change: Partial<DocHistoryView>) => {
    view = { ...view, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  /** Closes the list and the preview; an answer still out is dropped. */
  const closeAll = (change: Partial<DocHistoryView> = {}) => {
    generation += 1;
    update({
      open: false,
      list: idleList,
      preview: null,
      copying: false,
      copyProblem: null,
      ...change,
    });
  };

  const loadList = () => {
    if (!view.allowed || !view.open || stopped) return;
    listReads += 1;
    const read = listReads;
    const started = generation;
    update({ list: { status: "loading", versions: view.list.versions, problem: null } });
    void services.listDocVersions(docId).then(
      (result) => {
        if (started !== generation || read !== listReads) return;
        update({
          list: result.ok
            ? { status: "ready", versions: result.value.versions, problem: null }
            : { status: "error", versions: noVersions, problem: result.problem },
        });
      },
      () => {
        if (started !== generation || read !== listReads) return;
        update({
          list: { status: "error", versions: noVersions, problem: docHistoryCopy.listFailed },
        });
      },
    );
  };

  return {
    view: (): DocHistoryView => view,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Whether the person may see the history now (the link decides). A
     * history open when it is no longer allowed closes, for good.
     */
    setAllowed: (allowed: boolean) => {
      if (allowed === view.allowed) return;
      if (allowed) {
        update({ allowed: true });
        return;
      }
      closeAll({ allowed: false });
    },

    /** Version history, from the doc's `···` (Paper M17): the list loads afresh. */
    openHistory: () => {
      if (!view.allowed || view.open || stopped) return;
      update({ open: true, copyProblem: null });
      loadList();
    },

    /** Done: the list and any preview close. */
    closeHistory: () => {
      if (!view.open) return;
      closeAll();
    },

    /** Try again. */
    reload: loadList,

    /** Shows a version read-only (Paper M18); its state is read from the server. */
    select: (version: DocVersionSummary) => {
      if (!view.allowed || !view.open || stopped) return;
      previewReads += 1;
      const read = previewReads;
      const started = generation;
      update({ preview: { status: "loading", version }, copyProblem: null });
      const settle = (next: DocVersionPreview) => {
        if (started === generation && read === previewReads) update({ preview: next });
      };
      void services.getDocVersion(docId, version.id).then(
        (result) => {
          if (!result.ok) {
            settle({ status: "error", version, problem: result.problem });
            return;
          }
          const problem = versionProblemOf(result.value);
          settle(
            problem === null
              ? { status: "ready", version, snapshot: result.value.snapshot }
              : { status: "error", version, problem },
          );
        },
        () => settle({ status: "error", version, problem: docHistoryCopy.readFailed }),
      );
    },

    /** Back from a version to the list; not while it is being opened as a new doc. */
    closePreview: () => {
      if (view.preview === null || view.copying) return;
      previewReads += 1;
      update({ preview: null, copyProblem: null });
    },

    /** The preview's page could not draw the version. */
    previewFailed: () => {
      const preview = view.preview;
      if (preview?.status !== "ready") return;
      update({
        preview: { status: "error", version: preview.version, problem: docHistoryCopy.unreadable },
      });
    },

    /**
     * "Open as a new doc": a new Private doc from the version shown, never
     * the open doc changed. Once at a time; on success the history closes
     * and `openedDoc` names the new doc for the screen to open. Answers the
     * new doc whenever the server made one, even after the history closed
     * or the screen left, so the docs list can read it in.
     */
    openAsNewDoc: async (): Promise<Doc | null> => {
      const preview = view.preview;
      if (preview?.status !== "ready" || view.copying || stopped) return null;
      const started = generation;
      update({ copying: true, copyProblem: null });
      const result = await services
        .copyDocVersion(docId, preview.version.id)
        .catch(() => ({ ok: false as const, problem: docHistoryCopy.copyFailed }));
      const made = result.ok ? result.value : null;
      if (started !== generation || stopped) return made;
      if (!result.ok) {
        update({ copying: false, copyProblem: result.problem });
        return null;
      }
      closeAll({ openedDoc: result.value });
      return made;
    },

    /** The new doc a version was opened as, once: the screen opens it. */
    takeOpenedDoc: (): Doc | null => {
      const opened = view.openedDoc;
      if (opened !== null) update({ openedDoc: null });
      return opened;
    },

    /** The screen shows the doc (again): the history may be asked for. */
    start: () => {
      stopped = false;
    },

    /** The screen left: nothing more is asked, and answers still out change nothing. */
    stop: () => {
      stopped = true;
      generation += 1;
      view = { ...closedView };
    },
  };
};

export type DocHistoryController = ReturnType<typeof createDocHistoryController>;

/**
 * The page a version shows in (Paper M18): the same offline editor page
 * as the doc, given the version's state with a read-only config, and
 * nothing else. It takes nothing back but `ready`, a tapped link, and an
 * error: an edit, a rename or a cursor from it goes nowhere, so a version
 * is never written to the open doc.
 */
export const createVersionPageLink = (options: {
  readonly post: (text: string) => void;
  readonly openLink: (href: string) => void;
  /** The page could not draw the version. */
  readonly onError: () => void;
  /** The doc's images and link previews, drawn read only: a version never resolves a link. */
  readonly media?: { readonly docId: string; readonly services: DocMediaLinkServices };
}) => {
  const outbox = createEditorOutbox(options.post);
  let shown: { readonly update: string; readonly config: EditorConfig } | null = null;
  const mediaLink =
    options.media === undefined
      ? null
      : createDocMediaLink({
          docId: options.media.docId,
          media: options.media.services,
          send: (message) => outbox.send(message),
          canResolve: () => false,
        });
  return {
    /** Gives the page the version's whole state, and how to show it. */
    show: (update: string, config: EditorConfig) => {
      shown = { update, config };
      outbox.send({ type: "snapshot", update, config });
    },
    /** The look changed (light or dark). */
    setConfig: (config: EditorConfig) => {
      if (shown === null || shown.config === config) return;
      shown = { ...shown, config };
      outbox.send({ type: "config", config });
    },
    receive: (text: string) => {
      const message = readEditorToNative(text);
      if (message !== undefined && mediaLink?.receive(message) === true) return;
      switch (message?.type) {
        case "ready":
          outbox.ready();
          return;
        case "openLink":
          options.openLink(message.href);
          return;
        case "error":
          options.onError();
          return;
        default:
          // Edits, renames, focus and cursors from a read-only page go nowhere.
          return;
      }
    },
    /** The preview shows: the page's questions about images and previews are answered. */
    start: () => mediaLink?.start(),
    /** The preview closed: answers still out go nowhere. */
    stop: () => mediaLink?.stop(),
    /** iOS ended the page's process: the new page gets the version again on its `ready`. */
    pageEnded: () => {
      outbox.reset();
      if (shown !== null) outbox.send({ type: "snapshot", ...shown });
    },
  };
};
