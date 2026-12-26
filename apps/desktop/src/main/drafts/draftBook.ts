import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import { beingWrittenMillis, type TypedWords } from "../../draftsIpc.ts";
import { draftsOf, type UnsentMessage } from "../cache/unsentMessages.ts";

/**
 * What one account typed in its message boxes and has not sent, as the main
 * process holds it and keeps it on the disk (`cache/draftKeeper.ts`), and
 * every way it changes, as pure functions. `Drafts.ts` brings it in line
 * with the server by the rules in `MessageDrafts.ts` of `@zeke/shared`: what
 * a draft's id is for, and why the requests of one box go one at a time.
 *
 * Whatever takes a draft away names its box and its id, and both must fit:
 * an id that belongs to another box names nothing.
 */

/** The draft of one box: it always has words. */
export interface HeldDraft extends DraftPlaceFields, TypedWords {
  /** What the server knows it by. */
  readonly draftId: string;
  /** Ids it had before, now over: a window's call or send may still name it by one. */
  readonly formerIds: ReadonlyArray<string>;
  /** When its words last changed, in ISO 8601: this computer's clock, or the server's for one read from it. */
  readonly changedAt: string;
  /** When the server last took it, as it answered; `null` before it did. */
  readonly savedAt: string | null;
  /** It holds words the server has not taken. */
  readonly isAhead: boolean;
  /** The server may hold it: a save of it was tried, it came from there, or an earlier run left it. */
  readonly mayBeOnServer: boolean;
}

/** A draft by its box and its id. */
export interface NamedDraft extends DraftPlaceFields {
  readonly draftId: string;
}

export interface DraftBook {
  /** By box ({@link draftKeyOf}). */
  readonly drafts: ReadonlyMap<string, HeldDraft>;
  /** Drafts that are over here, to be deleted on the server, in the order it happened. */
  readonly ended: ReadonlyArray<NamedDraft>;
  /** The queue of unsent messages while its own file does not have it ({@link withQueue}). */
  readonly messages: ReadonlyArray<UnsentMessage>;
}

export const emptyDraftBook: DraftBook = { drafts: new Map(), ended: [], messages: [] };

/** A draft the server listed. */
export interface ServerDraft extends TypedWords {
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly updatedAt: string;
}

/** Whether `held` is the draft `draftId` names, by its id now or one it had before. */
const isDraft = (held: HeldDraft, draftId: string) =>
  held.draftId === draftId || held.formerIds.includes(draftId);

const withDraft = (book: DraftBook, draft: HeldDraft): DraftBook => ({
  ...book,
  drafts: new Map(book.drafts).set(draftKeyOf(draft), draft),
});

/** `book` without the drafts `gone` names, by the ids they have now: words that went on under another stay. */
const withoutDrafts = (book: DraftBook, gone: ReadonlyArray<NamedDraft>): DraftBook => {
  const drafts = new Map(book.drafts);
  for (const named of gone) {
    const key = draftKeyOf(named);
    if (drafts.get(key)?.draftId === named.draftId) {
      drafts.delete(key);
    }
  }
  return drafts.size === book.drafts.size ? book : { ...book, drafts };
};

/**
 * The queue of unsent messages is `queue` now. The drafts its messages were
 * written as are drafts no more. While the queue's own file does not have it
 * (`isOnFile`), the messages are kept here instead, in the same write, so
 * their words are in one file or the other at every moment.
 */
export const withQueue = (
  book: DraftBook,
  queue: ReadonlyArray<UnsentMessage>,
  isOnFile: boolean,
): DraftBook => {
  const without = withoutDrafts(book, draftsOf(queue));
  const messages = isOnFile ? [] : queue;
  return messages === book.messages || messages.length + book.messages.length === 0
    ? without
    : { ...without, messages };
};

/** `book` without the drafts `over` names, which the server is to hear are over. */
export const withEnded = (book: DraftBook, over: ReadonlyArray<NamedDraft>): DraftBook => {
  const known = new Set(book.ended.map(({ draftId }) => draftId));
  const added = over.flatMap(({ accountId, workspaceId, channelId, parentMessageId, draftId }) =>
    known.has(draftId) ? [] : [{ accountId, workspaceId, channelId, parentMessageId, draftId }],
  );
  const without = withoutDrafts(book, over);
  return added.length === 0 ? without : { ...without, ended: [...book.ended, ...added] };
};

