import type { DocPresenceNow, DocSessionState } from "@zeke/doc-sync";
import { sameDocPresencePeople } from "@zeke/shared/docPresence";
import type { DocKind } from "@zeke/shared/docRules";
import type {
  DocLocalPlace,
  DocPresencePerson,
  DocRemoteCursor,
} from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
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
import { createDocCommentsController, type DocCommentServices } from "./docCommentsController.ts";
import type { DocLeave, DocRescueView } from "./docEditorLink.ts";
import type { DocServices, OpenDocOptions } from "./docServices.ts";
import { type DocSync, phoneDocNoticesOf } from "./docSyncController.ts";
import { createDocTitleLink } from "./docTitleLink.ts";

/**
 * A deck's or a workbook's screen on the phone, kept in plain TypeScript
 * so Vitest drives it without React Native: the doc's sync
 * (`docSyncController.ts`) on one side, and on the other a `Y.Doc` the
 * screen reads (`readDeckFromYDoc`, `readWorkbookFromYDoc`) and writes
 * through `edit`, one Yjs transaction per edit.
 *
 * Unlike a prose doc, whose editor lives in a WebView, the deck and the
 * workbook are drawn natively, so the copy lives here: the sync's whole
 * copy replaces it (`snapshot`), the room's edits are applied to it with
 * the room's origin (`update`), and every other change to it is the
 * person's own edit, handed to the sync, which keeps it in the cache and
 * sends it, or gives back the copy when it may not.
 *
 * Around it, as the prose screen has it (`docEditorLink.ts`): the doc's
 * title and renames (`docTitleLink.ts`), its comments
 * (`docCommentsController.ts`), who else is here and their places, and,
 * once the person's access ends or it is deleted, `gone` with the rescue
 * of what never reached it.
 */

/** The origin of the room's edits applied to the copy: never sent back. */
const fromRoom = Symbol("room");

const noPeople: ReadonlyArray<DocPresencePerson> = [];
const idleRescue: DocRescueView = { busy: null, problem: null };

export const studioProblemCopy = {
  notOpen: "Zeke couldn't open this here. Go back and try again.",
} as const;

/** What the link uses of an open doc. */
export type StudioDocSync = Pick<
  DocSync,
  "applyLocalUpdate" | "sendPlace" | "close" | "saveUnsentCopy" | "discardUnsent"
>;

/** What the link uses of the session's doc services. */
export interface StudioDocServices extends DocCommentServices {
  readonly openDoc: (request: OpenDocOptions) => Promise<StudioDocSync | null>;
  readonly listedDoc: DocServices["listedDoc"];
  readonly viewerId: DocServices["viewerId"];
  readonly docDetails: DocServices["docDetails"];
  readonly renameDoc: DocServices["renameDoc"];
  readonly onDocsChanged: DocServices["onDocsChanged"];
}

export interface StudioDocLinkOptions {
  readonly docId: string;
  readonly kind: DocKind;
  readonly docs: StudioDocServices;
}

/** The screen's copy at one revision. */
export interface StudioCopy {
  readonly ydoc: Y.Doc;
  readonly revision: number;
}

/** What the screen shows. */
export interface StudioDocView {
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
  /** Their places in the deck or workbook, while it is live. */
  readonly cursors: RemoteCursors;
  /** Grows with every change of the copy: what the screen read from it is stale. */
  readonly revision: number;
  /**
   * The copy, as one object per revision: the `Y.Doc` changes in place, so
   * a screen keys what it reads from it (`readDeckFromYDoc`) on this.
   */
  readonly copy: StudioCopy;
  /** Whether the copy came: the phone's, or the room's. */
  readonly opened: boolean;
  /** Whether the room's copy arrived since the doc opened. */
  readonly synced: boolean;
  readonly online: boolean;
}

