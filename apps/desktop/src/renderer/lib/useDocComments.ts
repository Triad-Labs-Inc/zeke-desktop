import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DocCommentEncoded,
  DocCommentReplyEncoded,
  NewDocCommentInput,
  NewDocCommentReplyInput,
} from "../../docsIpc.ts";
import { commentDraftsOf, type DocumentCommentDrafts } from "./commentDrafts.ts";

/**
 * One open doc's comments, for someone who may comment. Comments are kept
 * in memory only, never in the cache.
 *
 * - A viewer (`canComment` false) sees none: nothing is asked of main,
 *   `DocCommentsChanged` is not heard, and comments read before (a role
 *   that dropped to view while the doc was open) are dropped at once.
 * - Otherwise the comments load when the doc opens, and again when main
 *   says that doc's comments changed. Loads never overlap: a notice while
 *   one is out asks for one more after it, and an answer older than the
 *   latest change made here is not shown.
 * - Commenting, replying and resolving show their answer at once; the
 *   notice that follows reads the list again.
 *
 * Each action answers `null`, or one calm sentence when it failed.
 */

export interface DocCommentsController {
  readonly comments: ReadonlyArray<DocCommentEncoded>;
  /** Only before the first answer: a reload keeps showing what is there. */
  readonly loading: boolean;
  readonly error: string | null;
  /** `onCreated` hears the comment made once it shows, while the doc is still on screen, such as to select it. */
  readonly createComment: (
    input: NewDocCommentInput,
    onCreated?: (comment: DocCommentEncoded) => void,
  ) => Promise<string | null>;
  readonly replyToComment: (
    commentId: string,
    input: NewDocCommentReplyInput,
  ) => Promise<string | null>;
  readonly setResolved: (commentId: string, resolved: boolean) => Promise<string | null>;
  /** What the person wrote on this doc and did not send, which outlives the doc on the screen. */
  readonly drafts: DocumentCommentDrafts;
}

interface Loaded {
  readonly key: string;
  readonly comments: ReadonlyArray<DocCommentEncoded>;
  readonly loaded: boolean;
  readonly error: string | null;
}

const noComments: ReadonlyArray<DocCommentEncoded> = [];

const emptyFor = (key: string): Loaded => ({
  key,
  comments: noComments,
  loaded: false,
  error: null,
});

const failed = "Zeke could not load the comments.";
const notDone = "That didn't work. Try again in a moment.";

export function useDocComments({
  accountId,
  workspaceId,
  docId,
  canComment,
}: {
  accountId: string;
  workspaceId: string;
  docId: string;
  /** `edit` or `comment` on the doc now; never for a viewer. */
  canComment: boolean;
}): DocCommentsController {
  const key = `${accountId} ${workspaceId} ${docId}`;
  const [state, setState] = useState<Loaded>(() => emptyFor(key));
  // Drops what a viewer may not see as soon as the role drops, in this render.
  if ((!canComment || state.key !== key) && (state.comments.length > 0 || state.loaded)) {
    setState(emptyFor(key));
  }
  // Bumped by each change made here, so a load that started before it is not shown.
  const version = useRef(0);

  useEffect(() => {
    if (!canComment) {
      return undefined;
    }
    let stopped = false;
    let inFlight = false;
    let again = false;
    const load = () => {
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      again = false;
      const startedAt = version.current;
      const settle = (next: (current: Loaded) => Loaded) => {
        inFlight = false;
        if (stopped) return;
        if (startedAt === version.current) {
          setState((current) => next(current.key === key ? current : emptyFor(key)));
        } else {
          again = true;
        }
        if (again) load();
      };
      window.zeke.listDocComments(accountId, workspaceId, docId).then(
        (answer) =>
          settle((current) =>
            answer.status === "done"
              ? { key, comments: answer.value.comments, loaded: true, error: null }
              : { ...current, loaded: true, error: answer.message },
          ),
        () => settle((current) => ({ ...current, loaded: true, error: failed })),
      );
    };
    load();
    const stop = window.zeke.onDocCommentsChanged((event) => {
      if (
        event.accountId === accountId &&
        event.workspaceId === workspaceId &&
        (event.docId === null || event.docId === docId)
      ) {
        load();
      }
    });
    return () => {
      stopped = true;
      stop();
    };
  }, [accountId, workspaceId, docId, canComment, key]);

  // The doc this hook shows now, or `null` once it is gone: an answer for an
  // earlier doc changes nothing here.
  const shownKey = useRef<string | null>(key);
  useEffect(() => {
    shownKey.current = key;
    return () => {
      shownKey.current = null;
    };
  }, [key]);

  /** Shows a change made here at once, if the doc is still the one on screen. */
  const applyHere = useCallback(
    (change: (comments: ReadonlyArray<DocCommentEncoded>) => ReadonlyArray<DocCommentEncoded>) => {
      version.current += 1;
      setState((current) =>
        current.key === key ? { ...current, comments: change(current.comments) } : current,
      );
    },
    [key],
  );

  const run = useCallback(
    async <A>(
      call: () => Promise<
        | { readonly status: "done"; readonly value: A }
        | { readonly status: "error"; readonly message: string }
      >,
      apply: (
        value: A,
      ) => (comments: ReadonlyArray<DocCommentEncoded>) => ReadonlyArray<DocCommentEncoded>,
      shown?: (value: A) => void,
    ): Promise<string | null> => {
      if (!canComment) return notDone;
      try {
        const answer = await call();
        if (answer.status === "error") return answer.message;
        applyHere(apply(answer.value));
        if (shownKey.current === key) shown?.(answer.value);
        return null;
      } catch {
        return notDone;
      }
    },
    [applyHere, canComment, key],
  );

  const createComment = useCallback(
    (input: NewDocCommentInput, onCreated?: (comment: DocCommentEncoded) => void) =>
      run(
        () => window.zeke.createDocComment(accountId, workspaceId, docId, input),
        (comment: DocCommentEncoded) => (comments) => [
          ...comments.filter((each) => each.id !== comment.id),
          comment,
        ],
        onCreated,
      ),
    [run, accountId, workspaceId, docId],
  );

  const replyToComment = useCallback(
    (commentId: string, input: NewDocCommentReplyInput) =>
      run(
        () => window.zeke.replyToDocComment(accountId, workspaceId, docId, commentId, input),
        (reply: DocCommentReplyEncoded) => (comments) =>
          comments.map((comment) =>
            comment.id === commentId && !comment.replies.some((each) => each.id === reply.id)
              ? { ...comment, replies: [...comment.replies, reply] }
              : comment,
          ),
      ),
    [run, accountId, workspaceId, docId],
  );

  const setResolved = useCallback(
    (commentId: string, resolved: boolean) =>
      run(
        () => window.zeke.setDocCommentResolved(accountId, workspaceId, docId, commentId, resolved),
        (changed: DocCommentEncoded) => (comments) =>
          comments.map((comment) => (comment.id === changed.id ? changed : comment)),
      ),
    [run, accountId, workspaceId, docId],
  );

  const drafts = useMemo(
    () => commentDraftsOf({ accountId, workspaceId, docId }),
    [accountId, workspaceId, docId],
  );

  const shown = canComment && state.key === key ? state : emptyFor(key);
  return {
    comments: shown.comments,
    loading: canComment && !shown.loaded,
    error: shown.error,
    createComment,
    replyToComment,
    setResolved,
    drafts,
  };
}
