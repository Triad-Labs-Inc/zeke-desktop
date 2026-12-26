import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import { beingWrittenMillis, type DraftPick } from "../../draftsIpc.ts";

/**
 * What one account typed in its message boxes and has not sent, as the main
 * process holds it and keeps it on the disk (`cache/draftKeeper.ts`), and
 * every way it changes, as pure functions. `Drafts.ts` brings it in line
 * with the server by the rules in `MessageDrafts.ts` of `@zeke/shared`: what
 * a draft's id is for, and why the requests of one box go one at a time.
 */

/** The draft of one box. */
export interface HeldDraft extends DraftPlaceFields {
  /** What the server knows it by. */
  readonly draftId: string;
  /** Ids it had before, now over: a window or a message may still name it by one. */
  readonly formerIds: ReadonlyArray<string>;
  readonly text: string;
  readonly picked: ReadonlyArray<DraftPick>;
  /** When its words last changed, in ISO 8601: this computer's clock, or the server's for one read from it. */
  readonly changedAt: string;
  /** When the server last took it, as it answered; `null` before it did. */
  readonly savedAt: string | null;
  /** It holds words the server has not taken. */
  readonly isAhead: boolean;
  /** The server may hold it: a save of it was tried, or it came from there. */
  readonly mayBeOnServer: boolean;
}

/** A draft that is over here, which the server may not have heard yet. */
export interface EndedDraft extends DraftPlaceFields {
  readonly draftId: string;
}

export interface DraftBook {
  /** By box ({@link draftKeyOf}), least recently changed first. */
  readonly drafts: ReadonlyMap<string, HeldDraft>;
  /** To be deleted on the server, in the order it happened. */
  readonly ended: ReadonlyArray<EndedDraft>;
}

export const emptyDraftBook: DraftBook = { drafts: new Map(), ended: [] };

/** A draft the server listed. */
export interface ServerDraft {
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<DraftPick>;
  readonly updatedAt: string;
}

/** `book` with `draft` as the newest of its boxes, or without one for `null`. */
const withDraftAt = (book: DraftBook, key: string, draft: HeldDraft | null): DraftBook => {
  const drafts = new Map(book.drafts);
  drafts.delete(key);
  if (draft !== null) {
    drafts.set(key, draft);
  }
  return { ...book, drafts };
};

const boxOf = ({ accountId, workspaceId, channelId, parentMessageId }: DraftPlaceFields) => ({
  accountId,
  workspaceId,
  channelId,
  parentMessageId,
});

/** `draft` among the ended ones, if the server may hold it. */
const withEndedTold = (book: DraftBook, draft: HeldDraft): DraftBook =>
  draft.mayBeOnServer && !book.ended.some((ended) => ended.draftId === draft.draftId)
    ? { ...book, ended: [...book.ended, { ...boxOf(draft), draftId: draft.draftId }] }
    : book;

/** Whether a text is a draft on the server too: more than blanks. */
export const hasWords = (text: string) => text.trim() !== "";

/** Whether `held` is the draft `draftId` names, by its id now or one it had before. */
const isDraft = (held: HeldDraft, draftId: string) =>
  held.draftId === draftId || held.formerIds.includes(draftId);

/** What a window says a box holds: its draft, by the id the window gave it, and its words. */
export interface TypedDraft {
  readonly box: DraftPlaceFields;
  readonly draftId: string;
  readonly text: string;
  readonly picked: ReadonlyArray<DraftPick>;
}

/**
 * The person typed: the box holds `typed` now, an empty text nothing. The
 * draft it names goes on; any other in the box gives way and is over, but
 * never to blanks or to an emptied box, which say nothing about a draft from
 * another device. A draft left with no words is over, the blanks staying
 * here alone. All of it is one change: an end and what comes after it are
 * never on the disk apart.
 *
 * `newId` is for words whose own id is over ({@link isOver}, or with a draft
 * just ended here): they are a new draft, which answers to the old id too.
 */
export const withTyped = (
  book: DraftBook,
  { box, draftId, ...typed }: TypedDraft,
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
  const key = draftKeyOf(box);
  const held = book.drafts.get(key);
  const same = held !== undefined && isDraft(held, draftId) ? held : undefined;
  if (same !== undefined && typed.text !== "" && (hasWords(typed.text) || !hasWords(same.text))) {
    return same.text === typed.text && JSON.stringify(same.picked) === JSON.stringify(typed.picked)
      ? book
      : withDraftAt(book, key, { ...same, ...typed, changedAt, isAhead: true });
  }
  if (held !== undefined && held !== same && hasWords(held.text) && !hasWords(typed.text)) {
    return book;
  }
  const without = held === undefined ? book : withEndedTold(withDraftAt(book, key, null), held);
  const isIdOver = same !== undefined || isOver(draftId);
  return typed.text === ""
    ? without
    : withDraftAt(without, key, {
        ...boxOf(box),
        ...typed,
        draftId: isIdOver ? newId : draftId,
        formerIds: isIdOver ? [draftId] : [],
        changedAt,
        savedAt: null,
        isAhead: true,
        mayBeOnServer: false,
      });
};

/** The id the box's draft has now, if it is still the one `draftId` names. */
export const currentIdOf = (book: DraftBook, box: DraftPlaceFields, draftId: string) => {
  const held = book.drafts.get(draftKeyOf(box));
  return held !== undefined && isDraft(held, draftId) ? held.draftId : undefined;
};

/** The person deleted the draft `draftId` of `box`; one that took its place since stays. */
export const withDeleted = (book: DraftBook, box: DraftPlaceFields, draftId: string): DraftBook => {
  const key = draftKeyOf(box);
  const held = book.drafts.get(key);
  return held !== undefined && isDraft(held, draftId)
    ? withEndedTold(withDraftAt(book, key, null), held)
    : book;
};

