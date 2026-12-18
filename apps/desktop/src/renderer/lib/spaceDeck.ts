import {
  deckRootNames,
  newSpaceSlideId,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import { docKindFormatVersions } from "@zeke/shared/docRules";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import {
  collectReferencedSlideAssetIds,
  type StudioSlide,
  type StudioSlideElement,
  studioSlideImageRefusals,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  studioSlidesDeckOnly,
} from "@zeke/shared/studioSlidesCommands";
import { newStudioSlideFromLayout } from "@zeke/shared/studioSlidesLayouts";
import * as Y from "yjs";
import type { DocSessionState } from "../../docsIpc.ts";
import type { SlidesApplyOptions } from "./slidesSession.ts";

/**
 * A Space deck as the window edits it, plain TypeScript without React:
 * the window's copy of the doc (`useDocSession`'s `Y.Doc`, kept in step
 * with main's, `DocSync.ts`), the Slides editor's commands written into
 * it (`writeDeckToYDoc`), and this person's undo. `spaceSlidesSession.ts`
 * puts the editor's session over it.
 *
 * - Each edit reads the deck, applies Studio's commands to it and writes
 *   only what differs, in one synchronous transaction: no remote update
 *   lands between the read and the write, so the write never deletes or
 *   overwrites what it did not read. New slides and objects take ids the
 *   editor makes at random (`slide-<uuid>`, `el-<uuid>`), never counted
 *   ones two people could both pick.
 * - Undo is the standard Yjs undo (`Y.UndoManager`) and only tracks this
 *   window's own edits: another person's edits arrive with the remote
 *   origin and are never undone here, so undo is per person. Edits with
 *   the same `mergeKey` close together (or always, with
 *   `mergeAcrossPauses`) are one undo step, as in Studio.
 * - A deck holding a format marker newer than this build knows
 *   (`formatVersion.<n>` in the `deck` map) is read-only here.
 * - Its read is kept until the doc changes; slides and objects that read
 *   the same as before keep their objects, so the editor redraws only what
 *   changed.
 */

/** The origin of this window's edits that undo tracks. */
const undoableOrigin = Symbol("space deck edit");
/** The origin of this window's edits that undo leaves alone: a slide put back in an emptied deck. */
const lastingOrigin = Symbol("space deck lasting edit");

/** How close together edits with one `mergeKey` must be to share an undo step, as in Studio. */
export const spaceDeckMergeWindowMs = 1_500;

/** Said when an edit comes while the deck is read-only. */
export const spaceDeckReadOnly = "This deck is read-only.";

const formatMarkerPattern = /^formatVersion\.([1-9][0-9]{0,8})$/;

/** Whether the deck's `deck` map names a format newer than this build reads. */
const isNewerFormat = (ydoc: Y.Doc): boolean => {
  for (const [key, value] of ydoc.getMap<unknown>(deckRootNames.meta).entries()) {
    const version = Number(formatMarkerPattern.exec(key)?.[1] ?? Number.NaN);
    if (value === true && version > docKindFormatVersions.slides) return true;
  }
  return false;
};

export interface SpaceDeck {
  /** The deck as the copy reads now (`readDeckFromYDoc`); its `slides` can be empty. */
  readonly deck: () => StudioSlidesDeck;
  /** Whether the deck names a format newer than this build reads: then it is read-only. */
  readonly unsupportedFormat: () => boolean;
  /**
   * Applies `commands` as one undo step (or joins the last, `options`).
   * Answers why it could not, and then writes nothing; `null` when done
   * or when the commands change nothing.
   */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => string | null;
  /**
   * Puts one slide (Title layout, as a new deck's) in a deck that holds
   * none: one nobody wrote yet, or whose last slides two people deleted
   * at once. Kept out of undo, so undo never empties the deck again.
   * `false` when the deck holds a slide, or is read-only.
   */
  readonly addInitialSlide: (slideId?: string) => boolean;
  /** Undoes this person's last edit still in the copy; `false` when there is none. */
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: () => boolean;
  readonly canRedo: () => boolean;
  /** Calls `listener` after every change of the copy (anyone's) and of the undo stacks. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly destroy: () => void;
}

/** The last edit, to judge whether the next one joins its undo step. */
interface LastEdit {
  readonly mergeKey: string | undefined;
  readonly at: number;
}

const sameJson = new WeakMap<object, string>();
const jsonOf = (value: object): string => {
  let json = sameJson.get(value);
  if (json === undefined) {
    json = JSON.stringify(value);
    sameJson.set(value, json);
  }
  return json;
};

/** `next`'s elements, each one that reads as one of `before`'s replaced by it. */
const shareElements = (
  next: ReadonlyArray<StudioSlideElement>,
  before: ReadonlyArray<StudioSlideElement>,
): ReadonlyArray<StudioSlideElement> => {
  const byId = new Map(before.map((element) => [element.id, element]));
  return next.map((element) => {
    const old = byId.get(element.id);
    return old !== undefined && jsonOf(old) === jsonOf(element) ? old : element;
  });
};

/** `next` with every slide and element that reads as `before`'s replaced by `before`'s object. */
const shareUnchanged = (next: StudioSlidesDeck, before: StudioSlidesDeck | null) => {
  if (before === null) return next;
  const byId = new Map(before.slides.map((slide) => [slide.id, slide]));
  const slides = next.slides.map((slide): StudioSlide => {
    const old = byId.get(slide.id);
    if (old === undefined) return slide;
    if (jsonOf(old) === jsonOf(slide)) return old;
    return { ...slide, elements: shareElements(slide.elements, old.elements) };
  });
  const theme = jsonOf(before.theme) === jsonOf(next.theme) ? before.theme : next.theme;
  return { ...next, theme, slides };
};

export function makeSpaceDeck(
  ydoc: Y.Doc,
  options: {
    /** The time, for merging edits into one undo step; `Date.now` unless a test gives one. */
    readonly now?: () => number;
  } = {},
): SpaceDeck {
  const now = options.now ?? Date.now;
  const undo = new Y.UndoManager(
    [
      ydoc.getMap(deckRootNames.meta),
      ydoc.getArray(deckRootNames.slideOrder),
      ydoc.getMap(deckRootNames.slides),
    ],
    {
      trackedOrigins: new Set([undoableOrigin]),
      // Steps are split here (`stopCapturing`), by `mergeKey`, not by Yjs's own timer.
      captureTimeout: Number.POSITIVE_INFINITY,
    },
  );
  const listeners = new Set<() => void>();
  let read: StudioSlidesDeck | null = null;
  let lastRead: StudioSlidesDeck | null = null;
  let newer: boolean | null = null;
  let lastEdit: LastEdit | null = null;

  const tell = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const onUpdate = () => {
    read = null;
    newer = null;
    tell();
  };
  ydoc.on("update", onUpdate);
  undo.on("stack-item-added", tell);
  undo.on("stack-item-popped", tell);
  undo.on("stack-cleared", tell);

  const deck = () => {
    if (read === null) {
      read = shareUnchanged(readDeckFromYDoc(ydoc), lastRead);
      lastRead = read;
    }
    return read;
  };
  const unsupportedFormat = () => {
    newer ??= isNewerFormat(ydoc);
    return newer;
  };

  /** Writes `next` over `previous` (the copy's read now) with `origin`, as one transaction. */
  const write = (next: StudioSlidesDeck, previous: StudioSlidesDeck, origin: symbol) => {
    ydoc.transact(() => writeDeckToYDoc(ydoc, next, previous), origin);
  };

  return {
    deck,
    unsupportedFormat,
    apply: (commands, applyOptions) => {
      if (unsupportedFormat()) return spaceDeckReadOnly;
      // Read and written in one turn: no remote update lands in between.
      const previous = deck();
      const result = applyStudioSlidesCommands(previous, commands, studioSlidesDeckOnly);
      if (!result.ok) return result.message;
      if (result.deck === previous) return null;
      const shown = collectReferencedSlideAssetIds(result.deck).size;
      if (
        shown > studioMaxDocumentAssets &&
        shown > collectReferencedSlideAssetIds(previous).size
      ) {
        return studioSlideImageRefusals.tooMany;
      }
      const at = now();
      const key = applyOptions?.mergeKey;
      const joins =
        key !== undefined &&
        lastEdit?.mergeKey === key &&
        undo.canUndo() &&
        (applyOptions?.mergeAcrossPauses === true || at - lastEdit.at < spaceDeckMergeWindowMs);
      if (!joins) undo.stopCapturing();
      write(result.deck, previous, undoableOrigin);
      lastEdit = { mergeKey: key, at };
      return null;
    },
    addInitialSlide: (slideId = newSpaceSlideId()) => {
      const previous = deck();
      if (unsupportedFormat() || previous.slides.length > 0) return false;
      const slide = newStudioSlideFromLayout("title", slideId, previous.theme);
      write({ ...previous, slides: [slide] }, previous, lastingOrigin);
      return true;
    },
    undo: () => {
      if (unsupportedFormat()) return false;
      lastEdit = null;
      return undo.undo() !== null;
    },
    redo: () => {
      if (unsupportedFormat()) return false;
      lastEdit = null;
      return undo.redo() !== null;
    },
    canUndo: () => undo.canUndo(),
    canRedo: () => undo.canRedo(),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy: () => {
      ydoc.off("update", onUpdate);
      undo.destroy();
      listeners.clear();
    },
  };
}

/**
 * How a Space deck's page stands (board C22, in "deck" words), as a
 * workbook's does (`sheetPageViewOf`):
 *
 * - `loading`: nothing to show yet: main has not answered, or this
 *   computer has no copy and the room's has not arrived. A copy cached
 *   here opens without it.
 * - `failed`: it could not open, or the connection failed with no copy
 *   here: Try again, and a way back to the Space.
 * - `ready`: the editor. A deck that was ready once never goes back to
 *   loading or failed (`everReady`). A synced deck with no slides is
 *   ready too (never one only connected: its slides may be on their way): the page offers to add one (`SpaceDeck.addInitialSlide`).
 */
export type DeckPageView = "loading" | "failed" | "ready";

export function deckPageViewOf(input: {
  /** Why opening failed, or `null`. */
  readonly error: string | null;
  readonly state: DocSessionState | null;
  /** How many slides the window's copy holds now. */
  readonly slideCount: number;
  /** Whether this page was `ready` before. */
  readonly everReady: boolean;
}): DeckPageView {
  if (input.everReady) {
    return "ready";
  }
  if (input.error !== null) {
    return "failed";
  }
  if (input.slideCount > 0) {
    return "ready";
  }
  const state = input.state;
  if (state === null || state.status === "connecting") {
    return "loading";
  }
  // Synced, or ended: whatever the copy holds is all there is to show.
  if (state.synced || (state.status !== "offline" && state.status !== "live")) {
    return "ready";
  }
  // Connected but the room's copy not here yet: an empty copy is not an empty deck.
  return state.status === "offline" ? "failed" : "loading";
}
