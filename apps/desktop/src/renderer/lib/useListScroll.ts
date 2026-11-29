import type { OlderMessagesStatus } from "@zeke/shared";
import { useEffect, useLayoutEffect, useRef } from "react";

/** At or within this many pixels of the bottom counts as being at the bottom. */
const nearBottomPx = 8;
/** Scrolling to within this many pixels of the top loads the older messages. */
const loadOlderWithinPx = 300;

/** Where the scroller stood after the last change or scroll. */
interface ScrollSnapshot {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly atBottom: boolean;
}

const measure = (scroller: HTMLElement): ScrollSnapshot => ({
  scrollTop: scroller.scrollTop,
  scrollHeight: scroller.scrollHeight,
  atBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= nearBottomPx,
});

/**
 * Whether `scroller` has a size. While Settings is open the list is
 * hidden (`display: none`): it measures as nothing (everything at 0, and
 * so "at the bottom") and setting `scrollTop` does nothing. So while it is
 * hidden the snapshot is not measured again, and a move the rules ask for
 * is owed (`OwedMove`) and made once the list has a size again; the
 * browser keeps the scroll offset meanwhile.
 */
const isLaidOut = (scroller: HTMLElement) => scroller.clientHeight > 0;

/**
 * A move asked for while the list was hidden: to the bottom, or keeping
 * the message that was first in view where it was, which the snapshot
 * taken before the list was hidden still computes. The bottom wins over
 * keeping a message: a list that stayed visible would have ended at the
 * bottom whichever of the two came first.
 */
type OwedMove = "bottom" | "keep-first";

/** Makes `move` on `scroller`; `was` is the snapshot from before the messages changed. */
const makeMove = (scroller: HTMLElement, move: OwedMove, was: ScrollSnapshot) => {
  if (move === "bottom") {
    scrollToBottom(scroller);
  } else {
    // Older messages were added above: keep the same message in view.
    scroller.scrollTop = was.scrollTop + (scroller.scrollHeight - was.scrollHeight);
  }
};

const scrollToBottom = (scroller: HTMLElement) => {
  scroller.scrollTop = scroller.scrollHeight;
};

/**
 * Where a list of messages scrolls: the channel's main list, and a
 * thread's replies in its panel. The component that uses it is keyed by
 * what it shows (the channel, the thread), so each starts afresh.
 *
 * - When the messages first appear, it shows the newest at the bottom.
 * - When messages are added at the bottom (a send, a reload), it stays at
 *   the bottom if it was there, and always when the new last one is the
 *   person's own (`lastIsOwn`). Someone who scrolled up to read is not
 *   moved by others' messages.
 * - When older messages are added at the top, the message the person was
 *   looking at stays where it was: the scroll position moves by exactly
 *   the height that was added above. That is done here, by hand, and the
 *   scroller sets `overflow-anchor: none` so Chromium's own scroll
 *   anchoring does not move it a second time. The rule by hand is the one
 *   relied on because it is deterministic, keyed on the first message's
 *   id, and can be tested; Chromium's anchoring picks its own anchor node.
 * - Near the top, it loads the older messages, once per first message,
 *   and never while a load is out or after one failed (then Try again).
 * - A row drawn for the first time, a code block, a font that loads late
 *   or a window resized all change heights without a new message: someone
 *   at the bottom stays there.
 *
 * Put `scroller` and `onScroll` on the scrolling element and `content` on
 * the element inside it that holds the rows.
 */
export function useListScroll({
  messages,
  lastId,
  lastIsOwn,
  older,
}: {
  /** The loaded messages, oldest first: the first one's id decides what was added above. */
  messages: ReadonlyArray<{ readonly id: string }>;
  /** The id of the last row, unsent rows included. */
  lastId: string | undefined;
  /** Whether the last row is the person's own. */
  lastIsOwn: boolean;
  older: {
    readonly hasOlder: boolean;
    readonly status: OlderMessagesStatus;
    readonly load: () => Promise<unknown>;
  };
}) {
  const scroller = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const snapshot = useRef<ScrollSnapshot>({ scrollTop: 0, scrollHeight: 0, atBottom: true });
  // The first and last message ids the scroll position was last set for.
  const shown = useRef<{ firstId: string | undefined; lastId: string | undefined }>({
    firstId: undefined,
    lastId: undefined,
  });
  // A move the rules asked for while the list was hidden (see `isLaidOut`).
  const owed = useRef<OwedMove | undefined>(undefined);
  // The first message id when older messages were last asked for.
  const askedOlderBefore = useRef<string | undefined>(undefined);
  const firstId = messages[0]?.id;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) {
      return;
    }
    const before = shown.current;
    const was = snapshot.current;
    let move: OwedMove | undefined;
    if (before.firstId === undefined) {
      move = "bottom";
    } else if (firstId !== before.firstId) {
      // Older messages added above keep the same message in view; a
      // reload that replaced the messages has nothing to keep in view.
      move = messages.some((message) => message.id === before.firstId) ? "keep-first" : "bottom";
    }
    if (before.lastId !== undefined && lastId !== before.lastId) {
      // The person's own new message is shown even if they had scrolled up.
      if (was.atBottom || lastIsOwn) {
        move = "bottom";
      }
    }
    shown.current = { firstId, lastId };
    // With a move still owed from while the list was hidden, both count
    // (the snapshot is still from before it was hidden).
    const due = owed.current === "bottom" || move === "bottom" ? "bottom" : (move ?? owed.current);
    if (!isLaidOut(element)) {
      owed.current = due;
      return;
    }
    owed.current = undefined;
    if (due !== undefined) {
      makeMove(element, due, was);
    }
    snapshot.current = measure(element);
  }, [messages, firstId, lastId, lastIsOwn]);

  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (element === null || inner === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (!isLaidOut(element)) {
        return;
      }
      if (owed.current !== undefined) {
        // Shown again: make the move asked for while hidden.
        makeMove(element, owed.current, snapshot.current);
        owed.current = undefined;
      } else if (snapshot.current.atBottom) {
        scrollToBottom(element);
      }
      snapshot.current = measure(element);
    });
    observer.observe(inner);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const element = scroller.current;
    // While a move is owed, the snapshot from before the list was hidden
    // is what that move is computed from: it is not measured again.
    if (element === null || owed.current !== undefined) {
      return;
    }
    snapshot.current = measure(element);
    if (
      element.scrollTop <= loadOlderWithinPx &&
      older.hasOlder &&
      older.status === "idle" &&
      askedOlderBefore.current !== firstId
    ) {
      askedOlderBefore.current = firstId;
      void older.load();
    }
  };

  return { scroller, content, onScroll };
}
