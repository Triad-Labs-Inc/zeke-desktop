import type { OlderMessagesStatus, RevealMessageView } from "@zeke/shared";
import { useEffect, useLayoutEffect, useRef } from "react";

/** At or within this many pixels of the bottom counts as being at the bottom. */
const nearBottomPx = 8;

/**
 * Scrolling to within this many pixels of the top loads older messages:
 * at least 1200 px, or 1.5 viewports on taller windows, so the next page
 * arrives before the person reaches the top.
 */
export const loadOlderWithinPx = (clientHeight: number): number =>
  Math.max(1200, Math.round(clientHeight * 1.5));

/**
 * Where the scroller moves when the anchored row's body shifts from
 * `wasAnchorTop` to `nowAnchorTop` in content coordinates, so the same
 * content stays at the same position in the viewport.
 */
export const scrollAfterAnchorMove = (
  wasScrollTop: number,
  wasAnchorTop: number,
  nowAnchorTop: number,
): number => Math.max(0, wasScrollTop + (nowAnchorTop - wasAnchorTop));

/**
 * The element inside `row` to anchor to: its `[data-message-body]` when it
 * has laid-out height (ignoring any author header or day heading above it
 * that disappears if an older prepend merges the row into a group), else
 * `row` itself (for `DeletedRow` and tests that size only `[data-message-id]`).
 */
const anchorTargetOf = (row: HTMLElement): HTMLElement => {
  const body = row.querySelector<HTMLElement>("[data-message-body]");
  return body !== null && body.getBoundingClientRect().height > 0 ? body : row;
};

/**
 * The row at the view's top: the first whose bottom is below where the
 * view starts, with where it starts (pixels from the top of the content).
 * Rows that leave above it leave wholly above the view, so how far it
 * moved up is the height to scroll back by (`scrollAfterRemoval`).
 */
interface RowAnchor {
  readonly id: string;
  readonly top: number;
}

/** Where the scroller stood after the last change or scroll. */
interface ScrollSnapshot {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly atBottom: boolean;
  /**
   * Row at the top of the view (parent included in `ThreadReplies`), used for
   * ordinary updates, resizes, and removals. Not read at the bottom.
   */
  readonly anchor?: RowAnchor | undefined;
  /**
   * When `anchor` is outside the scrollable `messages` list (the parent above
   * `<OlderMessages>` in `ThreadReplies`), the first visible row inside
   * `messages`, used specifically by `makeMove("keep-first")` on older-page
   * prepends so prepended replies stay anchored without making ordinary parent
   * resizes jump.
   */
  readonly prependAnchor?: RowAnchor | undefined;
}

/**
 * The row at the top of `scroller`'s view among `rows` ({@link RowAnchor}),
 * found by halving: a few measurements whatever the number of rows.
 */
const firstVisibleAnchor = (
  scroller: HTMLElement,
  rows: ArrayLike<HTMLElement>,
): RowAnchor | undefined => {
  if (rows.length === 0) {
    return undefined;
  }
  const scrollerTop = scroller.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = rows[middle];
    if (row !== undefined && row.getBoundingClientRect().bottom - scrollerTop > 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  const row = rows[low];
  const id = row?.dataset["messageId"];
  return row === undefined || id === undefined
    ? undefined
    : {
        id,
        top: anchorTargetOf(row).getBoundingClientRect().top - scrollerTop + scroller.scrollTop,
      };
};

/** Cached `[data-message-id]` nodes inside `content` so `onScroll` avoids full-DOM scans. */
interface CachedRows {
  readonly content: HTMLElement | null;
  readonly all: ReadonlyArray<HTMLElement>;
  readonly allowed: ReadonlyArray<HTMLElement> | null;
}

const emptyCachedRows: CachedRows = { content: null, all: [], allowed: null };

const liveRowsOf = (
  content: HTMLElement,
  cache: { current: CachedRows },
  allowedIds: ReadonlySet<string>,
): { readonly all: ReadonlyArray<HTMLElement>; readonly allowed: ReadonlyArray<HTMLElement> } => {
  const held = cache.current;
  const valid =
    held.content === content &&
    held.all.length > 0 &&
    held.all[0]?.isConnected === true &&
    held.all.at(-1)?.isConnected === true;
  if (valid) {
    return {
      all: held.all,
      allowed:
        held.allowed ?? held.all.filter((row) => allowedIds.has(row.dataset["messageId"] ?? "")),
    };
  }
  const all = [...content.querySelectorAll<HTMLElement>("[data-message-id]")];
  const allowed =
    allowedIds.size > 0 ? all.filter((row) => allowedIds.has(row.dataset["messageId"] ?? "")) : all;
  cache.current = { content, all, allowed };
  return { all, allowed };
};

const measure = (
  scroller: HTMLElement,
  content: HTMLElement | null,
  allowedIds: ReadonlySet<string>,
  rowCache?: { current: CachedRows },
): ScrollSnapshot => {
  const atBottom =
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= nearBottomPx;
  if (atBottom || content === null) {
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      atBottom,
      anchor: undefined,
    };
  }
  const rows =
    rowCache === undefined
      ? {
          all: [...content.querySelectorAll<HTMLElement>("[data-message-id]")],
          allowed: null as ReadonlyArray<HTMLElement> | null,
        }
      : liveRowsOf(content, rowCache, allowedIds);
  const anchor = firstVisibleAnchor(scroller, rows.all);
  const prependAnchor =
    anchor !== undefined && allowedIds.size > 0 && !allowedIds.has(anchor.id)
      ? firstVisibleAnchor(
          scroller,
          rows.allowed ?? rows.all.filter((row) => allowedIds.has(row.dataset["messageId"] ?? "")),
        )
      : undefined;
  return {
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    atBottom,
    anchor,
    prependAnchor,
  };
};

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

