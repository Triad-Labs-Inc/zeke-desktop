import type { StudioSlideResolvedAsset, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { useSyncExternalStore } from "react";

/**
 * The one interface the Slides editor talks to. Studio supplies an
 * implementation that saves versions locally (`studioSlidesSession.ts`); a
 * shared Space supplies another over its live document. Editor components use
 * only this, so they never see how or where a deck is stored.
 */

/**
 * Why the deck is not saving. Only Studio has these; a Space resolves
 * simultaneous edits live and always reports `null`.
 */
export type SlidesSessionProblem =
  | {
      readonly kind: "conflict";
      readonly message: string;
      /** The version someone else saved, when known. */
      readonly latestVersionNumber: number | undefined;
      /** Drops the unsaved change and shows the latest saved deck. */
      readonly reload: () => void;
      /** Puts the unsaved change on top of the latest deck; `null` when it cannot be replayed. */
      readonly reapply: (() => void) | null;
    }
  | { readonly kind: "error"; readonly message: string };

export interface SlidesSessionSnapshot {
  readonly deck: StudioSlidesDeck;
  /** Pictures this session added, by asset id, shown at once while the deck saves. */
  readonly addedImages: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /**
   * Every picture the deck may show, including ones too large to preview: a
   * pasted image of any other is dropped, as the deck could not declare it.
   */
  readonly pictureIds: ReadonlySet<string>;
  readonly canEdit: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly saving: boolean;
  readonly problem: SlidesSessionProblem | null;
  /**
   * What the person should know about a change the session made itself, such
   * as reapplied edits it left out; a new object each time.
   */
  readonly notice: { readonly message: string } | null;
}

export interface SlidesApplyOptions {
  /**
   * Edits with the same key in quick succession share one undo step, such as
   * typing in the speaker notes.
   */
  readonly mergeKey?: string;
  /**
   * Joins an edit to the newest undo step when that step has the same
   * `mergeKey`, however long apart they are. The key then names one stretch
   * of editing, such as one visit to a cell, so a pause never splits it.
   */
  readonly mergeAcrossPauses?: true;
}

/** A picture taken for the deck: the asset id an image element shows it by. */
export type SlidesImageAnswer =
  | {
      readonly ok: true;
      readonly assetId: string;
      /** The picture's pixel size, or null when its bytes do not tell it. */
      readonly size: { readonly width: number; readonly height: number } | null;
    }
  | { readonly ok: false; readonly message: string };

export interface SlidesImageOptions {
  /**
   * How many pictures the edit that will show this one adds to the deck,
   * counting this one and any taken for it before: 0 when it replaces one.
   */
  readonly adds: number;
}

export interface SlidesSession {
  readonly getSnapshot: () => SlidesSessionSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Applies the commands as one undo step. Returns why it could not, or
   * `null`; it refuses to show more pictures than a document holds.
   */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => string | null;
  /**
   * Takes a picture for the deck, within the slide picture limits. It adds no
   * object: an image element that shows it is a separate, undoable edit.
   * It refuses one the deck has no room to show.
   */
  readonly addImage: (image: File, options: SlidesImageOptions) => Promise<SlidesImageAnswer>;
  readonly undo: () => void;
  readonly redo: () => void;
  /** Resolves once every change so far is saved; `false` if one could not be. */
  readonly whenSaved: () => Promise<boolean>;
}

export const useSlidesSession = (session: SlidesSession): SlidesSessionSnapshot =>
  useSyncExternalStore(session.subscribe, session.getSnapshot);
