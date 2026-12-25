import { createContext } from "react";
import { modalDialogIsOpen } from "./modalDialog.ts";

/**
 * Where the person is in Studio's conversations: how far each was scrolled
 * when they left it, which long texts they unfolded, and where the scroll and
 * the keyboard go when they come to a thread from another one. In memory, for
 * as long as the window is open.
 */

/** What a conversation lends to what is in it. The same object for as long as it is on screen. */
export interface StudioConversation {
  /** When it came on screen, in epoch milliseconds: what arrived later is new to the person. */
  readonly openedAt: number;
  /** Stops following the end, for something the person makes grow where they are. */
  readonly stopFollowing: () => void;
}

export const StudioConversationContext = createContext<StudioConversation>({
  openedAt: Number.POSITIVE_INFINITY,
  stopFollowing: () => undefined,
});

interface Place {
  /** The part of the conversation at the top edge, and how far below that edge it began. */
  readonly partId: string;
  readonly offset: number;
}

const places = new Map<string, Place>();

const partsOf = (viewport: HTMLElement): ReadonlyArray<HTMLElement> => [
  ...viewport.querySelectorAll<HTMLElement>("[data-studio-part]"),
];

/** Notes where a conversation is scrolled to; at its end, that it follows the end. */
export const keepStudioPlace = (
  chatId: string,
  viewport: HTMLElement,
  isFollowing: boolean,
): void => {
  // Hidden under Settings it measures 0, which says nothing.
  if (viewport.clientHeight === 0) return;
  places.delete(chatId);
  if (isFollowing) return;
  const edge = viewport.getBoundingClientRect().top;
  const part = partsOf(viewport).find((each) => each.getBoundingClientRect().bottom > edge);
  const partId = part?.dataset["studioPart"];
  if (part === undefined || partId === undefined) return;
  places.set(chatId, { partId, offset: part.getBoundingClientRect().top - edge });
};

/** Scrolls a conversation to where it was left; `false` when that was its end. */
export const restoreStudioPlace = (chatId: string, viewport: HTMLElement): boolean => {
  const place = places.get(chatId);
  const part = partsOf(viewport).find((each) => each.dataset["studioPart"] === place?.partId);
  if (place === undefined || part === undefined) return false;
  const offset = part.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  viewport.scrollTop += offset - place.offset;
  return true;
};

/** What became of a long text: kept, or a thread would open at another height than it was left. */
export interface StudioFold {
  readonly isLong: boolean;
  readonly isOpen: boolean;
}

const folds = new Map<string, StudioFold>();
const unmeasured: StudioFold = { isLong: false, isOpen: false };

export const readStudioFold = (id: string): StudioFold => folds.get(id) ?? unmeasured;
export const keepStudioFold = (id: string, fold: StudioFold): void => {
  folds.set(id, fold);
};

/** How the person comes to a thread from another one. */
export type StudioArrival =
  | { readonly kind: "into"; readonly chatId: string }
  /** Back to where they were, from `from`. */
  | { readonly kind: "back"; readonly chatId: string; readonly from: string | null };

let arrival: StudioArrival | null = null;

export const expectStudioArrival = (next: StudioArrival): void => {
  arrival = next;
};

/** Once, for the conversation that comes on screen; any other one ends the wait. */
export const takeStudioArrival = (chatId: string): StudioArrival | null => {
  const taken = arrival;
  arrival = null;
  return taken?.chatId === chatId ? taken : null;
};

/** Whether `element` has the focus from the keyboard, as the browser decides it. */
export const hasKeyboardFocus = (element: Element): boolean => {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
};

/** Never away from the sidebar, a pane or the title bar while the keyboard is in use there. */
const mayMoveFocus = (): boolean => {
  if (modalDialogIsOpen()) return false;
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    active.closest("[data-studio-main-column], [data-studio-heading]") !== null ||
    !hasKeyboardFocus(active)
  );
};

const isInSight = (element: Element, viewport: HTMLElement): boolean => {
  const { top, bottom } = element.getBoundingClientRect();
  const edges = viewport.getBoundingClientRect();
  return top >= edges.top && bottom <= edges.bottom;
};

/** The keyboard goes to what led away, on the way back; else to the header, first the way out. */
export const focusAfterStudioArrival = (arrived: StudioArrival, viewport: HTMLElement): void => {
  if (!mayMoveFocus()) return;
  const led =
    arrived.kind === "into" || arrived.from === null
      ? []
      : [
          ...viewport.querySelectorAll<HTMLElement>(
            `[data-studio-leads-to="${CSS.escape(arrived.from)}"]`,
          ),
        ];
  const target =
    led.find((each) => isInSight(each, viewport)) ??
    led[0] ??
    document.querySelector<HTMLElement>("[data-studio-parent-button]") ??
    document.querySelector<HTMLElement>("[data-studio-thread-title]");
  target?.focus({ preventScroll: true });
};

export const resetStudioConversationPlacesForTests = (): void => {
  places.clear();
  folds.clear();
  arrival = null;
};