/** `book` without the drafts `draftIds`: messages hold their words, and end them on the server. */
export const withoutQueued = (book: DraftBook, draftIds: ReadonlySet<string>): DraftBook => {
  const drafts = new Map([...book.drafts].filter(([, { draftId }]) => !draftIds.has(draftId)));
  return drafts.size === book.drafts.size ? book : { ...book, drafts };
};

/** Messages that were not sent were deleted, and their drafts with them. */
export const withUnsentDeleted = (book: DraftBook, ended: ReadonlyArray<EndedDraft>): DraftBook => {
  const known = new Set(book.ended.map(({ draftId }) => draftId));
  const added = ended.filter(({ draftId }) => !known.has(draftId));
  return added.length === 0 ? book : { ...book, ended: [...book.ended, ...added] };
};

/** The server heard that `draftId` is over. */
export const withEndHeard = (book: DraftBook, draftId: string): DraftBook =>
  book.ended.some((ended) => ended.draftId === draftId)
    ? { ...book, ended: book.ended.filter((ended) => ended.draftId !== draftId) }
    : book;

/** `book` with `change` made to the draft `draftId`, if its box still holds it. */
const withChanged = (
  book: DraftBook,
  { draftId, ...box }: Pick<HeldDraft, "draftId"> & DraftPlaceFields,
  change: (held: HeldDraft) => HeldDraft | null,
): DraftBook => {
  const key = draftKeyOf(box);
  const held = book.drafts.get(key);
  if (held?.draftId !== draftId) {
    return book;
  }
  const next = change(held);
  if (next === null) {
    return withDraftAt(book, key, null);
  }
  // In its place: only typing makes a draft the newest.
  return next === held ? book : { ...book, drafts: new Map(book.drafts).set(key, next) };
};

/** A save of `draft` is about to go out: from now on the server may hold it. */
export const withSaveTried = (book: DraftBook, draft: HeldDraft): DraftBook =>
  withChanged(book, draft, (held) =>
    held.mayBeOnServer ? held : { ...held, mayBeOnServer: true },
  );

const holdsSame = (one: HeldDraft, other: HeldDraft) =>
  one.text === other.text && one.picked === other.picked;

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
 * The server answered a save of `sent` that this draft is over: it was sent
 * or deleted from another device. It goes here too, unless the person is
 * still writing it.
 */
export const withOver = (
  book: DraftBook,
  sent: HeldDraft,
  newId: string,
  nowMillis: number,
): DraftBook => {
  const held = book.drafts.get(draftKeyOf(sent));
  return held !== undefined &&
    (!holdsSame(held, sent) || nowMillis - Date.parse(held.changedAt) < beingWrittenMillis)
    ? withNewId(book, sent, newId)
    : withChanged(book, sent, () => null);
};

/** The room said `draftId` is over. One with words the server has not taken waits for its own answer. */
export const withOverHeard = (book: DraftBook, draftId: string): DraftBook => {
  const held = [...book.drafts.values()].find((draft) => draft.draftId === draftId);
  return held === undefined || held.isAhead ? book : withChanged(book, held, () => null);
};

/**
 * The drafts of `workspaceId` as the server lists them, which is all it has
 * that the person can still send. Words it has not taken stay: their own
 * save says what becomes of them; blanks alone hide no draft. Anything else here gives way to the list,
 * so a draft the server had and lists no more is gone. `isOver` says of a
 * listed draft that it was sent or deleted here: the server has not heard
 * yet, and it stays out.
 */
export const withServerList = (
  book: DraftBook,
  accountId: string,
  workspaceId: string,
  listed: ReadonlyArray<ServerDraft>,
  isOver: (draftId: string) => boolean,
): DraftBook => {
  const live = listed.filter(({ id }) => !isOver(id));
  const byBox = new Map(
    live.map((draft) => {
      const { channelId, parentMessageId } = draft;
      const box = { accountId, workspaceId, channelId, parentMessageId };
      return [draftKeyOf(box), { box, draft }] as const;
    }),
  );
  const drafts = new Map<string, HeldDraft>();
  let changed = false;
  for (const [key, held] of book.drafts) {
    const there = held.workspaceId === workspaceId ? byBox.get(key)?.draft : undefined;
    const isBlank = !hasWords(held.text);
    if (held.workspaceId !== workspaceId || (held.isAhead && !(isBlank && there !== undefined))) {
      const isListed = there?.id === held.draftId && !held.mayBeOnServer;
      drafts.set(key, isListed ? { ...held, mayBeOnServer: true } : held);
      changed ||= isListed;
      byBox.delete(key);
    } else if (there?.id === held.draftId && there.updatedAt === held.savedAt) {
      drafts.set(key, held);
      byBox.delete(key);
    } else {
      changed = true;
    }
  }
  const formerIdsOf = (key: string, draftId: string) => {
    const held = book.drafts.get(key);
    return held?.draftId === draftId ? held.formerIds : [];
  };
  const adopted = [...byBox].map(
    ([key, { box, draft }]) =>
      [
        key,
        {
          ...box,
          draftId: draft.id,
          formerIds: formerIdsOf(key, draft.id),
          text: draft.text,
          picked: draft.picked,
          changedAt: draft.updatedAt,
          savedAt: draft.updatedAt,
          isAhead: false,
          mayBeOnServer: true,
        },
      ] as const,
  );
  if (!changed && adopted.length === 0) {
    return book;
  }
  return {
    ...book,
    drafts: new Map(
      [...drafts, ...adopted].toSorted(([, one], [, other]) =>
        one.changedAt < other.changedAt ? -1 : one.changedAt > other.changedAt ? 1 : 0,
      ),
    ),
  };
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
    : { drafts, ended };
};
