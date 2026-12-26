import { useRef, useState } from "react";
import type { DocsAnswer } from "../../docsIpc.ts";
import {
  type DocPlace,
  type PlacedRef,
  type PlaceEdit,
  type PlaceLists,
  placeOfItem,
  planMove,
  planSpaceMove,
  sameHome,
  samePlace,
  withEdits,
} from "./arrangedPlaces.ts";
import type { Dragged, DropSpot } from "./dropRules.ts";
import { type AccountWorkspace, entryKey } from "./workspaces.ts";

/** One call for the workspace on screen when the move was made: `null` once done, else why not. */
type Call = (accountId: string, workspaceId: string) => Promise<DocsAnswer<unknown>>;

export interface ArrangingOptions {
  /** The workspace on screen, or `undefined` for none. */
  readonly entry: AccountWorkspace | undefined;
  /** The lists as the main process holds them. */
  readonly lists: PlaceLists;
  /** Shows why a move was not made, or clears it, for the workspace (`entryKey`) it was made in. */
  readonly report: (key: string, sentence: string | null) => void;
}

export const arrangeSentences = {
  noAnswer: "Zeke could not do that. Try again.",
  changed: "The list changed in the meantime. Try again.",
  /** The doc is in its new home, on top: only its exact spot was refused. */
  movedNotPlaced: "The doc moved, but not to the spot you chose. It is on top.",
  /** After why one move was refused: those made over it, in the same list, went back with it. */
  andLater: "What you moved after it went back too.",
} as const;

/** Why a move was not made, or that all of it was. */
interface Made {
  /** How many of its calls were done. */
  readonly done: number;
  readonly error: string | null;
}

interface PendingEdit {
  readonly number: number;
  readonly key: string;
  readonly edit: PlaceEdit;
  /** The homes it shows a change in ({@link scopeOf}). */
  readonly scopes: ReadonlyArray<string>;
}

/** Reads the docs and the Spaces again: whether the lists then have every key of `edit`. */
async function readAgain(
  { accountId, workspace }: AccountWorkspace,
  edit: PlaceEdit | null = null,
): Promise<boolean> {
  try {
    const [{ workspace: docs }, { workspace: spaces }] = await Promise.all([
      window.zeke.refreshDocs(accountId, workspace.id),
      window.zeke.refreshSpaces(accountId, workspace.id),
    ]);
    if (edit === null || docs === null || spaces === null) return true;
    const listed = [
      ...docs.docs,
      ...docs.folders,
      ...spaces.spaces,
      ...spaces.spaces.flatMap((space) => space.folders ?? []),
    ];
    return listed.every((row) => {
      const position = edit.positions.get(row.id);
      return position === undefined || row.position === position;
    });
  } catch (cause) {
    console.error("Could not read the lists again", cause);
    return true;
  }
}

/** Where moves build on each other: one home's docs and folders, or the person's list of Spaces. */
const scopeOf = (key: string, place: DocPlace | null) =>
  `${key} ${place === null ? "the Spaces" : place.kind === "space" ? place.spaceId : "Personal"}`;

/**
 * Moving docs, folders and Spaces: each shows where it goes at once, over
 * the lists the main process holds (`withEdits`), then the server is asked.
 * Refused, it goes back where it was, with a plain sentence, and the lists
 * are read again, since what refused it is most often a list that changed.
 *
 * Calls go one after the other: each names the item it goes after, which
 * the one before it may have just put there. So a move that waited while one
 * before it in the same home was refused was made on a list that never was:
 * it is not sent, and goes back too, said with why. A doc on its way to
 * another home still goes: that was asked for whatever the order.
 */
