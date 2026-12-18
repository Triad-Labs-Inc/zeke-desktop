import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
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
  /** Resolves once every change so far is saved; `false` if one could not be. */
  readonly whenSaved: () => Promise<boolean>;
}

export const useSlidesSession = (session: SlidesSession): SlidesSessionSnapshot =>
  useSyncExternalStore(session.subscribe, session.getSnapshot);
