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
    if (before.firstId === undefined) {
      scrollToBottom(element);
    } else if (firstId !== before.firstId) {
      if (messages.some((message) => message.id === before.firstId)) {
        // Older messages were added above: keep the same message in view.
        element.scrollTop = was.scrollTop + (element.scrollHeight - was.scrollHeight);
      } else {
        // A reload replaced the messages: there is nothing to keep in view.
        scrollToBottom(element);
      }
    }
    if (before.lastId !== undefined && lastId !== before.lastId) {
      // The person's own new message is shown even if they had scrolled up.
      if (was.atBottom || lastIsOwn) {
        scrollToBottom(element);
      }
    }
    shown.current = { firstId, lastId };
    snapshot.current = measure(element);
  }, [messages, firstId, lastId, lastIsOwn]);

  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (element === null || inner === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (snapshot.current.atBottom) {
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
    if (element === null) {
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
