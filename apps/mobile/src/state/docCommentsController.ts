import {
  type CommentFilter,
  type CommentText,
  commentCounts,
  emptyCommentText,
  isOpenComment,
  openBlockCommentsOf,
  openCommentIdsOf,
} from "../lib/docCommentsModel.ts";
import type { DocComment, DocCommentReply } from "../lib/wire.ts";
import type {
  DocCommentResult,
  DocServices,
  NewDocComment,
  NewDocCommentReply,
} from "./docServices.ts";

/**
 * One open doc's comments on the phone, as the desktop's
 * `useDocComments.ts` and the comments beside its doc keep them, in plain
 * TypeScript so Vitest checks it without React Native. Comments are kept
 * in memory only, never in the cache.
 *
 * - A viewer sees none (Paper M10): nothing is asked of the server,
 *   `DocCommentsChanged` is not heard, and comments read before (a role
 *   that dropped to view while the doc was open) are dropped at once,
 *   with the sheet and the selected comment, never to come back.
 * - Otherwise the comments load when the doc opens, again when the room
 *   says that doc's comments changed, and when the doc comes back online.
 *   Loads never overlap: a notice while one is out asks for one more after
 *   it, and an answer older than the latest change made here is not shown.
 * - Commenting, replying and resolving show their answer at once; the
 *   notice that follows reads the list again. Offline, none of them is
 *   sent (Paper M20): the sheet says why.
 *
 * Each action answers `null`, or one calm sentence when it failed.
 */

/** What the controller uses of the session's doc services. */
export type DocCommentServices = Pick<
  DocServices,
  | "listDocComments"
  | "createDocComment"
  | "replyToDocComment"
  | "setDocCommentResolved"
  | "onDocCommentsChanged"
>;

/** What the doc's screen says of the person and the doc now. */
export interface DocCommentAccess {
  /** `edit` or `comment` on the doc now; never for a viewer. */
  readonly canComment: boolean;
  /**
   * The doc's session says the person only views. The docs list's role
   * alone may be stale, so it never drops a comment asked for from outside.
   */
  readonly viewsOnly: boolean;
  /** The doc's connection is offline: comments cannot be sent. */
  readonly offline: boolean;
}

export interface DocCommentsView {
  /** Whether comments show at all: never for a viewer. */
  readonly enabled: boolean;
  readonly comments: ReadonlyArray<DocComment>;
  /** Only before the first answer: a reload keeps showing what is there. */
  readonly loading: boolean;
  readonly error: string | null;
  readonly openCount: number;
  readonly resolvedCount: number;
  /** Whether the Comments sheet is up (Paper M6). */
  readonly sheetOpen: boolean;
  /** The list the sheet shows: Open again once nothing is resolved. */
  readonly filter: CommentFilter;
  /** The selected comment: opened in the sheet, highlighted in the doc. */
  readonly activeCommentId: string | null;
  /** New each time the sheet should bring the selected comment into view. */
  readonly focusRequest: number;
  /** Offline: nothing can be sent. */
  readonly offline: boolean;
}

interface DocCommentsOptions {
  readonly docId: string;
  readonly services: DocCommentServices;
  /**
   * The comments the page draws changed: the open ones' ids, the selected
   * one, and the open ones on whole blocks (images), by block.
   */
  readonly onHighlights: (
    openIds: ReadonlySet<string>,
    activeId: string | null,
    blocks: ReadonlyMap<string, ReadonlyArray<string>>,
  ) => void;
  /** The page should bring this open comment's text, or the image it stands on, into view. */
  readonly onScrollTo: (commentId: string) => void;
}

export const commentsOfflineCopy = "You're offline. Comments can be sent once you're back online.";
const notAllowedCopy = "You can't comment on this doc any more.";
const notDoneCopy = "That didn't work. Try again in a moment.";

const nothing = () => undefined;
const noComments: ReadonlyArray<DocComment> = [];
const noIds: ReadonlySet<string> = new Set();
const noBlocks: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

const byCreatedAt = (a: DocCommentReply, b: DocCommentReply) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;

/**
 * A resolve answer's replies can be older than a list read while it was
 * out (someone replied meanwhile), so only its resolve state is taken, and
 * replies from both are kept.
 */
const withResolveOf = (comment: DocComment, answer: DocComment): DocComment => {
  const known = new Set(comment.replies.map((each) => each.id));
  const missing = answer.replies.filter((each) => !known.has(each.id));
  return {
    ...comment,
    resolvedAt: answer.resolvedAt,
    resolvedByUserId: answer.resolvedByUserId,
    resolvedByName: answer.resolvedByName,
    replies:
      missing.length === 0 ? comment.replies : [...comment.replies, ...missing].sort(byCreatedAt),
  };
};

