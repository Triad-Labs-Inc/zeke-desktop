import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { useSyncExternalStore } from "react";

/**
 * The one interface the Slides editor talks to. Studio supplies an
 * implementation that saves versions locally (`studioSlidesSession.ts`); a
 * shared Space supplies another over its live document. Editor components use
 * only this, so they never see how or where a deck is stored.
 */

/** Why the deck is not saving. Only Studio has these; a Space resolves edits live. */
export interface SlidesSessionProblem {
  readonly kind: "conflict" | "error";
  readonly message: string;
  /** The version someone else saved, for a conflict. */
  readonly latestVersionNumber: number | undefined;
  /** False when an unsaved undo or redo cannot be replayed on the newer deck. */
  readonly canReapply: boolean;
  /** The person closed the banner; the deck still is not saving. */
  readonly dismissed: boolean;
}

export interface SlidesSessionSnapshot {
  readonly deck: StudioSlidesDeck;
  readonly canEdit: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly saving: boolean;
  readonly problem: SlidesSessionProblem | null;
}

export interface SlidesApplyOptions {
  /**
   * Edits with the same key in quick succession share one undo step, such as
   * typing in the speaker notes.
   */
  readonly mergeKey?: string;
}

export interface SlidesSession {
  readonly getSnapshot: () => SlidesSessionSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Applies the commands as one undo step. Returns why it could not, or `null`. */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => string | null;
  readonly undo: () => void;
  readonly redo: () => void;
  /** Drops unsaved changes and shows the latest saved deck. */
  readonly reloadLatest: () => void;
  /** Puts unsaved changes on top of the latest saved deck. */
  readonly reapplyEdits: () => void;
  readonly dismissProblem: () => void;
  readonly showProblem: () => void;
  /** Resolves once every change so far is saved; `false` if one could not be. */
  readonly whenSaved: () => Promise<boolean>;
}

export const useSlidesSession = (session: SlidesSession): SlidesSessionSnapshot =>
  useSyncExternalStore(session.subscribe, session.getSnapshot);