/**
 * Adjusts `scroller.scrollTop` so `anchor` stays at the same viewport offset
 * it held at `wasScrollTop`. Returns `false` when no live anchor with geometry
 * is available (so callers like `makeMove("keep-first")` can fall back).
 */
const keepAnchorInPlace = (
  scroller: HTMLElement,
  content: HTMLElement | null,
  wasScrollTop: number,
  anchor: RowAnchor | undefined,
): boolean => {
  if (anchor === undefined) {
    return false;
  }
  const anchorRow = rowOf(content, anchor.id);
  if (anchorRow === undefined) {
    return false;
  }
  const body = anchorRow.querySelector<HTMLElement>("[data-message-body]");
  const bodyRect = body?.getBoundingClientRect();
  const rect =
    bodyRect !== undefined && bodyRect.height > 0 ? bodyRect : anchorRow.getBoundingClientRect();
  if (rect.height <= 0) {
    return false;
  }
  const nowTop = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  // Ignore sub-half-pixel float noise so steady renders never cancel momentum scroll.
  if (Math.abs(nowTop - anchor.top) >= 0.5) {
    scroller.scrollTop = scrollAfterAnchorMove(wasScrollTop, anchor.top, nowTop);
  }
  return true;
};

/** Makes `move` on `scroller`; `was` is the snapshot from before the messages changed. */
const makeMove = (
  scroller: HTMLElement,
  content: HTMLElement | null,
  move: OwedMove,
  was: ScrollSnapshot,
) => {
  if (move === "bottom") {
    scrollToBottom(scroller);
  } else if (
    !keepAnchorInPlace(scroller, content, was.scrollTop, was.prependAnchor ?? was.anchor)
  ) {
    // Older messages were added above without live anchor geometry: fall back
    // to the total height delta.
    scroller.scrollTop = was.scrollTop + (scroller.scrollHeight - was.scrollHeight);
  }
};

const scrollToBottom = (scroller: HTMLElement) => {
  scroller.scrollTop = scroller.scrollHeight;
};

/**
 * Whether the list is still to follow the bottom, from where it stood
 * (`was`) and stands (`now`): at the bottom now, or at it before and not
 * scrolled up since. Only scrolling up leaves the bottom: content that
 * grew below (a late image, a link preview, or a thread's line appearing
 * under a message) moves the end down without the person doing anything,
 * and must not count as leaving it.
 */
const followsBottom = (was: ScrollSnapshot, now: ScrollSnapshot) =>
  now.atBottom || (was.atBottom && now.scrollTop >= was.scrollTop);

/**
 * Whether `after` is `before` with rows taken out and none added: every id
 * of `after` is in `before`, in the same order, and some are missing. A
 * message deleted (here or elsewhere) leaves the list this way; a reload,
 * an older page or a new message never does.
 */
export const isRemoval = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): boolean => {
  if (after.length >= before.length) {
    return false;
  }
  let index = 0;
  for (const id of after) {
    while (index < before.length && before[index] !== id) {
      index += 1;
    }
    if (index === before.length) {
      return false;
    }
    index += 1;
  }
  return true;
};

