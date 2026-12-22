import type { BoardNewComment } from "@zeke/board-editor";
import type { CommentText } from "../components/doc-comment-field.tsx";

/** What a comment or reply field holds, and how its last send went. */
export interface CommentDraftState {
  readonly value: CommentText;
  readonly sending: boolean;
  /** One calm sentence when the last send failed. */
  readonly error: string | null;
}

interface Watched<A> {
  readonly get: () => A;
  readonly subscribe: (listener: () => void) => () => void;
}

/** The text of one comment or reply being written, which outlives the field it is written in. */
export interface CommentDraft extends Watched<CommentDraftState> {
  readonly change: (next: Partial<CommentDraftState>) => void;
}

export const emptyCommentText: CommentText = { text: "", picks: [] };

const emptyDraft: CommentDraftState = { value: emptyCommentText, sending: false, error: null };

const placeOf = (accountId: string, key: string) => `${accountId} ${key}`;

/** Values by account and key. One equal to nothing written takes no room. */
const makeKept = <A>(empty: A, isEmpty: (value: A) => boolean) => {
  const accounts = new Map<string, Map<string, A>>();
  const listeners = new Map<string, Set<() => void>>();
  const tell = (accountId: string, key: string) => {
    for (const listener of listeners.get(placeOf(accountId, key)) ?? []) listener();
  };
  return {
    at: (accountId: string, key: string) => ({
      get: () => accounts.get(accountId)?.get(key) ?? empty,
      set: (value: A) => {
        const values = accounts.get(accountId) ?? new Map<string, A>();
        if (isEmpty(value)) values.delete(key);
        else values.set(key, value);
        if (values.size === 0) accounts.delete(accountId);
        else accounts.set(accountId, values);
        tell(accountId, key);
      },
      subscribe: (listener: () => void) => {
        const place = placeOf(accountId, key);
        const hearing = listeners.get(place) ?? new Set();
        listeners.set(place, hearing.add(listener));
        return () => {
          hearing.delete(listener);
          if (hearing.size === 0 && listeners.get(place) === hearing) listeners.delete(place);
        };
      },
    }),
    forgetAllBut: (accountIds: ReadonlySet<string>) => {
      for (const [accountId, values] of accounts) {
        if (accountIds.has(accountId)) continue;
        accounts.delete(accountId);
        for (const key of values.keys()) tell(accountId, key);
      }
    },
    count: () => [...accounts.values()].reduce((sum, values) => sum + values.size, 0),
  };
};

// In memory while the app runs, as comments are: they never reach the disk.
const texts = makeKept(
  emptyDraft,
  ({ value, sending, error }) => value.text === "" && !sending && error === null,
);
const boardPlaces = makeKept<BoardNewComment | null>(null, (place) => place === null);

/** Notes how a send went, unless the account signed out meanwhile and took the draft with it. */
export const settleCommentDraft = (
  draft: CommentDraft,
  outcome: Partial<Omit<CommentDraftState, "sending">>,
): void => {
  if (draft.get().sending) draft.change({ ...outcome, sending: false });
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
  settleCommentDraft(draft, {
    error,
    ...(isSent && draft.get().value === value ? { value: emptyCommentText } : {}),
  });
  return isSent;
};

/** What someone wrote on one document and did not send yet. */
export interface DocumentCommentDrafts {
  readonly newComment: CommentDraft;
  readonly replyTo: (commentId: string) => CommentDraft;
  /** What a whiteboard's new comment is on, while its box is open. */
  readonly boardPlace: Watched<BoardNewComment | null> & {
    readonly set: (place: BoardNewComment | null) => void;
  };
}

export const commentDraftsOf = ({
  accountId,
  workspaceId,
  docId,
}: {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
}): DocumentCommentDrafts => {
  const draftAt = (what: string): CommentDraft => {
    const { get, set, subscribe } = texts.at(accountId, `${workspaceId} ${docId} ${what}`);
    return { get, subscribe, change: (next) => set({ ...get(), ...next }) };
  };
  return {
    newComment: draftAt("new"),
    replyTo: (commentId) => draftAt(`reply ${commentId}`),
    boardPlace: boardPlaces.at(accountId, `${workspaceId} ${docId}`),
  };
};

/** Forgets what was written with any account but `accountIds`, those still signed in here. */
export const keepCommentDraftsOf = (accountIds: Iterable<string>): void => {
  const kept = new Set(accountIds);
  texts.forgetAllBut(kept);
  boardPlaces.forgetAllBut(kept);
};

/** How many texts are kept, for tests. */
export const keptCommentDraftCount = texts.count;
