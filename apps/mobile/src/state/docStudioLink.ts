import type { DocKind } from "@zeke/shared/docRules";
import type { DocLocalPlace } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
import { createDocCommentsController, type DocCommentServices } from "./docCommentsController.ts";
import {
  createDocScreenLink,
  type DocScreenView,
  type ScreenDocServices,
  type ScreenDocSync,
} from "./docScreenLink.ts";
import type { DocSync } from "./docSyncController.ts";

/**
 * A deck's or a workbook's screen on the phone, kept in plain TypeScript
 * so Vitest drives it without React Native: the doc's sync and all that
 * lies around the copy (`docScreenLink.ts`) on one side, and on the other
 * a `Y.Doc` the screen reads (`readDeckFromYDoc`, `readWorkbookFromYDoc`)
 * and writes through `edit`, one Yjs transaction per edit.
 *
 * Unlike a prose doc, whose editor lives in a WebView, the deck and the
 * workbook are drawn natively, so the copy lives here: the sync's whole
 * copy replaces it (`snapshot`), the room's edits are applied to it with
 * the room's origin (`update`), and every other change to it is the
 * person's own edit, handed to the sync, which keeps it in the cache and
 * sends it, or gives back the copy when it may not.
 */

/** The origin of the room's edits applied to the copy: never sent back. */
const fromRoom = Symbol("room");

/** What the link uses of an open doc. */
export type StudioDocSync = ScreenDocSync & Pick<DocSync, "sendPlace">;

/** What the link uses of the session's doc services. */
export type StudioDocServices = DocCommentServices & ScreenDocServices<StudioDocSync>;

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
export interface StudioDocView extends DocScreenView {
  /** Grows with every change of the copy: what the screen read from it is stale. */
  readonly revision: number;
  /**
   * The copy, as one object per revision: the `Y.Doc` changes in place, so
   * a screen keys what it reads from it (`readDeckFromYDoc`) on this.
   */
  readonly copy: StudioCopy;
}

export const createStudioDocLink = (options: StudioDocLinkOptions) => {
  const { docId, kind, docs } = options;
  let ydoc = new Y.Doc();
  let sync: StudioDocSync | null = null;
  let revision = 0;
  let copy: StudioCopy = { ydoc, revision };
  let place: DocLocalPlace = null;

  const comments = createDocCommentsController({
    docId,
    services: docs,
    onHighlights: () => undefined,
    onScrollTo: () => undefined,
  });

  /** Every change of the copy: the person's own goes to the sync; the screen reads it again. */
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== fromRoom) {
      screen.applyLocalUpdate(update);
    }
    revision += 1;
    screen.changed();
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

  const screen = createDocScreenLink<StudioDocSync, StudioDocView>({
    docId,
    kind,
    docs,
    viewOf: (view) => {
      if (copy.ydoc !== ydoc || copy.revision !== revision) {
        copy = { ydoc, revision };
      }
      return { ...view, revision, copy };
    },
    onView: (view, state) =>
      comments.setAccess({
        canComment: view.canComment,
        viewsOnly: state?.role === "view" && state.status === "live",
        offline: state?.status === "offline",
      }),
    onSnapshot: replaceCopy,
    onUpdate: (update) => Y.applyUpdate(ydoc, update, fromRoom),
    onOpened: (opened) => {
      sync = opened;
      if (place !== null) opened.sendPlace(place);
    },
  });
  ydoc.on("update", onUpdate);

  return {
    ...screen,

    /** The copy the screen reads; replaced whole on a snapshot (`revision` grows). */
    ydoc: (): Y.Doc => ydoc,

    comments,

    /**
     * Runs `write` on the copy in one transaction, as the person's edit,
     * when they may edit now, and answers what it answered; `undefined`
     * when it did not run. What it writes goes to the sync from the copy's
     * update.
     */
    edit: <A>(write: (doc: Y.Doc) => A): A | undefined => {
      if (!screen.view().canEdit || sync === null) return undefined;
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

    /** Opens the doc and its comments; answers the stop, which closes them. */
    start: () => {
      const stopComments = comments.start();
      const stop = screen.start();
      return () => {
        sync = null;
        stopComments();
        stop();
      };
    },
  };
};

export type StudioDocLink = ReturnType<typeof createStudioDocLink>;