/**
 * Whether `after` is `before` with rows taken out, then maybe new rows
 * added at the end only (a message deleted while another arrived, in one
 * view): the rows of `after` that `before` holds come first, in
 * `before`'s order, as a removal ({@link isRemoval}), and every row after
 * them is new. `kept` is those rows, `appended` whether new rows follow.
 * `undefined` for anything else (a reload, an older page, a new message
 * alone, no change), and when no row stays: lists with nothing in common
 * are a reload (a fresh newest page that replaced the run).
 */
export const removalOf = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): { readonly kept: ReadonlyArray<string>; readonly appended: boolean } | undefined => {
  const held = new Set(before);
  const firstNew = after.findIndex((id) => !held.has(id));
  const kept = firstNew === -1 ? after : after.slice(0, firstNew);
  if (
    kept.length === 0 ||
    !after.slice(kept.length).every((id) => !held.has(id)) ||
    !isRemoval(before, kept)
  ) {
    return undefined;
  }
  return { kept, appended: kept.length < after.length };
};

/**
 * Whether older rows were added above: the first row of `after` that
 * `before` holds has new rows before it. Rows that left meanwhile (the
 * first one deleted in the same view) do not change it; a reload whose
 * first row was already held, or that holds nothing of `before`, is not.
 */
export const olderAddedAbove = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): boolean => {
  const held = new Set(before);
  return after.findIndex((id) => held.has(id)) > 0;
};

/**
 * In a removal ({@link isRemoval}), the id of the first row that stays
 * after the first row that left: that row now stands where the one that
 * left stood. `undefined` when the rows that left were the last.
 */
export const keptAfterRemoved = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): string | undefined => {
  const kept = new Set(after);
  const firstGone = before.findIndex((id) => !kept.has(id));
  if (firstGone === -1) {
    return undefined;
  }
  return before.slice(firstGone + 1).find((id) => kept.has(id));
};

/**
 * Where the list scrolls once rows left it (see {@link removalOf}), so
 * what the person is looking at stays where it is: to the bottom if they
 * were there (`wasAtBottom`); else up by the height that left above the
 * view, and not at all for rows that left within or below the view.
 * That height is how far the row at the view's top moved up
 * (`anchorMoved`, {@link RowAnchor}), when that row stays: rows that left
 * both above and below the view in one update then move the scroll by the
 * height above alone. When it left too (a row straddling the view's top),
 * it is read from where the rows that left started (`removedTop`, the row
 * now standing where the first that left stood) and the whole height that
 * left (`removedHeight`), at most up to where the view starts: exact for
 * rows that left together, and an estimate when others left further down
 * too, since where each stood is no longer known. Positions are pixels
 * from the top of the content; `removedTop` is `undefined` for rows that
 * left at the end.
 */
export const scrollAfterRemoval = (removal: {
  readonly wasScrollTop: number;
  readonly wasAtBottom: boolean;
  readonly anchorMoved?: number | undefined;
  readonly removedTop: number | undefined;
  readonly removedHeight: number;
}): number | "bottom" => {
  const { wasScrollTop, wasAtBottom, anchorMoved, removedTop, removedHeight } = removal;
  if (wasAtBottom) {
    return "bottom";
  }
  if (anchorMoved !== undefined) {
    return Math.max(0, wasScrollTop - Math.max(anchorMoved, 0));
  }
  if (removedTop === undefined || removedTop >= wasScrollTop) {
    return wasScrollTop;
  }
  return wasScrollTop - Math.min(Math.max(removedHeight, 0), wasScrollTop - removedTop);
};

/** How far below the top of `scroller`'s content `row` starts, in pixels. */
const topInContent = (scroller: HTMLElement, row: HTMLElement) =>
  row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;

/** Safe CSS attribute value characters (UUIDs and test IDs) for fast direct selector lookup. */
const safeAttrId = /^[A-Za-z0-9_:-]+$/;

