import {
  createContext,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Which rows of a list of messages mount the bar over their message
 * (`message-actions.tsx`), and on which it shows. A bar mounts on one or
 * two rows at a time, not one per row: the list is not virtualised, and a
 * bar per row (a toolbar, its buttons, their tooltips and a menu) tripled
 * the time a channel took to open.
 *
 * One bar shows at most. It shows on, in this order:
 * 1. the row whose More menu is open, so the bar stays while the pointer
 *    goes elsewhere;
 * 2. of the row under the pointer and the row holding the focus, the one
 *    that changed last: the pointer moving onto a row, or the focus
 *    arriving (or a key pressed where it is).
 *
 * The row whose bar holds the focus keeps the bar mounted until the focus
 * leaves it, shown or not: a bar unmounted with the focus inside drops the
 * focus on the page's body, and the next Tab starts from the top. While
 * the pointer shows another row's bar, it stays where it is, focusable,
 * only transparent, letting the pointer through and no toolbar to a
 * screen reader (`MessageActionBar`), so Tab goes on from
 * it; a key pressed in it, or the pointer coming back or leaving the
 * list, shows it again. That is the second row that can mount a bar.
 *
 * Why the pointer can hide a bar whose focus is from the keyboard: Escape
 * and Enter in an edit box give the focus back to More from the keyboard,
 * which the browser then shows as keyboard focus, so a rule where keyboard
 * focus wins would leave every other row without a bar after each edit,
 * until a click elsewhere. Only the look goes: the focus stays, and the
 * next key brings the bar back.
 *
 * A focus elsewhere in a row (not in its bar) counts only from the
 * keyboard (`:focus-visible`): a focus a click left on, say, the line
 * under a message would otherwise bring the bar back when the pointer
 * leaves. Such a row loses no focus when its bar goes.
 *
 * The list's element handles the pointer, the focus and the keys once for
 * all its rows ({@link MessageBarStore.handlers}, spread on it). A row
 * reads only its own bar ({@link useMessageBar}), and only the rows whose
 * bar changes are told, so moving the pointer renders two rows at most,
 * synchronously (`useSyncExternalStore`), so the bar never shows a frame
 * late.
 *
 * Without the bar, a row holds one plain button in its place, out of
 * sight (`data-message-actions`), so Tab still reaches the row's actions:
 * focusing it gives the row the bar, which takes the focus as it mounts
 * ({@link MessageBarStore.takeFocusRequest}).
 */
export interface MessageBarStore {
  /** Whether the row of `messageId` mounts the bar, and shows it. */
  readonly barOf: (messageId: string) => MessageBarState;
  /** Calls `listener` when the bar of `messageId` changes. */
  readonly subscribe: (messageId: string, listener: () => void) => () => void;
  /** The row under the pointer, for the E key (`useListEditing`). */
  readonly pointedRow: () => HTMLElement | null;
  /** The More menu of `messageId` opened or closed (or went with its bar). */
  readonly menuOpenChanged: (messageId: string, open: boolean) => void;
  /**
   * Whether the bar of `messageId`, just mounted, should take the focus
   * (its row's stand-in button had it), and on which of its buttons
   * (`label`, its name, from {@link focusRowActions}; `null` for the bar's
   * tab stop). `undefined` for no; answers once.
   */
  readonly takeFocusRequest: (messageId: string) => { readonly label: string | null } | undefined;
  /** The list unmounted: a read of the focus still waiting is not done. */
  readonly dispose: () => void;
  /** Spread on the element holding the list's rows. */
  readonly handlers: {
    readonly onPointerOver: (event: PointerEvent<HTMLElement>) => void;
    readonly onPointerOut: (event: PointerEvent<HTMLElement>) => void;
    readonly onFocus: (event: FocusEvent<HTMLElement>) => void;
    readonly onBlur: (event: FocusEvent<HTMLElement>) => void;
    readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  };
}

/** A row's bar: shown, mounted but not shown (it holds the focus), or not mounted. */
export type MessageBarState = "shown" | "hidden" | null;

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

const isStandIn = (target: EventTarget | null) =>
  target instanceof Element && target.hasAttribute(barStandInAttribute);

export function createMessageBarStore(): MessageBarStore {
  /** The element the handlers are on, learnt from their events. */
  let list: HTMLElement | null = null;
  let pointed: HTMLElement | null = null;
  let pointerLast = true;
  /** Where the pointer was at its last event over the list. */
  let pointerAt = { x: Number.NaN, y: Number.NaN };
  /**
   * Whether Tab, in the list, was the last input before the pointer's last
   * move: a Tab can scroll the list under a pointer that rests.
   */
  let tabLast = false;
  let menuOpen: string | null = null;
  /**
   * The row holding the focus: in its bar or stand-in, or keyboard focus
   * elsewhere in it outside an edit box.
   */
  let focused: string | null = null;
  /** The row whose bar holds the focus. */
  let barFocus: string | null = null;
  let shown: string | null = null;
  let hidden: string | null = null;
  let focusRequest: { readonly messageId: string; readonly label: string | null } | null = null;
  /** The read of the focus once a closed More menu is done, while it waits. */
  let menuCloseTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Map<string, Set<() => void>>();

  const stateOf = (messageId: string): MessageBarState =>
    messageId === shown ? "shown" : messageId === hidden ? "hidden" : null;
  const tell = (messageId: string) => {
    for (const listener of listeners.get(messageId) ?? []) {
      listener();
    }
  };

  /** Reads who holds the focus from the element that has it. */
  const readFocus = (element: Element | null) => {
    const inList = element !== null && (list === null || list.contains(element));
    const messageId = inList ? (rowOf(element)?.dataset["messageId"] ?? null) : null;
    if (element === null || messageId === null) {
      focused = null;
      barFocus = null;
      return;
    }
    barFocus = element.closest(`[${barAttribute}]`) === null ? null : messageId;
    focused =
      barFocus !== null ||
      (hasKeyboardFocus(element) && element.closest("[data-message-edit]") === null)
        ? messageId
        : null;
  };
  /**
   * Reads the focus again from the page: a focus that went away with its
   * element (an edit box that closed) sends no event.
   */
  const readFocusNow = () => readFocus(document.activeElement);

  const shownRow = (pointedId: string | null): string | null =>
    menuOpen ?? (pointerLast ? (pointedId ?? focused) : (focused ?? pointedId));

  const settle = () => {
    const nextShown = shownRow(pointed?.dataset["messageId"] ?? null);
    const nextHidden = barFocus !== null && barFocus !== nextShown ? barFocus : null;
    // A request for a bar that is not mounting is not taken later, when
    // the pointer brings that bar: it would pull the focus.
    if (
      focusRequest !== null &&
      focusRequest.messageId !== nextShown &&
      focusRequest.messageId !== nextHidden
    ) {
      focusRequest = null;
    }
    if (nextShown === shown && nextHidden === hidden) {
      return;
    }
    const before = new Map<string, MessageBarState>();
    for (const messageId of [shown, hidden, nextShown, nextHidden]) {
      if (messageId !== null) {
        before.set(messageId, stateOf(messageId));
      }
    }
    shown = nextShown;
    hidden = nextHidden;
    for (const [messageId, state] of before) {
      if (stateOf(messageId) !== state) {
        tell(messageId);
      }
    }
  };
  let leavePending = false;
  /** The pointer left the list. */
  const leave = () => {
    leavePending = false;
    pointed = null;
    readFocusNow();
    settle();
  };

  return {
    barOf: stateOf,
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
        const active = document.activeElement;
        if (active !== null && list?.contains(active) === true) {
          // An item already moved the focus into the list.
          readFocus(active);
        } else {
          // The menu tells its close while the focus is still on its item,
          // outside the row (or already on the body), and gives the focus
          // back to More after it, at once or (a chosen item) in a
          // microtask. Read now, the row would lose its bar and More with
          // it, dropping the focus on the body: count the focus as back on
          // More, and read the page once the menu is done (a task later),
          // for an item that moved it out of the list.
          barFocus = messageId;
          focused = messageId;
          clearTimeout(menuCloseTimer);
          menuCloseTimer = setTimeout(() => {
            menuCloseTimer = undefined;
            readFocusNow();
            settle();
          });
        }
      }
      settle();
    },
    dispose: () => {
      clearTimeout(menuCloseTimer);
      menuCloseTimer = undefined;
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
        list = event.currentTarget;
        leavePending = false;
        const row = rowOf(event.target);
        // The browser sends these again, with the pointer where it was,
        // when the row under a resting pointer changes its layout (its
        // bar hiding): that is not the pointer coming back, and must not
        // take the bar from the focus a key just gave it.
        const moved = event.clientX !== pointerAt.x || event.clientY !== pointerAt.y;
        pointerAt = { x: event.clientX, y: event.clientY };
        if (moved) {
          tabLast = false;
        } else if (tabLast && row !== pointed) {
          // Tab scrolled the list under a resting pointer: another row
          // came under it, but the pointer did not move, and the focus Tab
          // gave keeps the bar.
          pointed = row;
          settle();
          return;
        }
        if (row !== pointed || (!pointerLast && moved)) {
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
        list = event.currentTarget;
        if (isStandIn(event.target)) {
          const messageId = rowOf(event.target)?.dataset["messageId"] ?? null;
          // A click or a screen reader's press counts as much as Tab.
          focusRequest =
            messageId === null
              ? null
              : { messageId, label: event.target.getAttribute(focusLabelAttribute) };
          focused = messageId;
          barFocus = null;
        } else {
          readFocus(event.target);
        }
        pointerLast = false;
        settle();
      },
      onBlur: (event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) {
          // The focus event that follows says where it went.
          return;
        }
        if (isStandIn(event.target)) {
          if (next === null) {
            // The stand-in gives way to the bar, which takes the focus next.
            return;
          }
          // The focus went elsewhere before the bar came for it.
          focusRequest = null;
        }
        if (next === null) {
          // The window lost the focus, which stays on the element and comes
          // back to it, or the element went away: read the page once this
          // task is done.
          queueMicrotask(() => {
            readFocusNow();
            settle();
          });
          return;
        }
        readFocus(null);
        settle();
      },
      onKeyDown: (event) => {
        tabLast = event.key === "Tab";
        // A key pressed in a bar the pointer hid: the person works it from
        // the keyboard, so it shows again.
        if (
          barFocus !== null &&
          pointerLast &&
          event.target instanceof Element &&
          event.target.closest(`[${barAttribute}]`) !== null
        ) {
          pointerLast = false;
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
  const [store] = useState(() => createMessageBarStore());
  useEffect(() => store.dispose, [store]);
  return store;
}

const noSubscription = () => () => {};

/** Whether the row of `messageId` mounts the bar now, and shows it. */
export function useMessageBar(messageId: string): MessageBarState {
  const store = useContext(MessageBarContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? noSubscription() : store.subscribe(messageId, listener),
    [store, messageId],
  );
  return useSyncExternalStore(subscribe, () => store?.barOf(messageId) ?? null);
}
