import type { CommentText } from "../components/doc-comment-field.tsx";
import type { BoardNewComment } from "@zeke/board-editor";
import { type LatestValue, latestValue } from "./latestValue.ts";

/** What a comment or reply field holds, and how its last send went. */
export interface CommentDraftState {
  readonly value: CommentText;
  readonly sending: boolean;
  /** One calm sentence when the last send failed. */
  readonly error: string | null;
}

/** The text of one comment or reply being written, which may outlive the field it is written in. */
export interface CommentDraft {
  readonly get: () => CommentDraftState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly change: (next: Partial<CommentDraftState>) => void;
}

export const emptyCommentText: CommentText = { text: "", picks: [] };

const emptyDraft: CommentDraftState = { value: emptyCommentText, sending: false, error: null };

export const makeCommentDraft = (): CommentDraft => {
  let state = emptyDraft;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change: (next) => {
      state = { ...state, ...next };
      for (const listener of listeners) listener();
    },
  };
};

/**
 * Sends a draft once, never while a send is out. Sent text goes from the
 * draft unless more was typed meanwhile; text that could not be sent stays.
 */
export const sendCommentDraft = async (
  draft: CommentDraft,
  send: (text: CommentText) => Promise<string | null>,
): Promise<boolean> => {
  const { value, sending } = draft.get();
  if (sending || value.text.trim() === "") return false;
  draft.change({ sending: true, error: null });
  const error = await send(value);
  const isSent = error === null;
  draft.change({
    sending: false,
    error,
    ...(isSent && draft.get().value === value ? { value: emptyCommentText } : {}),
  });
  return isSent;
};

/** What someone wrote on one board and did not send yet. */
export interface BoardCommentDrafts {
  readonly newComment: CommentDraft;
  /** What the new comment is on, while its box is open. */
  readonly place: LatestValue<BoardNewComment | null>;
  readonly replyTo: (commentId: string) => CommentDraft;
}

const makeBoardDrafts = (): BoardCommentDrafts => {
  const replies = new Map<string, CommentDraft>();
  return {
    newComment: makeCommentDraft(),
    place: latestValue<BoardNewComment | null>(null),
    replyTo: (commentId) => {
      const known = replies.get(commentId) ?? makeCommentDraft();
      replies.set(commentId, known);
      return known;
    },
  };
};

const boards = new Map<string, BoardCommentDrafts>();

/** Kept in memory while the app runs, as comments are: they never reach the disk. */
export const boardCommentDrafts = {
  of: (place: {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly docId: string;
  }): BoardCommentDrafts => {
    const key = `${place.accountId} ${place.workspaceId} ${place.docId}`;
    const known = boards.get(key) ?? makeBoardDrafts();
    boards.set(key, known);
    return known;
  },
  reset: () => boards.clear(),
};