/** `held` is over: the server hears of it if it may hold it. */
const withHeldEnded = (book: DraftBook, held: HeldDraft) =>
  held.mayBeOnServer ? withEnded(book, [held]) : withoutDrafts(book, [held]);

/** What a window says a box holds: its draft, by the id the window knows, and its words. */
export interface TypedDraft extends TypedWords {
  readonly box: DraftPlaceFields;
  readonly draftId: string;
}

/**
 * The person typed: the box holds `typed` now. The draft it names goes on;
 * any other in the box gives way and is over. Both are one change: an end
 * and what comes after it are never on the disk apart.
 *
 * `newId` is for words whose own id cannot be used, as it is over
 * (`isOver`) or another box's: they are a new draft, which answers to the
 * old id too.
 */
export const withTyped = (
  book: DraftBook,
  { box, draftId, text, picked }: TypedDraft,
  {
    newId,
    changedAt,
    isOver,
  }: {
    readonly newId: string;
    readonly changedAt: string;
    readonly isOver: (draftId: string) => boolean;
  },
): DraftBook => {
  const held = book.drafts.get(draftKeyOf(box));
  if (held !== undefined && isDraft(held, draftId)) {
    return held.text === text && JSON.stringify(held.picked) === JSON.stringify(picked)
      ? book
      : withDraft(book, { ...held, text, picked, changedAt, isAhead: true });
  }
  const isTaken =
    isOver(draftId) || [...book.drafts.values()].some((other) => isDraft(other, draftId));
  const { accountId, workspaceId, channelId, parentMessageId } = box;
  return withDraft(held === undefined ? book : withHeldEnded(book, held), {
    accountId,
    workspaceId,
    channelId,
    parentMessageId,
    text,
    picked,
    draftId: isTaken ? newId : draftId,
    formerIds: isTaken ? [draftId] : [],
    changedAt,
    savedAt: null,
    isAhead: true,
    mayBeOnServer: false,
  });
};

/** The person emptied the box while it held the draft `draftId`; another one there stays. */
export const withEmptied = (book: DraftBook, box: DraftPlaceFields, draftId: string): DraftBook => {
  const held = book.drafts.get(draftKeyOf(box));
  return held !== undefined && isDraft(held, draftId) ? withHeldEnded(book, held) : book;
};

/**
 * The person deleted the draft `draftId` from the list, where it read
 * `text`. Anything else in the box, newer words of the same draft too, is
 * not what they deleted.
 */
export const withDeleted = (
  book: DraftBook,
  { box, draftId, text }: Omit<TypedDraft, "picked">,
): DraftBook => {
  const held = book.drafts.get(draftKeyOf(box));
  return held?.draftId === draftId && held.text === text ? withHeldEnded(book, held) : book;
};

/**
 * The id a message written in `box` as the draft `draftId` names: the one
 * that draft has now, the same if none is held; none if it is another box's.
 */
export const idToSend = (book: DraftBook, box: DraftPlaceFields, draftId: string) => {
  const held = [...book.drafts.values()].find((draft) => isDraft(draft, draftId));
  if (held === undefined) {
    return draftId;
  }
  return draftKeyOf(held) === draftKeyOf(box) ? held.draftId : undefined;
};

/** The server heard that `draftId` is over. */
export const withEndHeard = (book: DraftBook, draftId: string): DraftBook => ({
  ...book,
  ended: book.ended.filter((ended) => ended.draftId !== draftId),
});

/** `book` with `change` made to the draft `named`, if its box still holds it under that id. */
const withChanged = (
  book: DraftBook,
  named: NamedDraft,
  change: (held: HeldDraft) => HeldDraft,
): DraftBook => {
  const held = book.drafts.get(draftKeyOf(named));
  return held?.draftId === named.draftId ? withDraft(book, change(held)) : book;
};

/** A save of `draft` goes out: from now on the server may hold it. */
export const withSaveTried = (book: DraftBook, draft: HeldDraft): DraftBook =>
  withChanged(book, draft, (held) => ({ ...held, mayBeOnServer: true }));

