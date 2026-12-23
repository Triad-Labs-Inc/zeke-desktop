import type { DocPresenceNow, DocSessionState } from "@zeke/doc-sync";
import { sameDocPresencePeople } from "@zeke/shared/docPresence";
import type { DocKind } from "@zeke/shared/docRules";
import type { DocPresencePerson, DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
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
  docGoneOf,
  docNoticeOf,
  docRoleOf,
  docStatusPill,
  isEndedState,
} from "../lib/docScreenModel.ts";
import type { Doc, DocDetails, DocRole } from "../lib/wire.ts";
import type { DocLeave, DocRescueView } from "./docEditorLink.ts";
import type { DocServices, OpenDocOptions } from "./docServices.ts";
import { type DocSync, phoneDocNoticesOf } from "./docSyncController.ts";
import { createDocTitleLink } from "./docTitleLink.ts";

/**
 * An open document's screen on the phone, whatever holds its copy: the
 * doc's sync (`docSyncController.ts`), its title and renames
 * (`docTitleLink.ts`), who else is here and their places, and, once the
 * person's access ends or it is deleted, `gone` with the rescue of what
 * never reached it. A deck and a workbook keep the copy on the phone's own
 * side (`docStudioLink.ts`), a whiteboard in its WebView
 * (`docBoardLink.ts`). Plain TypeScript, so Vitest drives it without React
 * Native.
 */

const noPeople: ReadonlyArray<DocPresencePerson> = [];
const idleRescue: DocRescueView = { busy: null, problem: null };

export const docOpenProblemCopy = {
  notOpen: "Zeke couldn't open this here. Go back and try again.",
} as const;

/** What the link uses of an open doc. */
export type ScreenDocSync = Pick<
  DocSync,
  "applyLocalUpdate" | "close" | "saveUnsentCopy" | "discardUnsent"
>;

/** What the link uses of the session's doc services. */
export interface ScreenDocServices<Sync extends ScreenDocSync> {
  readonly openDoc: (request: OpenDocOptions) => Promise<Sync | null>;
  readonly listedDoc: DocServices["listedDoc"];
  readonly viewerId: DocServices["viewerId"];
  readonly docDetails: DocServices["docDetails"];
  readonly renameDoc: DocServices["renameDoc"];
  readonly onDocsChanged: DocServices["onDocsChanged"];
}

export interface DocScreenLinkOptions<Sync extends ScreenDocSync, View extends DocScreenView> {
  readonly docId: string;
  readonly kind: DocKind;
  readonly docs: ScreenDocServices<Sync>;
  /** What the screen shows, with what holds the copy adds to it. */
  readonly viewOf: (view: DocScreenView) => View;
  /** The view changed, before the screen hears of it. */
  readonly onView: (view: View, state: DocSessionState | null) => void;
  /** Replaces the whole copy with this Yjs update. */
  readonly onSnapshot: (update: Uint8Array) => void;
  /** One of the room's edits. */
  readonly onUpdate: (update: Uint8Array) => void;
  /** The others' places changed, and nothing else did; without it the screen renders for each. */
  readonly onCursors?: (cursors: RemoteCursors) => void;
  /** The doc opened: its sync takes edits and places from now on. */
  readonly onOpened: (sync: Sync) => void;
}

/** What the screen shows. */
export interface DocScreenView {
  readonly kind: DocKind;
  readonly doc: Doc | DocDetails | undefined;
  /** The title the person asked for last, else the doc's: "" for an untitled one. */
  readonly title: string;
  readonly role: DocRole;
  /** Whether the person may change it now: an editor, live or offline, of a doc that takes edits. */
  readonly canEdit: boolean;
  /** Whether comments show: never for a viewer, nor once the doc ended. */
  readonly canComment: boolean;
  readonly pill: DocStatusPill;
  readonly notice: DocNotice | null;
  readonly gone: DocGone | null;
  readonly rescue: DocRescueView;
  /** Who else is here, while the doc is live. */
  readonly others: ReadonlyArray<DocPresencePerson>;
  /** Their places in it, while it is live. */
  readonly cursors: RemoteCursors;
  /** Whether the copy came: the phone's, or the room's. */
  readonly opened: boolean;
  /** Whether the room's copy arrived since the doc opened. */
  readonly synced: boolean;
  readonly online: boolean;
}