export const createDocCommentsController = (options: DocCommentsOptions) => {
  const { docId, services } = options;

  let access: DocCommentAccess = { canComment: false, viewsOnly: false, offline: false };
  let comments: ReadonlyArray<DocComment> = noComments;
  let openIds: ReadonlySet<string> = noIds;
  let openBlocks: ReadonlyMap<string, ReadonlyArray<string>> = noBlocks;
  let loaded = false;
  let error: string | null = null;
  let sheetOpen = false;
  let filter: CommentFilter = "open";
  let activeCommentId: string | null = null;
  let focusRequest = 0;
  /** A comment to show once the comments load: an Inbox item's or a notification's `commentId`. */
  let pendingFocus: string | null = null;
  let started = false;
  let stopped = false;
  let stopListening: () => void = nothing;

  /** Replies written and not sent, by comment: they outlive the sheet, which unmounts as it closes. */
  const unsentReplies = new Map<string, CommentText>();

  /** Bumped whenever what was asked no longer counts: access ended, or the screen left. */
  let generation = 0;
  /** Bumped by each change made here, so a load that started before it is not shown. */
  let version = 0;
  let inFlight = false;
  let again = false;

  /** What the page was last told to draw. */
  let drawnIds: ReadonlySet<string> = noIds;
  let drawnActive: string | null = null;
  let drawnBlocks: ReadonlyMap<string, ReadonlyArray<string>> = noBlocks;

  const enabled = () => access.canComment && !stopped;

  const viewNow = (): DocCommentsView => {
    const counts = commentCounts(comments);
    return {
      enabled: enabled(),
      comments,
      loading: enabled() && !loaded,
      error,
      openCount: counts.open,
      resolvedCount: counts.resolved,
      sheetOpen,
      filter: counts.resolved === 0 ? "open" : filter,
      activeCommentId,
      focusRequest,
      offline: access.offline,
    };
  };

  let view = viewNow();
  const listeners = new Set<() => void>();

  /** The page draws the open comments, and the selected one while it is open. */
  const drawHighlights = () => {
    const nextIds = enabled() ? openIds : noIds;
    const nextBlocks = enabled() ? openBlocks : noBlocks;
    const nextActive =
      enabled() && activeCommentId !== null && nextIds.has(activeCommentId)
        ? activeCommentId
        : null;
    if (nextIds === drawnIds && nextActive === drawnActive && nextBlocks === drawnBlocks) return;
    drawnIds = nextIds;
    drawnActive = nextActive;
    drawnBlocks = nextBlocks;
    options.onHighlights(nextIds, nextActive, nextBlocks);
  };

  const changed = () => {
    view = viewNow();
    drawHighlights();
    for (const listener of listeners) {
      listener();
    }
  };

  const setComments = (next: ReadonlyArray<DocComment>) => {
    comments = next;
    openIds = openCommentIdsOf(next);
    openBlocks = openBlockCommentsOf(next);
  };

  /** Shows the comment asked for from outside the doc, once the comments are here. */
  const showPendingFocus = () => {
    if (pendingFocus === null || !enabled() || !loaded) return;
    const commentId = pendingFocus;
    pendingFocus = null;
    const comment = comments.find((each) => each.id === commentId);
    const resolved = comment !== undefined && !isOpenComment(comment);
    sheetOpen = true;
    filter = resolved ? "resolved" : "open";
    activeCommentId = commentId;
    focusRequest += 1;
    // A resolved comment has no mark in the text to bring into view.
    if (comment !== undefined && !resolved) options.onScrollTo(commentId);
  };

  /** Drops everything a viewer may not see, and every answer still out. */
  const forget = () => {
    generation += 1;
    inFlight = false;
    again = false;
    setComments(noComments);
    loaded = false;
    error = null;
    sheetOpen = false;
    activeCommentId = null;
    filter = "open";
  };

  const load = () => {
    if (!enabled() || !started) return;
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    again = false;
    const asked = generation;
    const startedAt = version;
    void services.listDocComments(docId).then((result) => {
      if (asked !== generation) return;
      inFlight = false;
      if (!result.ok && result.moved === true) return;
      if (startedAt !== version) {
        again = true;
      } else if (result.ok) {
        setComments(result.value.comments);
        loaded = true;
        error = null;
        showPendingFocus();
      } else {
        loaded = true;
        error = result.problem;
        // The server says this person may not comment (the phone's role was stale):
        // the comment asked for is dropped quietly, never shown in an open sheet.
        if (result.notAllowed === true) pendingFocus = null;
        showPendingFocus();
      }
      changed();
      if (again) load();
    });
  };

  /** Shows a change made here at once, if it is still for this screen and person. */
  const run = async <A>(
    call: () => Promise<DocCommentResult<A>>,
    apply: (value: A) => (current: ReadonlyArray<DocComment>) => ReadonlyArray<DocComment>,
  ): Promise<string | null> => {
    if (!enabled()) return notAllowedCopy;
    if (access.offline) return commentsOfflineCopy;
    const asked = generation;
    const result = await call().catch((): DocCommentResult<A> => ({
      ok: false,
      problem: notDoneCopy,
    }));
    if (asked !== generation || !enabled()) return notAllowedCopy;
    if (!result.ok) return result.problem;
    version += 1;
    setComments(apply(result.value)(comments));
    changed();
    return null;
  };

  return {
    view: (): DocCommentsView => view,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    unsentReply: (commentId: string): CommentText =>
      unsentReplies.get(commentId) ?? emptyCommentText,

    keepReply: (commentId: string, reply: CommentText) => {
      if (reply.text === "") unsentReplies.delete(commentId);
      else unsentReplies.set(commentId, reply);
    },

    /** Hears the room's word that this doc's comments changed; the answer stops it all. */
    start: () => {
      started = true;
      stopped = false;
      stopListening = services.onDocCommentsChanged((changedDocId) => {
        if (changedDocId === docId) load();
      });
      load();
      return () => {
        stopped = true;
        started = false;
        stopListening();
        pendingFocus = null;
        forget();
        changed();
      };
    },

    /** What the person may do and whether the doc is online, after any change of either. */
    setAccess: (next: DocCommentAccess) => {
      const before = access;
      if (
        before.canComment === next.canComment &&
        before.viewsOnly === next.viewsOnly &&
        before.offline === next.offline
      ) {
        return;
      }
      access = next;
      if (!next.canComment) {
        // A viewer: nothing stays behind, nothing still out is shown.
        if (next.viewsOnly) pendingFocus = null;
        if (before.canComment || comments.length > 0 || sheetOpen || loaded) forget();
        changed();
        return;
      }
      if (!before.canComment || (before.offline && !next.offline)) {
        // May comment again, or back online: what changed meanwhile went unheard.
        load();
      }
      changed();
    },

    /** The header's comments button (Paper M2, M11). */
    openSheet: () => {
      if (!enabled() || sheetOpen) return;
      sheetOpen = true;
      changed();
    },

    /** Done, or the sheet swiped away: the selected comment goes with it. */
    closeSheet: () => {
      if (!sheetOpen && activeCommentId === null) return;
      sheetOpen = false;
      activeCommentId = null;
      changed();
    },

    setFilter: (next: CommentFilter) => {
      if (filter === next) return;
      filter = next;
      changed();
    },

    /** The text of an open comment was tapped in the doc: its thread opens (Paper M6). */
    selectFromDoc: (commentId: string) => {
      if (!enabled() || !openIds.has(commentId)) return;
      sheetOpen = true;
      filter = "open";
      activeCommentId = commentId;
      focusRequest += 1;
      changed();
    },

    /** A comment in the sheet was picked: it opens there, with its reply box. */
    selectFromList: (commentId: string) => {
      if (!enabled() || activeCommentId === commentId) return;
      activeCommentId = commentId;
      changed();
    },

    /**
     * Shows a comment's text in the doc, or the image it stands on: the
     * sheet closes and the text or image scrolls into view. The comment stays selected and highlighted, and
     * the sheet opens on it again, until the sheet is closed (`closeSheet`).
     */
    showInDoc: (commentId: string) => {
      if (!enabled() || !openIds.has(commentId)) return;
      sheetOpen = false;
      activeCommentId = commentId;
      changed();
      options.onScrollTo(commentId);
    },

    /**
     * Shows `commentId` once the comments have loaded, for someone who may
     * comment: from an Inbox item or a notification. Never for a viewer.
     */
    focusComment: (commentId: string) => {
      if (access.viewsOnly && !access.canComment) return;
      pendingFocus = commentId;
      showPendingFocus();
      changed();
    },

    /** A new comment on the text it quotes (Paper M5), or on a whole image. */
    createComment: (comment: NewDocComment) =>
      run(
        () => services.createDocComment(docId, comment),
        (created: DocComment) => (current) => [
          ...current.filter((each) => each.id !== created.id),
          created,
        ],
      ),

    replyToComment: (commentId: string, reply: NewDocCommentReply) =>
      run(
        () => services.replyToDocComment(docId, commentId, reply),
        (added: DocCommentReply) => (current) =>
          current.map((comment) =>
            comment.id === commentId && !comment.replies.some((each) => each.id === added.id)
              ? { ...comment, replies: [...comment.replies, added] }
              : comment,
          ),
      ),

    /** Resolves the comment, or reopens it (`false`). */
    setResolved: (commentId: string, resolved: boolean) =>
      run(
        () => services.setDocCommentResolved(docId, commentId, resolved),
        (changedComment: DocComment) => (current) =>
          current.some((comment) => comment.id === changedComment.id)
            ? current.map((comment) =>
                comment.id === changedComment.id ? withResolveOf(comment, changedComment) : comment,
              )
            : [...current, changedComment],
      ),
  };
};

export type DocCommentsController = ReturnType<typeof createDocCommentsController>;