export function useArranging({ entry, lists, report }: ArrangingOptions): {
  /** The lists with every move not answered yet in place. */
  readonly lists: PlaceLists;
  /** Puts something in a spot of its own home, or a Space in the list; why not, or `null`. */
  readonly arrange: (dragged: Dragged, spot: DropSpot) => Promise<string | null>;
  /**
   * Moves a doc into another home, a Space or Personal, right after `after`
   * there; why not, or `null`. The caller has asked first if it must, and
   * says whether it shows there before the server answers.
   */
  readonly moveHome: (
    docId: string,
    to: DocPlace,
    after: PlacedRef | null,
    options: { readonly atOnce: boolean },
  ) => Promise<string | null>;
} {
  const [pending, setPending] = useState<ReadonlyArray<PendingEdit>>([]);
  const numbers = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** Why each refused move was, by its number. */
  const refusals = useRef(new Map<number, string>());
  const key = entry === undefined ? null : entryKey(entry);
  const mine = pending.filter((each) => each.key === key);
  const shown =
    mine.length === 0
      ? lists
      : withEdits(
          lists,
          mine.map((each) => each.edit),
        );

  /**
   * Runs the calls of move `number` after every one before them, unless one
   * it was `madeOver` was refused by then.
   */
  const run = (
    of: AccountWorkspace,
    number: number,
    calls: ReadonlyArray<Call>,
    madeOver: ReadonlyArray<number>,
  ): Promise<Made> => {
    const refused = (done: number, reason: string, error = reason): Made => {
      refusals.current.set(number, reason);
      return { done, error };
    };
    const answered = queue.current.then(async () => {
      const under = madeOver.find((each) => refusals.current.has(each));
      const reason = under === undefined ? undefined : refusals.current.get(under);
      if (reason !== undefined) {
        return refused(0, reason, `${reason} ${arrangeSentences.andLater}`);
      }
      let done = 0;
      for (const call of calls) {
        try {
          const answer = await call(of.accountId, of.workspace.id);
          if (answer.status === "error") return refused(done, answer.message);
        } catch (cause) {
          console.error("Moving something in Spaces failed", cause);
          return refused(done, arrangeSentences.noAnswer);
        }
        done += 1;
      }
      return { done, error: null };
    });
    queue.current = answered;
    return answered;
  };

  /**
   * Makes a move with `calls`, showing `edit` until it is answered, and
   * reads the lists again if any call is refused: how many were done.
   */
  const make = async (
    of: AccountWorkspace,
    edit: PlaceEdit | null,
    calls: ReadonlyArray<Call>,
    scopes: ReadonlyArray<string>,
    madeOver: ReadonlyArray<number>,
  ): Promise<Made> => {
    numbers.current += 1;
    const number = numbers.current;
    if (edit !== null) {
      setPending((edits) => [...edits, { number, key: entryKey(of), edit, scopes }]);
    }
    const answered = await run(of, number, calls, madeOver);
    // The answer has the item's own key. When its neighbours got keys too
    // (`placeAfter`), what is shown stays until the lists have those.
    if (answered.error === null && edit !== null && edit.positions.size > 1) {
      // Once more when the read was overtaken by another move's answer.
      if (!(await readAgain(of, edit))) await readAgain(of);
    }
    setPending((edits) => edits.filter((each) => each.number !== number));
    if (answered.error !== null) void readAgain(of);
    return answered;
  };

  const arrange = async (dragged: Dragged, spot: DropSpot): Promise<string | null> => {
    if (entry === undefined || key === null) return arrangeSentences.noAnswer;
    report(key, null);
    const planned = planOf(shown, dragged, spot);
    if (planned === null) return null;
    if (planned === "changed") {
      report(key, arrangeSentences.changed);
      void readAgain(entry);
      return arrangeSentences.changed;
    }
    const scope = scopeOf(key, spot.kind === "after-space" ? null : spot.place);
    const madeOver = mine.filter((each) => each.scopes.includes(scope)).map((each) => each.number);
    const { done, error } = await make(entry, planned.edit, planned.calls, [scope], madeOver);
    if (error === null) return null;
    const sentence = done === 0 ? error : arrangeSentences.movedNotPlaced;
    report(key, sentence);
    return sentence;
  };

  const moveHome = async (
    docId: string,
    to: DocPlace,
    after: PlacedRef | null,
    { atOnce }: { readonly atOnce: boolean },
  ) => {
    if (entry === undefined || key === null) return arrangeSentences.noAnswer;
    report(key, null);
    const item: PlacedRef = { kind: "doc", id: docId };
    const plan = atOnce ? planMove(shown, item, to, after) : null;
    const from = placeOfItem(shown, item);
    const { done, error } = await make(
      entry,
      plan === "changed" ? null : plan,
      [
        to.kind === "space"
          ? (accountId, workspaceId) => moveToSpace(accountId, workspaceId, docId, to)
          : (accountId, workspaceId) => window.zeke.makeDocPrivate(accountId, workspaceId, docId),
        ...(to.kind === "personal" && to.folderId !== null ? [moveInHome(docId, to)] : []),
        ...(after === null ? [] : [putAfter(item, to, after)]),
      ],
      [to, ...(from === null ? [] : [from])].map((place) => scopeOf(key, place)),
      [],
    );
    if (error === null || done === 0) return error;
    // It is in its new home, which is what was asked: only the spot is not.
    report(key, arrangeSentences.movedNotPlaced);
    return null;
  };

  return { lists: shown, arrange, moveHome };
}

