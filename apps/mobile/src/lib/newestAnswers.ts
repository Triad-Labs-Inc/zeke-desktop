import type { Doc, SpaceSummary } from "./wire.ts";

/**
 * The one rule for what the phone shows where several answers of the server
 * describe the same thing: the answer that started last decides.
 *
 * Every read takes a number from one counter as it starts, and an accepted
 * answer keeps it. A change takes one as it answers: a read started before
 * that may not have it. The phone's own copy is 0, older than any answer.
 * Whether an answer is all there is ("known", `isListKnown`) says nothing of
 * which of two is newer.
 *
 * An answer also speaks of what it leaves out: a list that does not have a
 * doc or a Space says that it was not there when the list was asked for.
 */

let last = 0;

/** The number of a read that starts, or of a change that has answered. */
export const nextNumber = () => {
  last += 1;
  return last;
};

/** What an answer said, and its number. */
export interface Numbered<A> {
  readonly at: number;
  readonly value: A;
}

/** A list, and what has changed of single items since; `null` for one that is gone. */
export interface ListAnswers<A> {
  readonly list: Numbered<ReadonlyArray<A>>;
  readonly changes: ReadonlyMap<string, Numbered<A | null>>;
}

export const noAnswers = { list: { at: -1, value: [] }, changes: new Map() } as const;

/** The number of the answer that decides on the item `id`. */
export const numberOf = <A>({ list, changes }: ListAnswers<A>, id: string) =>
  Math.max(list.at, changes.get(id)?.at ?? -1);

/** With a whole list, unless one started later is there; changes it is newer than are in it. */
export const withList = <A extends { readonly id: string }>(
  answers: ListAnswers<A>,
  list: Numbered<ReadonlyArray<A>>,
): ListAnswers<A> =>
  list.at < answers.list.at
    ? answers
    : { list, changes: new Map([...answers.changes].filter(([, { at }]) => at > list.at)) };

/** With one item (`null` for gone), unless a later answer has decided on it. */
export const withItem = <A extends { readonly id: string }>(
  answers: ListAnswers<A>,
  id: string,
  item: Numbered<A | null>,
): ListAnswers<A> =>
  item.at < numberOf(answers, id)
    ? answers
    : { ...answers, changes: new Map(answers.changes).set(id, item) };

/** The items as the newest answer on each has them: the list's in its order, below any it has not. */
export const newestItems = <A extends { readonly id: string }>({
  list,
  changes,
}: ListAnswers<A>): ReadonlyArray<A> => {
  const listed = new Set(list.value.map(({ id }) => id));
  const added = [...changes]
    .flatMap(([id, { at, value }]) => (value === null || listed.has(id) ? [] : [{ at, value }]))
    .sort((a, b) => b.at - a.at)
    .map(({ value }) => value);
  const kept = list.value.flatMap((item) => {
    const change = changes.get(item.id);
    return change === undefined ? [item] : change.value === null ? [] : [change.value];
  });
  return [...added, ...kept];
};

/** The Spaces, each by its row in the list, its own page's read or a change to it. */
export type SpaceAnswers = ListAnswers<SpaceSummary>;

/** The docs: the workspace's list and changes, and each opened Space's own list. */
export interface DocAnswers extends ListAnswers<Doc> {
  /** By Space id; empty for a Space that is gone for the person. */
  readonly spaces: ReadonlyMap<string, Numbered<ReadonlyArray<Doc>>>;
}

export const noDocAnswers: DocAnswers = { ...noAnswers, spaces: new Map() };

/**
 * With a Space's own list of documents, unless one started later is there.
 *
 * Of two reads of a Space, the earlier may have a doc the later leaves out:
 * it was there when the earlier started, so an answer from before that,
 * which has it elsewhere, is out of date, and the doc counts as gone since
 * then. An answer started in between may still say where it went.
 */
export const withSpaceDocs = (
  answers: DocAnswers,
  spaceId: string,
  docs: Numbered<ReadonlyArray<Doc>>,
): DocAnswers => {
  const held = answers.spaces.get(spaceId);
  const [earlier, later] =
    held === undefined ? [undefined, docs] : docs.at < held.at ? [docs, held] : [held, docs];
  const inLater = new Set(later.value.map(({ id }) => id));
  const left = (earlier?.value ?? []).filter(({ id }) => !inLater.has(id));
  const known = left.reduce<ListAnswers<Doc>>(
    (all, { id }) => withItem(all, id, { at: earlier?.at ?? -1, value: null }),
    answers,
  );
  return { ...answers, ...known, spaces: new Map(answers.spaces).set(spaceId, later) };
};

/**
 * The docs as the newest answer on each has them. A doc a later read of its
 * Space leaves out is in none of them: it is somewhere else by then, which
 * only the next read of the docs list says.
 *
 * `numberOfDoc` is the number of the newest answer that speaks against
 * `doc`, a doc as a change answered it: the one that decided on it, or a
 * read of the Space it says it is in that leaves it out.
 */
export const newestDocs = (
  answers: DocAnswers,
): { readonly docs: ReadonlyArray<Doc>; readonly numberOfDoc: (doc: Doc) => number } => {
  let known: ListAnswers<Doc> = { list: answers.list, changes: answers.changes };
  for (const { at, value } of answers.spaces.values()) {
    const changes = new Map(known.changes);
    for (const doc of value) {
      if (at > numberOf(known, doc.id)) {
        changes.set(doc.id, { at, value: doc });
      }
    }
    known = { ...known, changes };
  }
  /** The later read of the doc's Space that leaves it out, or -1. */
  const leftOutAt = (doc: Doc) => {
    const at = doc.spaceId === null ? -1 : (answers.spaces.get(doc.spaceId)?.at ?? -1);
    // Had that read the doc, it would have decided on it.
    return at > numberOf(known, doc.id) ? at : -1;
  };
  const items = newestItems(known);
  return {
    docs: items.filter((doc) => leftOutAt(doc) === -1),
    numberOfDoc: (doc) => Math.max(numberOf(known, doc.id), leftOutAt(doc)),
  };
};
