import { createContext, type DragEvent, use } from "react";
import type { DocPlace } from "../lib/arrangedPlaces.ts";
import type { Dragged, DropContext, DropSpot, Held, RowZone } from "../lib/dropRules.ts";

/**
 * What `arranging.tsx` shares with the rows and the move dialogs, apart
 * from it as it opens those dialogs itself.
 */

export interface Over {
  /** The target under the pointer, by its own id. */
  readonly target: string;
  readonly zone: RowZone;
  readonly spot: DropSpot;
  /** Whether a drop does anything there. */
  readonly takes: boolean;
  readonly list: DropList;
}

/** The two places that list the same docs and folders at once: a line shows in the one pointed at. */
export type DropList = "sidebar" | "page";

export const DropListContext = createContext<DropList>("sidebar");

/**
 * The target under the pointer, apart from React's state: it changes with
 * every row passed, and only the rows it leaves and enters draw again.
 */
export function makeOverStore() {
  let over: Over | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => over,
    set: (next: Over | null) => {
      if (next === over) return;
      over = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export type OverStore = ReturnType<typeof makeOverStore>;

export interface ArrangingState {
  readonly context: DropContext;
  readonly dragged: Held | null;
  readonly over: OverStore;
  /** What was moved last, for a list that folds its end behind "N more" to show it. */
  readonly lastMoved: { readonly item: Dragged; readonly to: DocPlace | null } | null;
  /** The doc whose move waits to hear who can open it, or `null`. */
  readonly checking: string | null;
  readonly start: (event: DragEvent<HTMLElement>, dragged: Dragged) => void;
  readonly hover: (event: DragEvent<HTMLElement>, over: Omit<Over, "takes">) => void;
  readonly step: (dragged: Dragged, step: -1 | 1) => void;
  readonly move: (dragged: Dragged, spot: DropSpot) => void;
  /** A dialog moved a doc into `to`: says so, and shows it there. */
  readonly moved: (docId: string, to: DocPlace) => void;
}

export const ArrangingContext = createContext<ArrangingState | null>(null);

/** What the rows read; `null` where nothing is arranged (a page shown on its own). */
export const useArrangingState = () => use(ArrangingContext);