/** Whether nothing was typed between the two, which are the same draft. */
export const holdsSame = (one: HeldDraft, other: HeldDraft) =>
  one.draftId === other.draftId && one.text === other.text && one.picked === other.picked;

/** The server took `sent` at `savedAt`; words typed since are still ahead of it. */
export const withSaveTaken = (book: DraftBook, sent: HeldDraft, savedAt: string): DraftBook =>
  withChanged(book, sent, (held) => ({ ...held, savedAt, isAhead: !holdsSame(held, sent) }));

/** How many former ids a draft keeps: a window is never more than a call or two behind. */
const keptFormerIds = 5;

/** `draft` goes on under `newId`: the server will not keep it under the one it has. */
export const withNewId = (book: DraftBook, draft: HeldDraft, newId: string): DraftBook =>
  withChanged(book, draft, (held) => ({
    ...held,
    draftId: newId,
    formerIds: [...held.formerIds, held.draftId].slice(-keptFormerIds),
    savedAt: null,
    isAhead: true,
    mayBeOnServer: false,
  }));

/**
 * The server said that `sent` is over: it was sent or deleted from another
 * device. It goes here too, unless the person is still writing it.
 */
export const withOver = (
  book: DraftBook,
  sent: HeldDraft,
  newId: string,
  nowMillis: number,
): DraftBook => {
  const held = book.drafts.get(draftKeyOf(sent));
  const isBeingWritten =
    held !== undefined &&
    (!holdsSame(held, sent) || nowMillis - Date.parse(held.changedAt) < beingWrittenMillis);
  return isBeingWritten ? withNewId(book, sent, newId) : withoutDrafts(book, [sent]);
};

/** The room said `draftId` is over. One with words the server has not taken waits for its own answer. */
export const withOverHeard = (book: DraftBook, draftId: string): DraftBook => {
  const held = [...book.drafts.values()].find((draft) => draft.draftId === draftId);
  return held === undefined || held.isAhead ? book : withoutDrafts(book, [held]);
};

/**
 * The drafts of a workspace as the server lists them, which is all it has
 * that the person can still send. Words it has not taken stay: their own
 * save says what becomes of them. Anything else here gives way to the list,
 * so a draft the server had and lists no more is gone. `isOver` says of a
 * listed draft that it was sent or deleted here: the server has not heard
 * yet, and it stays out.
 */
export const withServerList = (
  book: DraftBook,
  { accountId, workspaceId }: Pick<DraftPlaceFields, "accountId" | "workspaceId">,
  listed: ReadonlyArray<ServerDraft>,
  isOver: (draftId: string) => boolean,
): DraftBook => {
  const adopted = new Map(
    listed
      .filter(({ id }) => !isOver(id))
      .map(({ id, updatedAt, ...draft }) => {
        const box = { accountId, workspaceId, ...draft };
        const held = book.drafts.get(draftKeyOf(box));
        return [
          draftKeyOf(box),
          {
            ...box,
            draftId: id,
            formerIds: held?.draftId === id ? held.formerIds : [],
            changedAt: updatedAt,
            savedAt: updatedAt,
            isAhead: false,
            mayBeOnServer: true,
          },
        ] as const;
      }),
  );
  const kept = [...book.drafts].filter(([key, held]) => {
    const there = adopted.get(key);
    const isKept =
      held.workspaceId !== workspaceId ||
      held.isAhead ||
      (there?.draftId === held.draftId && there.savedAt === held.savedAt);
    if (isKept) {
      adopted.delete(key);
    }
    return isKept;
  });
  return kept.length === book.drafts.size && adopted.size === 0
    ? book
    : { ...book, drafts: new Map([...kept, ...adopted]) };
};

/** `book` with only what is of the workspaces `keep` picks. */
export const withWorkspaces = (
  book: DraftBook,
  keep: (workspaceId: string) => boolean,
): DraftBook => {
  const isKept = ({ workspaceId }: DraftPlaceFields) => keep(workspaceId);
  const drafts = new Map([...book.drafts].filter(([, draft]) => isKept(draft)));
  const ended = book.ended.filter(isKept);
  return drafts.size === book.drafts.size && ended.length === book.ended.length
    ? book
    : { ...book, drafts, ended };
};