export const createStudioDocLink = (options: StudioDocLinkOptions) => {
  const { docId, kind, docs } = options;
  let ydoc = new Y.Doc();
  let state: DocSessionState | null = null;
  let sync: StudioDocSync | null = null;
  let others: ReadonlyArray<DocPresencePerson> = noPeople;
  let cursors: RemoteCursors = noCursors;
  let revision = 0;
  let copy: StudioCopy = { ydoc, revision };
  let opened = false;
  let problem: string | null = null;
  let rescue: DocRescueView = idleRescue;
  let leave: DocLeave | null = null;
  let left = false;
  let place: DocLocalPlace = null;
  const listeners = new Set<() => void>();

  const comments = createDocCommentsController({
    docId,
    services: docs,
    onHighlights: () => undefined,
    onScrollTo: () => undefined,
  });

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

  const viewNow = (): StudioDocView => {
    if (copy.ydoc !== ydoc || copy.revision !== revision) {
      copy = { ydoc, revision };
    }
    const doc = details.doc();
    const role = docRoleOf(state, doc);
    const ended = docGoneOf(state);
    const gone =
      ended === null || ended.canRescue || rescue.busy !== "save"
        ? ended
        : { ...ended, canRescue: true };
    return {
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
      revision,
      copy,
      opened,
      synced: state?.synced === true,
      online: state?.status === "live",
    };
  };

  let view = viewNow();

  const changed = () => {
    if (!live()) {
      cursors = noCursors;
      others = noPeople;
    }
    view = viewNow();
    comments.setAccess({
      canComment: view.canComment,
      viewsOnly: state?.role === "view" && state.status === "live",
      offline: state?.status === "offline",
    });
    for (const listener of listeners) {
      listener();
    }
  };

  /** Every change of the copy: the person's own goes to the sync; the screen reads it again. */
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== fromRoom && sync !== null && !left) {
      sync.applyLocalUpdate(update);
    }
    revision += 1;
    changed();
  };

  /** Replaces the copy with the sync's whole copy. */
  const replaceCopy = (update: Uint8Array) => {
    const next = new Y.Doc();
    Y.applyUpdate(next, update, fromRoom);
    ydoc.off("update", onUpdate);
    ydoc.destroy();
    ydoc = next;
    ydoc.on("update", onUpdate);
    revision += 1;
  };
  ydoc.on("update", onUpdate);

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
    view: (): StudioDocView => view,

    /** The copy the screen reads; replaced whole on a snapshot (`revision` grows). */
    ydoc: (): Y.Doc => ydoc,

    comments,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Runs `write` on the copy in one transaction, as the person's edit,
     * when they may edit now, and answers what it answered; `undefined`
     * when it did not run. What it writes goes to the sync from the copy's
     * update.
     */
    edit: <A>(write: (doc: Y.Doc) => A): A | undefined => {
      if (!canEditNow() || sync === null) return undefined;
      let answer: A | undefined;
      ydoc.transact(() => {
        answer = write(ydoc);
      });
      return answer;
    },

    /** The person's place (a slide, or cells), for the others; sent again only when it moved. */
    setPlace: (next: DocLocalPlace) => {
      if (JSON.stringify(next) === JSON.stringify(place)) return;
      place = next;
      sync?.sendPlace(next);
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
      const stopComments = comments.start();
      let openedSync: StudioDocSync | null = null;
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
              replaceCopy(update);
              changed();
            },
            update: (update) => {
              if (leaving.signal.aborted) return;
              Y.applyUpdate(ydoc, update, fromRoom);
            },
            state: (docState) => {
              if (leaving.signal.aborted) return;
              state = docState;
              changed();
            },
            presence: (here: DocPresenceNow) => {
              if (leaving.signal.aborted || !live()) return;
              const pruned = prunedCursors(cursors, here.cursorConnections);
              const moved = pruned !== cursors;
              cursors = pruned;
              if (setOthers(here.people) || moved) changed();
            },
            cursor: (cursor: DocRemoteCursor) => {
              if (leaving.signal.aborted || !live()) return;
              const next = withCursor(cursors, cursor);
              if (next === cursors) return;
              cursors = next;
              changed();
            },
          },
        })
        .then(
          (result) => {
            if (result === null) {
              if (!leaving.signal.aborted) {
                problem = studioProblemCopy.notOpen;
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
            if (place !== null) result.sendPlace(place);
            changed();
          },
          () => {
            if (!leaving.signal.aborted) {
              problem = studioProblemCopy.notOpen;
              changed();
            }
          },
        );
      return () => {
        left = true;
        leaving.abort();
        stopDocsChanged();
        stopComments();
        sync = null;
        void openedSync?.close();
      };
    },
  };
};

export type StudioDocLink = ReturnType<typeof createStudioDocLink>;
