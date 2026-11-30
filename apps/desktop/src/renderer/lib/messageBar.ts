import {
  createContext,
  type FocusEvent,
  type PointerEvent,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Which row of a list of messages has the bar over its message
 * (`message-actions.tsx`): one row at a time, so the list mounts one bar,
 * not one per row. The list is not virtualised, and a bar per row (a
 * toolbar, its buttons, their tooltips and a menu) tripled the time a
 * channel took to open.
 *
 * The row with the bar is, in this order:
 * 1. the one whose More menu is open, so the bar stays while the pointer
 *    goes elsewhere;
 * 2. of the row under the pointer and the row holding keyboard focus, the
 *    one that changed last.
 *
 * Only keyboard focus counts (`:focus-visible`): a focus a click left
 * behind, such as Reply in thread after the thread panel closes, would
 * otherwise keep the bar while the pointer shows another row's.
 *
 * The list's element handles the pointer and the focus once for all its
 * rows ({@link MessageBarStore.handlers}, spread on it). A row reads only
 * whether it has the bar ({@link useHasMessageBar}), and only the row
 * losing it and the row gaining it are told, so moving the pointer
 * renders two rows at most, synchronously (`useSyncExternalStore`), so
 * the bar never shows a frame late.
 *
 * Without the bar, a row holds one plain button in its place, out of
 * sight (`data-message-actions`), so Tab still reaches the row's actions:
 * focusing it gives the row the bar, which takes the focus as it mounts
 * ({@link MessageBarStore.takeFocusRequest}).
 */
export interface MessageBarStore {
  /** The id of the row with the bar, or `null`. */
  readonly rowWithBar: () => string | null;
  /** Calls `listener` when `messageId` gains or loses the bar. */
  readonly subscribe: (messageId: string, listener: () => void) => () => void;
  /** The row under the pointer, for the E key (`useListEditing`). */
  readonly pointedRow: () => HTMLElement | null;
  /** The More menu of `messageId` opened or closed. */
  readonly menuOpenChanged: (messageId: string, open: boolean) => void;
  /**
   * Whether the bar of `messageId`, just mounted, should take the focus
   * (its row's stand-in button had it), and on which of its buttons
   * (`label`, its name, from {@link focusRowActions}; `null` for the bar's
   * tab stop). `undefined` for no; answers once.
   */
  readonly takeFocusRequest: (messageId: string) => { readonly label: string | null } | undefined;
  /** Spread on the element holding the list's rows. */
  readonly handlers: {
    readonly onPointerOver: (event: PointerEvent<HTMLElement>) => void;
    readonly onPointerOut: (event: PointerEvent<HTMLElement>) => void;
    readonly onFocus: (event: FocusEvent<HTMLElement>) => void;
    readonly onBlur: (event: FocusEvent<HTMLElement>) => void;
  };
}

/** What marks a row's stand-in for its bar. */
export const barStandInAttribute = "data-message-actions";
/** What marks the bar itself. */
export const barAttribute = "data-message-bar";
/** On the stand-in, while it is being focused: the bar's button to focus. */
const focusLabelAttribute = "data-focus-label";

/**
 * Gives the focus to the button of `row`'s bar named `label` (its
 * `aria-label`), else to the bar's tab stop: at once when the row has the
 * bar, else through its stand-in, which brings the bar. For the focus to
 * come back to a row's actions once what they opened closes (an edit box,
 * the thread panel). Says whether the row had either.
 */
export const focusRowActions = (row: Element, label: string): boolean => {
  const bar = row.querySelector(`[${barAttribute}]`);
  if (bar !== null) {
    focusBarButton(bar, label);
    return true;
  }
  const standIn = row.querySelector<HTMLElement>(`[${barStandInAttribute}]`);
  if (standIn === null) {
    return false;
  }
  standIn.setAttribute(focusLabelAttribute, label);
  standIn.focus();
  standIn.removeAttribute(focusLabelAttribute);
  return true;
};

/** Focuses the button of `bar` named `label`, else its tab stop. */
export const focusBarButton = (bar: Element, label: string | null) => {
  const buttons = [...bar.querySelectorAll<HTMLElement>("button")];
  (
    buttons.find((button) => label !== null && button.getAttribute("aria-label") === label) ??
    buttons.find((button) => button.tabIndex === 0) ??
    buttons[0]
  )?.focus();
};

const rowOf = (target: EventTarget | null): HTMLElement | null => {
  const row = target instanceof Element ? target.closest("[data-message-id]") : null;
  return row instanceof HTMLElement ? row : null;
};

/** Whether `element` has the focus from the keyboard, as the browser decides it. */
const hasKeyboardFocus = (element: Element) => {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
};

/**
 * The row whose bar a focus on `element` asks for: its row's id when the
 * focus is from the keyboard, and not in an edit box (a row whose edit box
 * is open shows no bar), else `null`.
 */
const rowFocusedFrom = (element: Element): string | null =>
  hasKeyboardFocus(element) && element.closest("[data-message-edit]") === null
    ? (rowOf(element)?.dataset["messageId"] ?? null)
    : null;

/** The row holding keyboard focus now, read from the page. */
const focusedNow = () => {
  const active = document.activeElement;
  return active === null ? null : rowFocusedFrom(active);
};

const isStandIn = (target: EventTarget | null) =>
  target instanceof Element && target.hasAttribute(barStandInAttribute);

export function createMessageBarStore(): MessageBarStore {
  let pointed: HTMLElement | null = null;
  let focused: string | null = null;
  let menuOpen: string | null = null;
  let pointerLast = true;
  let shown: string | null = null;
  let focusRequest: { readonly messageId: string; readonly label: string | null } | null = null;
  const listeners = new Map<string, Set<() => void>>();

  const tell = (messageId: string | null) => {
    if (messageId !== null) {
      for (const listener of listeners.get(messageId) ?? []) {
        listener();
      }
    }
  };
  const settle = () => {
    const pointedId = pointed?.dataset["messageId"] ?? null;
    const next = menuOpen ?? (pointerLast ? (pointedId ?? focused) : (focused ?? pointedId));
    if (next !== shown) {
      const before = shown;
      shown = next;
      tell(before);
      tell(next);
    }
  };
  let leavePending = false;
  /** The pointer left the list. */
  const leave = () => {
    leavePending = false;
    pointed = null;
    // A focus that went away with its element (an edit box that closed)
    // sends no event: read it again.
    focused = focusedNow();
    settle();
  };

  return {
    rowWithBar: () => shown,
    subscribe: (messageId, listener) => {
      const set = listeners.get(messageId) ?? new Set();
      set.add(listener);
      listeners.set(messageId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listeners.delete(messageId);
        }
      };
    },
    pointedRow: () => pointed,
    menuOpenChanged: (messageId, open) => {
      if (open) {
        menuOpen = messageId;
      } else if (menuOpen === messageId) {
        menuOpen = null;
        // The menu gave the focus back to More, or an item moved it on.
        focused = focusedNow();
      }
      settle();
    },
    takeFocusRequest: (messageId) => {
      if (focusRequest?.messageId !== messageId) {
        return undefined;
      }
      const { label } = focusRequest;
      focusRequest = null;
      return { label };
    },
    handlers: {
      onPointerOver: (event) => {
        leavePending = false;
        const row = rowOf(event.target);
        if (row !== pointed || !pointerLast) {
          pointed = row;
          pointerLast = true;
          settle();
        }
      },
      onPointerOut: (event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) {
          return;
        }
        if (next !== null) {
          leave();
          return;
        }
        // Nothing said where the pointer went: it left the window, or the
        // element under it went away. Left, unless it shows up over the
        // list again before the end of this task.
        leavePending = true;
        queueMicrotask(() => {
          if (leavePending) {
            leave();
          }
        });
      },
      onFocus: (event) => {
        const row = rowOf(event.target);
        const messageId = row?.dataset["messageId"] ?? null;
        if (isStandIn(event.target)) {
          // A click or a screen reader's press counts as much as Tab.
          focusRequest =
            messageId === null
              ? null
              : { messageId, label: event.target.getAttribute(focusLabelAttribute) };
          focused = messageId;
        } else {
          focused = rowFocusedFrom(event.target);
        }
        pointerLast = false;
        settle();
      },
      onBlur: (event) => {
        // The stand-in gives way to the bar, which takes the focus next.
        if (isStandIn(event.target)) {
          return;
        }
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          focused = null;
          settle();
        }
      },
    },
  };
}

/** The bar store of the list a row is in; `null` outside one, where no row has the bar. */
export const MessageBarContext = createContext<MessageBarStore | null>(null);

/** A bar store for one list, kept for the list's life. */
export function useMessageBarStore(): MessageBarStore {
  const [store] = useState(createMessageBarStore);
  return store;
}

const noSubscription = () => () => {};

/** Whether the row of `messageId` has the bar now. */
export function useHasMessageBar(messageId: string): boolean {
  const store = useContext(MessageBarContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? noSubscription() : store.subscribe(messageId, listener),
    [store, messageId],
  );
  return useSyncExternalStore(subscribe, () => store?.rowWithBar() === messageId);
}
