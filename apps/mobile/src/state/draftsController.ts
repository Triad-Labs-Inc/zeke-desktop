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
import type { EnqueueResult, SendQueue } from "./sendQueue.ts";
import {
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * What the person wrote and did not send, for the message boxes and the
 * Drafts list: the drafts of the open workspace (`draftBook.ts`). With no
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
    enqueue: (draftId: string | null) => Promise<EnqueueResult>,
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

/** The most a sign-out waits for the last words to go out. */
const leavingMillis = 5000;

const bookKeyOf = ({ accountId, workspaceId }: DraftAccount) => `${accountId} ${workspaceId}`;

export const createDraftsController = (services: DraftsServices) => {
  const { queue } = services;
  const listeners = new Set<() => void>();
  const boxListeners = new Map<string, Set<() => void>>();
  /** The open workspace's book, and those of others until what was under way in them has ended. */
  const books = new Map<string, DraftBook>();
  let binding: WorkspaceBinding | null = null;
  let current: DraftBook | null = null;
  let detach: (() => void) | null = null;

  const tellList = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const drop = (book: DraftBook) => {
    book.close();
    if (books.get(bookKeyOf(book.account)) === book) {
      books.delete(bookKeyOf(book.account));
    }
    if (current === book) {
      current = null;
      tellList();
    }
  };

  const tellBox = (key: string) => {
    for (const listener of boxListeners.get(key) ?? []) {
      listener();
    }
  };

  const tellBoxes = () => {
    for (const key of boxListeners.keys()) {
      tellBox(key);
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
      // Every box can be typed in now, also one that holds nothing.
      void book.loaded.then(tellBoxes);
    }
    return book;
  };

  /** Lets the open book go, once it has ended all it has to. */
  const leave = async (book: DraftBook) => {
    if ((await book.leave()) && book !== current) {
      drop(book);
    }
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    if (current !== null) {
      void leave(current);
    }
    binding = next;
    current = next === null ? null : bookOf(next);
    if (next !== null) {
      current?.open(next.token);
    }
    tellList();
    tellBoxes();
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "MessageDraftChanged") {
      current?.heard(notice.draftId, notice.updatedAt);
    } else if (notice["_tag"] === "ChannelsChanged") {
      void current?.refresh();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    if (status === "connected" && binding !== null) {
      current?.open(binding.token);
    }
  };

  /** Lets go of the books `isGone` names, whatever is under way: they write nothing more. */
  const forget = (isGone: (account: DraftAccount) => boolean) => {
    for (const book of books.values()) {
      if (isGone(book.account)) {
        drop(book);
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
        queue.subscribe(() => void current?.syncNow()),
        queue.onSent(() => current?.sent()),
        queue.onDiscarded((account, entry, draftId) => {
          books.get(bookKeyOf(account))?.gaveUp(entry, draftId);
        }),
        services.appActivity.subscribe((state) => {
          void (state === "active" ? current?.refresh() : current?.pause());
        }),
      ];
      queue.setTurn(
        (account, entry, post) => books.get(bookKeyOf(account))?.inTurn(entry, post) ?? post(),
      );
      detach = () => {
        for (const part of joined) {
          part();
        }
      };
    },

    /** Lets go of all of it, once no workspace is open any more. */
    stop: () => {
      detach?.();
      detach = null;
      forget(() => true);
    },

    /** Resolves once the account's closed workspaces have sent the words they held, or had a while to. */
    left: (accountId: string): Promise<unknown> =>
      Promise.race([
        Promise.all(
          [...books.values()]
            .filter((book) => book !== current && book.account.accountId === accountId)
            .map((book) => book.leave()),
        ),
        new Promise<void>((resolve) => {
          services.setTimer(resolve, leavingMillis);
        }),
      ]),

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
        leave: () => own()?.exit(place, opening),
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
