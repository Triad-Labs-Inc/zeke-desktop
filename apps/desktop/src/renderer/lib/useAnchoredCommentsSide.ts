import { useCallback, useEffect, useState } from "react";
import type { AnchoredCommentsMode } from "./anchoredComments.ts";
import type { DocSessionState } from "../../docsIpc.ts";
import type { CommentFocus } from "./useDocs.ts";

/**
 * The comments beside a document whose comments stand on its parts (a
 * deck's slides, a workbook's sheets), kind-neutral: whether they show,
 * the selected thread, this part's threads or the whole document's, and
 * a request for the selected card to take the focus.
 *
 * Until the person opens or closes them, they show when `opensAtFirst`
 * (a commenter's, whose whole right panel they are). All of it is
 * dropped, in the same render, once the person may no longer comment.
 *
 * An Inbox comment (`focus`) opens them at its thread once the comments
 * (and the places they stand) have loaded, listed in the mode `modeOf`
 * gives (the whole document's for one that no longer stands anywhere),
 * and asks the page to bring its place into view (`reveal`). Where it may
 * not show (`refusesFocus`: a viewer, a private document), the request is
 * only dropped, as it is once the person picks a thread, closes the
 * comments or moves on (`dropFocus`) while it waits: it never pulls them
 * back later.
 */

/**
 * Whether a comment the window's copy does not place stands nowhere: the
 * room's copy has arrived, or none will for now (offline, ended), so an
 * offline document never leaves an Inbox comment waiting.
 */
export const commentPlacesSettledOf = (state: DocSessionState | null): boolean =>
  state !== null && (state.synced || (state.status !== "connecting" && state.status !== "live"));

/** A thread whose place the page brings into view, once per Inbox request. */
export interface AnchoredCommentsReveal {
  readonly commentId: string;
  readonly request: number;
}

export interface AnchoredCommentsSide {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly toggle: () => void;
  readonly close: () => void;
  /** This part's threads, or the whole document's. */
  readonly mode: AnchoredCommentsMode;
  readonly setMode: (mode: AnchoredCommentsMode) => void;
  /** The selected thread, while the comments show. */
  readonly activeCommentId: string | null;
  /** Selects a thread picked in the list. */
  readonly select: (commentId: string) => void;
  /** Opens the comments at a thread picked elsewhere (a pin, a comment just made) and focuses its card. */
  readonly focusThread: (commentId: string, mode?: AnchoredCommentsMode) => void;
  /** Drops an Inbox comment still waiting to show: the person moved on before it could. */
  readonly dropFocus: () => void;
  /** New each time the selected card should take the focus. */
  readonly focusRequest: number;
  /** An Inbox comment whose place to bring into view, until `revealed` says it was. */
  readonly reveal: AnchoredCommentsReveal | null;
  readonly revealed: (request: number) => void;
}

export function useAnchoredCommentsSide({
  canComment,
  opensAtFirst,
  focus,
  refusesFocus,
  loading,
  modeOf,
  clearFocus,
}: {
  /** Whether the person may comment on this document now. */
  canComment: boolean;
  /** Whether the comments show before the person opens or closes them. */
  opensAtFirst: boolean;
  /** The Inbox's request to show a comment of this document, if any. */
  focus: CommentFocus | null;
  /** Whether an Inbox comment may never show here; its request is dropped. */
  refusesFocus: boolean;
  /** Whether the comments, or where they stand, are still loading: an Inbox comment waits for them. */
  loading: boolean;
  /** The mode an Inbox comment is listed in. */
  modeOf: (commentId: string) => AnchoredCommentsMode;
  /** Drops the Inbox's request once it was shown or refused. */
  clearFocus: (request: number) => void;
}): AnchoredCommentsSide {
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [mode, setMode] = useState<AnchoredCommentsMode>("scope");
  const [focusRequest, setFocusRequest] = useState(0);
  const [reveal, setReveal] = useState<AnchoredCommentsReveal | null>(null);
  const [handled, setHandled] = useState<number | null>(null);
  if (!canComment && (wanted !== null || activeCommentId !== null || reveal !== null)) {
    setWanted(null);
    setActiveCommentId(null);
    setReveal(null);
  }
  const open = canComment && (wanted ?? opensAtFirst);
  const waiting = focus !== null && focus.request !== handled ? focus.request : null;
  const dropFocus = useCallback(() => {
    if (waiting !== null) setHandled(waiting);
  }, [waiting]);
  const setOpen = useCallback(
    (next: boolean) => {
      setWanted(next);
      if (!next) {
        setActiveCommentId(null);
        dropFocus();
      }
    },
    [dropFocus],
  );
  const close = useCallback(() => setOpen(false), [setOpen]);
  const toggle = useCallback(() => setOpen(!open), [setOpen, open]);
  const showThread = useCallback((commentId: string, nextMode?: AnchoredCommentsMode) => {
    setWanted(true);
    setActiveCommentId(commentId);
    if (nextMode !== undefined) setMode(nextMode);
    setFocusRequest((current) => current + 1);
  }, []);
  const focusThread = useCallback(
    (commentId: string, nextMode?: AnchoredCommentsMode) => {
      dropFocus();
      showThread(commentId, nextMode);
    },
    [dropFocus, showThread],
  );
  const select = useCallback(
    (commentId: string) => {
      dropFocus();
      setActiveCommentId(commentId);
    },
    [dropFocus],
  );
  const revealed = useCallback(
    (request: number) => setReveal((current) => (current?.request === request ? null : current)),
    [],
  );

  // An Inbox comment, shown in this render once the comments have loaded.
  if (focus !== null && focus.request !== handled && canComment && !refusesFocus && !loading) {
    setHandled(focus.request);
    showThread(focus.commentId, modeOf(focus.commentId));
    setReveal({ commentId: focus.commentId, request: focus.request });
  }
  const request = focus?.request ?? null;
  const done = request !== null && (request === handled || refusesFocus);
  // The request lives in `useDocs`' state, a parent's: dropped after render.
  useEffect(() => {
    if (done && request !== null) clearFocus(request);
  }, [done, request, clearFocus]);

  return {
    open,
    setOpen,
    toggle,
    close,
    mode,
    setMode,
    activeCommentId: open ? activeCommentId : null,
    select,
    focusThread,
    dropFocus,
    focusRequest,
    reveal,
    revealed,
  };
}
