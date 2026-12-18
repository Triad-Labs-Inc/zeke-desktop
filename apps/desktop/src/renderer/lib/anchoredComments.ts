import type { DocCommentEncoded } from "../../docsIpc.ts";
import { isOpenComment } from "./docComments.ts";

/**
 * The comments of a document whose comments stand on places in parts of
 * it (a deck's slides, a workbook's sheets), as their panel and canvas
 * list them. Kind-neutral: a kind gives where each comment stands now
 * (its anchors, by comment id), which part (scope) an anchor is in, the
 * parts' order, and the reading order of anchors in one part.
 *
 * - An open comment with a pin is numbered `1, 2, …` within its part, in
 *   reading order; a resolved one, or one on a part as a whole, has none.
 * - A comment whose anchor no longer stands (its slide, object or text
 *   was deleted) is never dropped: it is counted, and listed after every
 *   part in the whole document's lists, with no number.
 */

/** Which threads a panel lists: the part on screen, or the whole document's. */
export type AnchoredCommentsMode = "scope" | "all";

/** How a kind of document places its anchors. */
export interface AnchoredCommentRules<TAnchor> {
  /** The part an anchor is in: a slide's or a sheet's id. */
  readonly scopeOf: (anchor: TAnchor) => string;
  /** The parts in the document's order; a part not listed comes after those that are. */
  readonly scopeOrder: ReadonlyArray<string>;
  /** Reading order of two anchors in one part; ties keep the comments' own order. */
  readonly compareAnchors: (a: TAnchor, b: TAnchor) => number;
  /** Whether an anchor has a pin, and so a number; every anchor when left out. */
  readonly isNumbered?: (anchor: TAnchor) => boolean;
}

/** One comment with where it stands now. */
export interface AnchoredThread<TAnchor> {
  readonly comment: DocCommentEncoded;
  /** `null` once what it stood on is gone. */
  readonly anchor: TAnchor | null;
  /** The part it is in, or `null` without an anchor. */
  readonly scopeId: string | null;
  /** Its pin's number within its part: open, pinned comments only. */
  readonly pinNumber: number | null;
}

/** The threads of one part, or (`scopeId` `null`) those that no longer stand anywhere. */
export interface AnchoredThreadGroup<TAnchor> {
  readonly scopeId: string | null;
  readonly threads: ReadonlyArray<AnchoredThread<TAnchor>>;
}

export interface AnchoredCommentsView<TAnchor> {
  /** The current part's open threads, in reading order. */
  readonly currentOpen: ReadonlyArray<AnchoredThread<TAnchor>>;
  /** The current part's resolved threads, in reading order. */
  readonly currentResolved: ReadonlyArray<AnchoredThread<TAnchor>>;
  /** Every open thread by part, in the document's order; those without an anchor last. */
  readonly allOpen: ReadonlyArray<AnchoredThreadGroup<TAnchor>>;
  /** Every resolved thread by part, as {@link allOpen}. */
  readonly allResolved: ReadonlyArray<AnchoredThreadGroup<TAnchor>>;
  readonly counts: {
    /** Open in the whole document, those without an anchor included. */
    readonly open: number;
    readonly openInScope: number;
    readonly resolved: number;
    readonly resolvedInScope: number;
  };
}

/** Threads in the document's order: by part, then reading order; those without an anchor last. */
const sortThreads = <TAnchor>(
  threads: ReadonlyArray<AnchoredThread<TAnchor>>,
  rules: AnchoredCommentRules<TAnchor>,
  scopeIndex: ReadonlyMap<string, number>,
): ReadonlyArray<AnchoredThread<TAnchor>> => {
  const indexOf = (scopeId: string) => scopeIndex.get(scopeId) ?? rules.scopeOrder.length;
  // `toSorted` is stable: equal threads keep the comments' own order (oldest first).
  return threads.toSorted((a, b) => {
    if (a.scopeId === null || b.scopeId === null) {
      // Those without an anchor come after every part, in the comments' own order.
      return (a.scopeId === null ? 1 : 0) - (b.scopeId === null ? 1 : 0);
    }
    const byScope = indexOf(a.scopeId) - indexOf(b.scopeId);
    if (byScope !== 0) return byScope;
    // Two parts the document does not list: by id, so they never interleave.
    if (a.scopeId !== b.scopeId) return a.scopeId.localeCompare(b.scopeId);
    if (a.anchor === null || b.anchor === null) return 0;
    return rules.compareAnchors(a.anchor, b.anchor);
  });
};

/** Sorted threads cut into runs of one part each. */
const groupsOf = <TAnchor>(
  sorted: ReadonlyArray<AnchoredThread<TAnchor>>,
): ReadonlyArray<AnchoredThreadGroup<TAnchor>> => {
  const groups: Array<{ scopeId: string | null; threads: Array<AnchoredThread<TAnchor>> }> = [];
  for (const thread of sorted) {
    const last = groups.at(-1);
    if (last !== undefined && last.scopeId === thread.scopeId) {
      last.threads.push(thread);
    } else {
      groups.push({ scopeId: thread.scopeId, threads: [thread] });
    }
  }
  return groups;
};

/**
 * `comments` placed by `anchors` (where each stands now, by comment id),
 * seen from the part `currentScopeId` (`null` when none is shown).
 */
export function anchoredCommentsView<TAnchor>(
  comments: ReadonlyArray<DocCommentEncoded>,
  anchors: ReadonlyMap<string, TAnchor>,
  rules: AnchoredCommentRules<TAnchor>,
  currentScopeId: string | null,
): AnchoredCommentsView<TAnchor> {
  const scopeIndex = new Map(rules.scopeOrder.map((id, index) => [id, index]));
  const isNumbered = rules.isNumbered ?? (() => true);
  const placed = comments.map((comment): AnchoredThread<TAnchor> => {
    const anchor = anchors.get(comment.id) ?? null;
    return {
      comment,
      anchor,
      scopeId: anchor === null ? null : rules.scopeOf(anchor),
      pinNumber: null,
    };
  });

  const open = sortThreads(
    placed.filter((thread) => isOpenComment(thread.comment)),
    rules,
    scopeIndex,
  );
  const resolved = sortThreads(
    placed.filter((thread) => !isOpenComment(thread.comment)),
    rules,
    scopeIndex,
  );

  const nextNumber = new Map<string, number>();
  const numbered = open.map((thread) => {
    if (thread.scopeId === null || thread.anchor === null || !isNumbered(thread.anchor)) {
      return thread;
    }
    const pinNumber = (nextNumber.get(thread.scopeId) ?? 0) + 1;
    nextNumber.set(thread.scopeId, pinNumber);
    return { ...thread, pinNumber };
  });

  const inScope = (thread: AnchoredThread<TAnchor>) =>
    currentScopeId !== null && thread.scopeId === currentScopeId;
  const currentOpen = numbered.filter(inScope);
  const currentResolved = resolved.filter(inScope);
  return {
    currentOpen,
    currentResolved,
    allOpen: groupsOf(numbered),
    allResolved: groupsOf(resolved),
    counts: {
      open: numbered.length,
      openInScope: currentOpen.length,
      resolved: resolved.length,
      resolvedInScope: currentResolved.length,
    },
  };
}
