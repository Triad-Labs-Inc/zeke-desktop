import type { LiveNotice } from "../lib/liveNotices.ts";
import type { AppActivity, LiveStatus } from "../lib/liveRoom.ts";
import type { PickedPerson } from "../lib/mentionPicker.ts";
import {
  type BoxText,
  createDraftBook,
  type DraftAccount,
  type DraftBook,
  type DraftBookServices,
  type DraftItem,
  type DraftPlace,
  type DraftsSnapshot,
  emptyDrafts,
  placeKeyOf,
  type WrittenDraft,
} from "./draftBook.ts";
import type { EnqueueResult, SendQueue, SentDraft } from "./sendQueue.ts";
import {
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * What the person wrote and did not send, for the message boxes and the
 * Drafts list: the open workspace's drafts (`draftBook.ts` holds each
 * workspace's, for each account, and keeps them with the server). With no
 * workspace open there is nothing to read, and a box shows and takes words
 * only while the account and workspace it was opened in are.
 */

export interface DraftsServices extends DraftBookServices {
  readonly appActivity: AppActivity;
  readonly queue: SendQueue;
  readonly workspace: { readonly attach: (participant: WorkspaceParticipant) => () => void };
}

/** One opening of a message box, as the composer uses it (`openBox`). */
export interface DraftBox {
  readonly getSnapshot: () => BoxText;
  readonly subscribe: (listener: () => void) => () => void;
  /** The person changed the text. */
  readonly type: (text: string, picked: ReadonlyArray<PickedPerson>) => void;
  /** Puts shared text after what the box holds. */
  readonly addShared: (text: string) => void;
  /** The cursor is in the box. */
  readonly focus: () => void;
  /** The cursor left the box, or the box its screen. */
  readonly leave: () => void;
  /** Has `enqueue` put what the person saw in the box in line as a message (`DraftBook.send`). */
  readonly send: (
    sent: WrittenDraft,
    enqueue: (draft: SentDraft | null) => Promise<EnqueueResult>,
  ) => Promise<EnqueueResult>;
  /** Deletes what the person saw in the box. */
  readonly remove: (seen: WrittenDraft) => void;
}

const notReady: BoxText = {
  ready: false,
  id: null,
  text: "",
  picked: [],
  restored: null,
  revision: 0,
};

const bookKeyOf = ({ accountId, workspaceId }: DraftAccount) => `${accountId} ${workspaceId}`;

export const createDraftsController = (services: DraftsServices) => {
  const { queue } = services;
  const listeners = new Set<() => void>();
  const boxListeners = new Map<string, Set<() => void>>();
  /** Every book opened since the app started: one closed for now may still have something under way. */
  const books = new Map<string, DraftBook>();
  let binding: WorkspaceBinding | null = null;
  let current: DraftBook | null = null;
  let detach: (() => void) | null = null;

  const tellList = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const tellBox = (key: string) => {
    for (const listener of boxListeners.get(key) ?? []) {
      listener();
    }
  };

  const bookOf = (account: DraftAccount): DraftBook => {
    const key = bookKeyOf(account);
    let book = books.get(key);
    if (book === undefined) {
      const { accountId, workspaceId } = account;
      book = createDraftBook(
        services,
        { accountId, workspaceId },
        // Told before a book is known here, or while another is open, a screen has nothing to read.
        { list: tellList, box: tellBox },
      );
      books.set(key, book);
    }
    return book;
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    current?.open(null);
    binding = next;
    current = next === null ? null : bookOf(next);
    current?.open(next?.token ?? null);
    tellList();
    for (const key of boxListeners.keys()) {
      tellBox(key);
    }
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "MessageDraftChanged") {
      current?.heard(notice.draftId, notice.updatedAt);
    } else if (notice["_tag"] === "ChannelsChanged") {
      void current?.refresh();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    current?.setConnected(status === "connected");
  };

  /** Lets go of the books `isGone` names, for good: they write nothing more. */
  const forget = (isGone: (account: DraftAccount) => boolean) => {
    for (const [key, book] of books) {
      if (isGone(book.account)) {
        book.close();
        books.delete(key);
        if (current === book) {
          current = null;
          tellList();
        }
      }
    }
  };

  return {
    getSnapshot: (): DraftsSnapshot => current?.getSnapshot() ?? emptyDrafts,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Joins the workspace, the send queue and the app's comings and goings. */
    start: () => {
      if (detach !== null) {
        return;
      }
      const joined = [
        services.workspace.attach({ bind, heard, liveStatus }),
        // A message answered may let the next draft of its box go.
        queue.subscribe(() => current?.syncNow()),
        queue.onSent(() => current?.sent()),
        queue.onDiscarded((account, entry, draftId) => {
          books.get(bookKeyOf(account))?.gaveUp(entry, draftId);
        }),
        services.appActivity.subscribe(() => current?.pause()),
      ];
      queue.setTurn(
        (account, entry, post) => books.get(bookKeyOf(account))?.inTurn(entry, post) ?? post(),
      );
      detach = () => {
        for (const leave of joined) {
          leave();
        }
      };
    },

    /** Opens the box at `place` of the account and workspace `whose` names, once it is known. */
    openBox: (whose: () => DraftAccount | null, place: DraftPlace): DraftBox => {
      const key = placeKeyOf(place);
      const opening = {};
      const own = () => {
        const account = whose();
        return account === null ? undefined : books.get(bookKeyOf(account));
      };
      const opened = () => {
        const book = own();
        return book === current ? book : undefined;
      };
      return {
        getSnapshot: () => opened()?.read(place) ?? notReady,
        subscribe: (listener) => {
          const each = boxListeners.get(key) ?? new Set();
          boxListeners.set(key, each.add(listener));
          return () => {
            each.delete(listener);
            if (each.size === 0) {
              boxListeners.delete(key);
            }
          };
        },
        type: (text, picked) => {
          const book = opened();
          if (book !== undefined && book.read(place) !== null) {
            book.type(place, opening, text, picked);
          }
        },
        addShared: (text) => {
          const book = opened();
          if (book !== undefined && book.read(place) !== null) {
            book.addShared(place, text);
          }
        },
        focus: () => opened()?.enter(place, opening),
        // Also of a workspace no longer open: its screen goes after it.
        leave: () => own()?.leave(place, opening),
        send: (sent, enqueue) =>
          opened()?.send(place, sent, enqueue) ??
          Promise.resolve({ ok: false, problem: switchedProblem }),
        remove: (seen) => opened()?.remove({ ...place, ...seen }),
      };
    },

    /** Deletes a draft of the list, unless its box holds something else by now. */
    remove: (item: DraftItem) => {
      current?.remove(item);
    },

    /** The account signs out, or leaves `workspaceId`: call it before the phone's store drops them. */
    forget: (accountId: string, workspaceId?: string) => {
      forget(
        (account) =>
          account.accountId === accountId &&
          (workspaceId === undefined || account.workspaceId === workspaceId),
      );
    },

    /** The account is in `workspaceIds` alone: call it before the phone's store drops the others. */
    keepOnly: (accountId: string, workspaceIds: ReadonlyArray<string>) => {
      forget(
        (account) => account.accountId === accountId && !workspaceIds.includes(account.workspaceId),
      );
    },

    /** Resolves once the open workspace's drafts were read from the phone's store. */
    ready: (): Promise<void> => current?.loaded ?? Promise.resolve(),

    /** Reads the server's list again: pull to refresh. */
    refresh: (): Promise<void> => current?.refresh() ?? Promise.resolve(),
  };
};

export type DraftsController = ReturnType<typeof createDraftsController>;