export const createDocScreenLink = <Sync extends ScreenDocSync, View extends DocScreenView>(
  options: DocScreenLinkOptions<Sync, View>,
) => {
  const { docId, kind, docs } = options;
  let state: DocSessionState | null = null;
  let sync: Sync | null = null;
  let others: ReadonlyArray<DocPresencePerson> = noPeople;
  let cursors: RemoteCursors = noCursors;
  let opened = false;
  let problem: string | null = null;
  let rescue: DocRescueView = idleRescue;
  let leave: DocLeave | null = null;
  let left = false;
  const listeners = new Set<() => void>();

  const live = () => state?.status === "live";

  const canEditNow = () => {
    const role = docRoleOf(state, details.doc());
    return (
      role === "edit" && state?.canEdit === true && !isEndedState(state) && !state.unsupportedFormat
    );
  };

  const details = createDocTitleLink({
    docId,
    docs,
    canRename: () => canEditNow(),
    setProblem: (next) => {
      problem = next;
    },
    changed: () => changed(),
  });

  const viewNow = (): View => {
    const doc = details.doc();
    const role = docRoleOf(state, doc);
    const ended = docGoneOf(state);
    const gone =
      ended === null || ended.canRescue || rescue.busy !== "save"
        ? ended
        : { ...ended, canRescue: true };
    return options.viewOf({
      kind,
      doc,
      title: details.requestedTitle() ?? doc?.title ?? "",
      role,
      canEdit: canEditNow(),
      canComment: role !== "view" && !isEndedState(state),
      pill: docStatusPill(state, role),
      notice: docNoticeOf(state, problem, kind),
      gone,
      rescue,
      others: live() ? others : noPeople,
      cursors: live() ? cursors : noCursors,
      opened,
      synced: state?.synced === true,
      online: state?.status === "live",
    });
  };

  let view = viewNow();

  const cursorsChanged = (next: RemoteCursors) => {
    if (next === cursors) return false;
    cursors = next;
    if (options.onCursors === undefined) return true;
    options.onCursors(next);
    return false;
  };

  const changed = () => {
    if (!live()) {
      cursorsChanged(noCursors);
      others = noPeople;
    }
    view = viewNow();
    options.onView(view, state);
    for (const listener of listeners) {
      listener();
    }
  };

  const setOthers = (people: ReadonlyArray<DocPresencePerson>) => {
    const viewer = docs.viewerId();
    const next = viewer === null ? noPeople : othersInDoc(people, viewer);
    if (sameDocPresencePeople(others, next)) return false;
    others = next;
    return true;
  };

  const saveCopy = async () => {
    const open = sync;
    const gone = docGoneOf(state);
    const offered = gone?.canRescue === true || view.notice?.rescue === true;
    if (open === null || left || rescue.busy !== null || !offered) return;
    rescue = { busy: "save", problem: null };
    changed();
    const answer = await open
      .saveUnsentCopy(details.doc()?.title ?? "")
      .catch(() => ({ status: "error" as const, message: phoneDocNoticesOf(kind).copyFailed }));
    if (left || sync !== open) return;
    if (answer.status === "done") {
      leave = { kind: "doc", docId: answer.value.id, replace: gone !== null };
      rescue = idleRescue;
    } else {
      rescue = { busy: null, problem: answer.message };
    }
    changed();
  };

  const closeGone = async () => {
    if (left || rescue.busy !== null || docGoneOf(state) === null) return;
    const open = sync;
    rescue = { busy: "close", problem: null };
    changed();
    if (open !== null && state?.hasUnsentRescue === true) {
      await open.discardUnsent().catch(() => undefined);
    }
    if (left) return;
    leave = { kind: "back" };
    changed();
  };

  return {
    view: (): View => view,

    /** Tells the screen again: what `viewOf` adds changed. */
    changed,

    /** The person's own edit, once the doc is open. */
    applyLocalUpdate: (update: Uint8Array) => {
      if (!left) sync?.applyLocalUpdate(update);
    },

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** The title the person typed, once they finished: sent unless it changes nothing. */
    rename: (title: string) => details.rename(title),

    saveCopy,
    closeGone,

    /** Where the screen goes next, once; `null` while it stays. */
    takeLeave: (): DocLeave | null => {
      const next = leave;
      leave = null;
      return next;
    },

    /**
     * Opens the doc from the phone's copy at once and reads its title and
     * role; answers the stop, which closes the doc (writing its copies).
     */
    start: () => {
      left = false;
      const leaving = new AbortController();
      details.readListed(leaving.signal);
      details.readDetails(leaving.signal);
      const stopDocsChanged = docs.onDocsChanged(() => details.readDetails(leaving.signal));
      let openedSync: Sync | null = null;
      docs
        .openDoc({
          docId,
          kind,
          signal: leaving.signal,
          listener: {
            snapshot: (update, docState) => {
              if (leaving.signal.aborted) return;
              state = docState;
              opened = true;
              options.onSnapshot(update);
              changed();
            },
            update: (update) => {
              if (leaving.signal.aborted) return;
              options.onUpdate(update);
            },
            state: (docState) => {
              if (leaving.signal.aborted) return;
              state = docState;
              changed();
            },
            presence: (here: DocPresenceNow) => {
              if (leaving.signal.aborted || !live()) return;
              const moved = cursorsChanged(prunedCursors(cursors, here.cursorConnections));
              if (setOthers(here.people) || moved) changed();
            },
            cursor: (cursor: DocRemoteCursor) => {
              if (leaving.signal.aborted || !live()) return;
              if (cursorsChanged(withCursor(cursors, cursor))) changed();
            },
          },
        })
        .then(
          (result) => {
            if (result === null) {
              if (!leaving.signal.aborted) {
                problem = docOpenProblemCopy.notOpen;
                changed();
              }
              return;
            }
            if (leaving.signal.aborted) {
              void result.close();
              return;
            }
            openedSync = result;
            sync = result;
            options.onOpened(result);
            changed();
          },
          () => {
            if (!leaving.signal.aborted) {
              problem = docOpenProblemCopy.notOpen;
              changed();
            }
          },
        );
      return () => {
        left = true;
        leaving.abort();
        stopDocsChanged();
        sync = null;
        void openedSync?.close();
      };
    },
  };
};

/** What the shared header needs of any document's link. */
export type DocScreenLink = ReturnType<typeof createDocScreenLink>;