/** The row of message `messageId` inside `content`, if it is drawn. */
const rowOf = (content: HTMLElement | null, messageId: string) => {
  if (content === null) {
    return undefined;
  }
  if (safeAttrId.test(messageId)) {
    return content.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`) ?? undefined;
  }
  for (const row of content.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (row.dataset["messageId"] === messageId) {
      return row;
    }
  }
  return undefined;
};

/** The height of the rows of `messageIds` drawn inside `content`, in pixels. */
const appendedHeightOf = (content: HTMLElement | null, messageIds: ReadonlyArray<string>) =>
  messageIds.reduce(
    (total, messageId) => total + (rowOf(content, messageId)?.getBoundingClientRect().height ?? 0),
    0,
  );

/** A message to bring into view, and whom to tell once it is. */
interface RevealTarget {
  readonly reveal: RevealMessageView | undefined;
  readonly onRevealed: ((id: number) => void) | undefined;
}

/**
 * Brings `target`'s message into view in `content`, after every other
 * move, so it wins over staying at the bottom; once per `reveal.id`
 * (`revealed` holds the last), once its row is drawn. Only call it while
 * the list is laid out: hidden, it cannot be scrolled to. Says whether
 * it brought one into view now.
 */
const revealIfDue = (
  content: HTMLElement | null,
  target: RevealTarget,
  revealed: { current: number | undefined },
): boolean => {
  const { reveal, onRevealed } = target;
  if (reveal === undefined || reveal.messageId === null || reveal.id === revealed.current) {
    return false;
  }
  const row = rowOf(content, reveal.messageId);
  if (row === undefined) {
    return false;
  }
  revealed.current = reveal.id;
  row.scrollIntoView({ block: "center" });
  onRevealed?.(reveal.id);
  return true;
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
 * - Late media, link previews, a code block, a font that loads late or a
 *   window resized all change heights without a new message: someone at
 *   the bottom stays there, and someone scrolled up stays anchored to the
 *   visible message body. Only a scroll upwards leaves the bottom
 *   (`followsBottom`): a render or a scroll event that comes with such a
 *   change does not.
 * - When rows leave (a message deleted, here or elsewhere: `removalOf`,
 *   new rows arriving at the end in the same view included), nothing the
 *   person is looking at moves: at the bottom it stays there; above, the
 *   scroll position moves up by the height that left above the view, and
 *   not at all for rows that left within or below it
 *   (`scrollAfterRemoval`), even when the first or last row is the one
 *   that left; the rows added at the end then count as any new message
 *   does. Lists with no row in common are a reload, not a removal, and
 *   older rows added above keep their rule when a row left in the same
 *   view (`olderAddedAbove`).
 * - A message to bring into view (`reveal`, a notification's click) is
 *   scrolled to the middle once its row is drawn, once per `reveal.id`,
 *   after everything above, so it wins over staying at the bottom; then
 *   `onRevealed` tells the main process, which drops it.
 *
 * Put `scroller` and `onScroll` on the scrolling element and `content` on
 * the element inside it that holds the rows; each message's row carries
 * its id in `data-message-id`.
 */
export function useListScroll({
  messages,
  lastId,
  lastIsOwn,
  older,
  reveal,
  onRevealed,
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
  /** A message to bring into view once, numbered by `id`. */
  reveal?: RevealMessageView | undefined;
  /** Called once the message of the target numbered `id` was brought into view. */
  onRevealed?: ((id: number) => void) | undefined;
}) {
  const scroller = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const rowCache = useRef<CachedRows>(emptyCachedRows);
  const snapshot = useRef<ScrollSnapshot>({ scrollTop: 0, scrollHeight: 0, atBottom: true });
  // The messages, and the first and last message ids, the scroll
  // position was last set for.
  const shown = useRef<{
    messages: ReadonlyArray<{ readonly id: string }>;
    ids: ReadonlySet<string>;
    firstId: string | undefined;
    lastId: string | undefined;
  }>({ messages: [], ids: new Set(), firstId: undefined, lastId: undefined });
  // A move the rules asked for while the list was hidden (see `isLaidOut`).
  const owed = useRef<OwedMove | undefined>(undefined);
  // The first message id when older messages were last asked for.
  const askedOlderBefore = useRef<string | undefined>(undefined);
  // The `reveal.id` last brought into view.
  const revealed = useRef<number | undefined>(undefined);
  // The latest `reveal` and `onRevealed`, for the list shown again.
  const toReveal = useRef<RevealTarget>({ reveal, onRevealed });
  const firstId = messages[0]?.id;

  // Invalidate cached DOM rows on every React commit (never during scroll) so
  // any row mount/unmount/replacement stays fresh without full-DOM scans per scroll frame.
  useLayoutEffect(() => {
    rowCache.current = emptyCachedRows;
  });

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) {
      return;
    }
    const before = shown.current;
    const was = snapshot.current;
    const beforeIds = before.messages.map((message) => message.id);
    const afterIds = messages.map((message) => message.id);
    const removal = before.firstId === undefined ? undefined : removalOf(beforeIds, afterIds);
    const removed = removal !== undefined;
    let move: OwedMove | undefined;
    if (before.firstId === undefined) {
      move = "bottom";
    } else if (removed) {
      // Rows left: handled below, once laid out, from where they stood.
    } else if (firstId !== before.firstId) {
      // Older messages added above keep the same message in view, also
      // when the first one left in the same view; a reload that replaced
      // the messages has nothing to keep in view.
      move = olderAddedAbove(beforeIds, afterIds) ? "keep-first" : "bottom";
    }
    // Rows that left with new ones added at the end: the new ones count
    // as any new message does.
    if ((!removed || removal.appended) && before.lastId !== undefined && lastId !== before.lastId) {
      // The person's own new message is shown even if they had scrolled up.
      if (was.atBottom || lastIsOwn) {
        move = "bottom";
      }
    }
    toReveal.current = { reveal, onRevealed };
    const afterIdSet = new Set(afterIds);
    shown.current = { messages, ids: afterIdSet, firstId, lastId };
    // Invalidate the cached `[data-message-id]` list whenever the rendered message set changes.
    rowCache.current = emptyCachedRows;
    // With a move still owed from while the list was hidden, both count
    // (the snapshot is still from before it was hidden).
    const due = owed.current === "bottom" || move === "bottom" ? "bottom" : (move ?? owed.current);
    if (!isLaidOut(element)) {
      // A message to reveal waits too: hidden, it cannot be scrolled to.
      // Rows that left meanwhile move nothing: the browser keeps the offset.
      owed.current = due;
      return;
    }
    owed.current = undefined;
    if (due !== undefined) {
      makeMove(element, content.current, due, was);
    } else if (removed) {
      // The row that now stands where the first one that left stood.
      const keptId = keptAfterRemoved(beforeIds, removal.kept);
      const keptRow = keptId === undefined ? undefined : rowOf(content.current, keptId);
      // The row that stood at the view's top, if it stays.
      const anchorRow =
        was.anchor === undefined ? undefined : rowOf(content.current, was.anchor.id);
      // Rows added at the end are below: they add nothing above the view.
      const appendedHeight = removal.appended
        ? appendedHeightOf(content.current, afterIds.slice(removal.kept.length))
        : 0;
      const target = scrollAfterRemoval({
        wasScrollTop: was.scrollTop,
        wasAtBottom: was.atBottom,
        anchorMoved:
          was.anchor === undefined || anchorRow === undefined
            ? undefined
            : was.anchor.top - topInContent(element, anchorTargetOf(anchorRow)),
        removedTop: keptRow === undefined ? undefined : topInContent(element, keptRow),
        removedHeight: was.scrollHeight - element.scrollHeight + appendedHeight,
      });
      if (target === "bottom") {
        scrollToBottom(element);
      } else {
        element.scrollTop = target;
      }
    }
    const revealedNow = revealIfDue(content.current, toReveal.current, revealed);
    if (!revealedNow && due === undefined && !removed && !was.atBottom) {
      keepAnchorInPlace(element, content.current, was.scrollTop, was.anchor);
    }
    // Rows that grew in this render (a thread's line appeared) moved the
    // end down: someone at the bottom stays there.
    const now = measure(element, content.current, afterIdSet, rowCache);
    if (!revealedNow && !now.atBottom && followsBottom(was, now)) {
      scrollToBottom(element);
      snapshot.current = measure(element, content.current, afterIdSet, rowCache);
    } else {
      snapshot.current = now;
    }
  }, [messages, firstId, lastId, lastIsOwn, reveal, onRevealed]);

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
        makeMove(element, content.current, owed.current, snapshot.current);
        owed.current = undefined;
      } else if (snapshot.current.atBottom) {
        scrollToBottom(element);
      } else {
        keepAnchorInPlace(
          element,
          content.current,
          snapshot.current.scrollTop,
          snapshot.current.anchor,
        );
      }
      revealIfDue(content.current, toReveal.current, revealed);
      rowCache.current = emptyCachedRows;
      snapshot.current = measure(element, content.current, shown.current.ids, rowCache);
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
    const now = measure(element, content.current, shown.current.ids, rowCache);
    // A scroll event can come after the content grew below (late image,
    // link preview, or thread line). Read as "not at the bottom", the resize
    // that follows would leave the newest row clipped (`followsBottom`).
    snapshot.current = { ...now, atBottom: followsBottom(snapshot.current, now) };
    if (
      !snapshot.current.atBottom &&
      element.scrollTop <= loadOlderWithinPx(element.clientHeight) &&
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