const moveToSpace = (
  accountId: string,
  workspaceId: string,
  docId: string,
  to: Extract<DocPlace, { readonly kind: "space" }>,
) =>
  to.folderId === null
    ? window.zeke.moveDocToSpace(accountId, workspaceId, docId, to.spaceId)
    : window.zeke.moveDocToSpace(accountId, workspaceId, docId, to.spaceId, to.folderId);

/** The call that puts a doc in another folder of its own home, or at its top. */
const moveInHome =
  (docId: string, to: DocPlace): Call =>
  (accountId, workspaceId) =>
    to.kind === "personal"
      ? window.zeke.moveDoc(accountId, workspaceId, docId, to.folderId)
      : window.zeke.setDocSpaceFolder(accountId, workspaceId, docId, to.folderId, to.spaceId);

/** The call that puts an item after another of the place it is in. */
const putAfter =
  (item: PlacedRef, place: DocPlace, after: PlacedRef | null): Call =>
  (accountId, workspaceId) =>
    item.kind === "doc"
      ? window.zeke.arrangeDoc(accountId, workspaceId, item.id, after, {
          spaceId: place.kind === "space" ? place.spaceId : null,
          folderId: place.folderId,
        })
      : place.kind === "personal"
        ? window.zeke.arrangeDocFolder(accountId, workspaceId, item.id, after)
        : window.zeke.arrangeSpaceFolder(accountId, workspaceId, place.spaceId, item.id, after);

/** What the move shows, and the calls that make it; `null` when it is there already. */
function planOf(
  lists: PlaceLists,
  dragged: Dragged,
  spot: DropSpot,
): { readonly edit: PlaceEdit; readonly calls: ReadonlyArray<Call> } | "changed" | null {
  if (dragged.kind === "space") {
    if (spot.kind !== "after-space") return null;
    const edit = planSpaceMove(lists, dragged.id, spot.after);
    if (edit === null || edit === "changed") return edit;
    return {
      edit,
      calls: [
        (accountId, workspaceId) =>
          window.zeke.arrangeSpace(accountId, workspaceId, dragged.id, spot.after),
      ],
    };
  }
  if (spot.kind === "after-space") return null;
  const { place } = spot;
  const after = spot.kind === "after" ? spot.after : null;
  const from = placeOfItem(lists, dragged);
  if (from === null || !sameHome(from, place)) return "changed";
  const stays = samePlace(from, place);
  // Folders are one level deep.
  if (dragged.kind === "folder" && !stays) return "changed";
  // On its own place's row it stays where it is in it.
  if (stays && spot.kind === "into") return null;
  const edit = planMove(lists, dragged, place, after);
  if (edit === null || edit === "changed") return edit;
  // A move puts it on top, so only another spot needs naming.
  const arranges = stays || after !== null;
  return {
    edit,
    calls: [
      ...(stays ? [] : [moveInHome(dragged.id, place)]),
      ...(arranges ? [putAfter(dragged, place, after)] : []),
    ],
  };
}
