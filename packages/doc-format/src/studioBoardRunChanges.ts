import type { StudioBoardItemCounts, StudioBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type { StudioBoardBody, StudioBoardItem } from "@zeke/shared/studioBoards";
import type { StudioDocumentAssetRef } from "@zeke/shared/studioDocumentContracts";
import { isWhiteboardItemId, type WhiteboardItemType } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { lastIndexWhere } from "./lastIndex.ts";
import { studioBoardFromYDoc, studioBoardToYDoc } from "./whiteboardFile.ts";
import { deleteWhiteboardItems } from "./whiteboardYjs.ts";
import { sameValue } from "./yjsEntries.ts";

/**
 * What one agent run changed on a whiteboard, and taking just that back. A
 * run's changes of an item are kept as steps, in order: each holds the
 * fields as the run found them and as it left them. A new change goes into
 * an earlier step where it found what that step left, and is a step of its
 * own where someone else changed the item in between. Taking back walks the
 * steps from last to first and stops, for a field or the whole item, where
 * the board does not hold what the step left.
 *
 * Whoever else writes the same value the run had left makes it theirs, so
 * the records of all other runs hear of every change of a private board
 * ({@link studioBoardRunChangesBeside}). A Space's board has a record for
 * each call instead (`spaceBoardAgents.ts`).
 */

type Fields = Readonly<Record<string, unknown>>;

interface Step {
  readonly kind: "added" | "changed" | "deleted";
  /** The fields as they were; a field that was not there is left out. All of them for "deleted". */
  readonly before: Fields;
  /** The fields as the run left them. All of them for "added", but any someone else made theirs. */
  readonly after: Fields;
  /** Of an item the run added: someone else wrote on it, so it is no longer the run's to remove. */
  readonly isShared?: true;
  /** Of an arrow's ends that came loose since: what each was joined to. */
  readonly loose?: Fields;
  /** Of a save just made: the arrow's ends that came loose only because their item was deleted. */
  readonly loosened?: ReadonlyArray<string>;
}

interface Steps {
  /** What follows a "deleted" is about an item someone brought back; before an "added" someone deleted it. */
  readonly steps: ReadonlyArray<Step>;
  /** Something the run did is someone else's by now, and stays when it is taken back. */
  readonly stays: boolean;
}

interface ItemChanges extends Steps {
  readonly id: string;
  readonly type: string;
}

export interface StudioBoardRunChanges {
  readonly version: 1;
  readonly items: ReadonlyArray<ItemChanges>;
  /** The pictures of the deleted items: a save declares only those a board shows. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  /** Of the one field `title`. */
  readonly title: Steps | null;
}

export const emptyStudioBoardRunChanges: StudioBoardRunChanges = {
  version: 1,
  items: [],
  assets: [],
  title: null,
};

/** How many steps an item keeps. What an older one did then stays when the run is taken back. */
const maxSteps = 12;

/** Whether nothing the run did is left to keep or take back. */
export const isEmptyStudioBoardRun = ({ items, title }: StudioBoardRunChanges): boolean =>
  (title?.steps.length ?? 0) === 0 && items.every(({ steps }) => steps.length === 0);

/** The items the run changed that it did not leave deleted. */
export const studioBoardRunItemIds = ({ items }: StudioBoardRunChanges): ReadonlyArray<string> =>
  items.flatMap(({ id, steps }) => {
    const last = steps.at(-1);
    return last === undefined || last.kind === "deleted" ? [] : [id];
  });

const noSteps: Steps = { steps: [], stays: false };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fieldsOf = ({ id: _id, ...fields }: StudioBoardItem): Fields => fields;
const pickFields = (fields: Fields, names: ReadonlyArray<string>): Fields =>
  Object.fromEntries(
    names.flatMap((name) => (name in fields ? [[name, fields[name]] as const] : [])),
  );
const typeOf = (fields: Fields) => (typeof fields["type"] === "string" ? fields["type"] : "");

/** The board a change is about: what its file holds. */
export interface StudioBoardState {
  readonly title: string;
  readonly body: StudioBoardBody;
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
}

const namesIn = ({ before, after }: Step): ReadonlyArray<string> => [
  ...new Set([...Object.keys(before), ...Object.keys(after)]),
];
const hasField = ({ before, after }: Step, name: string) => name in before || name in after;

const withField = (fields: Fields, name: string, from: Fields): Fields => {
  const { [name]: _was, ...others } = fields;
  return name in from ? { ...others, [name]: from[name] } : others;
};
const withoutField = (fields: Fields, name: string): Fields => withField(fields, name, {});

/** What changed between two states of an item; `null` for nothing. */
const changeBetween = (was: Fields, is: Fields): Step | null => {
  const names = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter(
    (name) => !sameValue(was[name], is[name]),
  );
  return names.length === 0
    ? null
    : { kind: "changed", before: pickFields(was, names), after: pickFields(is, names) };
};

/**
 * Marks the arrow ends in `items` that are where the canvas leaves one as
 * its item is deleted. Any other place is where someone put it.
 */
const withLoosenedEnds = (
  items: ReadonlyArray<ItemChanges>,
  after: StudioBoardBody,
): ReadonlyArray<ItemChanges> => {
  const deleted = new Map(
    items.flatMap(({ id, steps: [step] }) => (step?.kind === "deleted" ? [[id, step.before]] : [])),
  );
  const cameLoose = new Map(
    items.flatMap(({ id, steps: [step] }) => {
      if (step?.kind !== "changed") return [];
      const names = ["from", "to"].filter(
        (name) =>
          deleted.has(targetOf(step.before[name]) ?? "") && targetOf(step.after[name]) === null,
      );
      return names.length === 0 ? [] : [[id, { step, names }] as const];
    }),
  );
  if (cameLoose.size === 0) return items;
  // The board just before the delete, as far as the save tells.
  const ydoc = studioBoardToYDoc({
    ...after,
    items: [
      ...after.items.map((item) => {
        const { step, names = [] } = cameLoose.get(item.id) ?? {};
        return step === undefined ? item : { ...item, ...pickFields(step.before, names) };
      }),
      ...[...deleted].map(([id, fields]) => ({ ...fields, id })),
    ],
  });
  deleteWhiteboardItems(ydoc, deleted.keys());
  const left = new Map(studioBoardFromYDoc(ydoc).items.map((item) => [item.id, item]));
  ydoc.destroy();
  return items.map((item) => {
    const loose = cameLoose.get(item.id);
    if (loose === undefined) return item;
    const { step, names } = loose;
    const loosened = names.filter((name) => sameValue(left.get(item.id)?.[name], step.after[name]));
    return loosened.length === 0 ? item : { ...item, steps: [{ ...step, loosened }] };
  });
};

/** The changes between two states of a board, each item's as one step. */
export const studioBoardRunChangesBetween = (
  before: StudioBoardState,
  after: StudioBoardState,
): StudioBoardRunChanges => {
  const old = new Map(before.body.items.map((item) => [item.id, item]));
  const items: Array<ItemChanges> = [];
  const add = (id: string, fields: Fields, step: Step) =>
    items.push({ id, type: typeOf(fields), steps: [step], stays: false });
  for (const item of after.body.items) {
    const was = old.get(item.id);
    old.delete(item.id);
    const fields = fieldsOf(item);
    if (was === undefined) {
      add(item.id, fields, { kind: "added", before: {}, after: fields });
    } else if (was !== item) {
      const change = changeBetween(fieldsOf(was), fields);
      if (change !== null) add(item.id, fields, change);
    }
  }
  for (const item of old.values()) {
    const fields = fieldsOf(item);
    add(item.id, fields, { kind: "deleted", before: fields, after: {} });
  }
  const kept = new Set(after.assets.map(({ assetId }) => assetId));
  const title = changeBetween({ title: before.title }, { title: after.title });
  return {
    version: 1,
    items: withLoosenedEnds(items, after.body),
    assets: before.assets.filter(({ assetId }) => !kept.has(assetId)),
    title: title === null ? null : { steps: [title], stays: false },
  };
};

/** Where in `steps` the field was last written since the item was last deleted; -1 for nowhere. */
const lastWriteOf = (steps: ReadonlyArray<Step>, name: string): number => {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind === "deleted") return -1;
    if (step.kind === "added" || hasField(step, name)) return index;
  }
  return -1;
};

const targetOf = (end: unknown): string | null => {
  const itemId = isRecord(end) ? end["itemId"] : null;
  return typeof itemId === "string" ? itemId : null;
};
const isEnd = (name: string) => name === "from" || name === "to";

/** `step` having left the field as `left` holds it; without the field when that is how it was. */
const leaving = (step: Step, name: string, left: Fields): Step => {
  const { loose: known = {}, ...others } = step;
  const isLoosened = isEnd(name) && name in left && targetOf(left[name]) === null;
  const loose = !isLoosened
    ? withoutField(known, name)
    : targetOf(step.after[name]) === null
      ? known
      : withField(known, name, step.after);
  const next = Object.keys(loose).length === 0 ? others : { ...others, loose };
  return step.kind === "changed" && sameValue(step.before[name], left[name])
    ? {
        ...next,
        before: withoutField(step.before, name),
        after: withoutField(step.after, name),
      }
    : { ...next, after: withField(step.after, name, left) };
};

const isNothing = (step: Step) => step.kind === "changed" && namesIn(step).length === 0;

/**
 * Whether an item is as the run added it, all but the fields someone else
 * wrote last (`closed`). Being stacked elsewhere since is no reason to keep it.
 */
const isAsAdded = (
  fields: Fields,
  { after, isShared }: Step,
  closed: ReadonlySet<string>,
): boolean =>
  isShared !== true &&
  [...closed].every((name) => name === "order") &&
  sameValue(withoutField(fields, "order"), withoutField(after, "order"));

const afterChange = ({ steps: known, stays }: Steps, next: Step): Steps => {
  const steps = [...known];
  const fresh: Array<string> = [];
  for (const name of namesIn(next)) {
    const index = lastWriteOf(steps, name);
    const step = steps[index];
    if (step !== undefined && sameValue(step.after[name], next.before[name])) {
      steps[index] = leaving(step, name, next.after);
    } else {
      fresh.push(name);
    }
  }
  const left = steps.filter((step) => !isNothing(step));
  if (fresh.length === 0) return { steps: left, stays };
  const before = pickFields(next.before, fresh);
  const after = pickFields(next.after, fresh);
  const last = left.at(-1);
  if (last?.kind === "changed" && !fresh.some((name) => hasField(last, name))) {
    left[left.length - 1] = {
      kind: "changed",
      before: { ...last.before, ...before },
      after: { ...last.after, ...after },
    };
  } else {
    left.push({ kind: "changed", before, after });
  }
  return { steps: left, stays };
};

/** What the run did to one item, with what it did next. */
const withStep = (known: Steps, next: Step): Steps => {
  const last = known.steps.at(-1);
  if (next.kind === "changed") return afterChange(known, next);
  if (next.kind === "added") {
    if (last?.kind !== "deleted") return { ...known, steps: [...known.steps, next] };
    const brought = { ...known, steps: known.steps.slice(0, -1) };
    const change = changeBetween(last.before, next.after);
    return change === null ? brought : afterChange(brought, change);
  }
  const life = lastIndexWhere(known.steps, ({ kind }) => kind !== "changed");
  const added = known.steps[life];
  if (added?.kind === "added") {
    // Its own item, and nobody else's by now: neither happened.
    const { fields } = undoSteps(next.before, { ...known, steps: known.steps.slice(life) });
    if (fields === null) return { ...known, steps: known.steps.slice(0, life) };
  }
  return { ...known, steps: [...known.steps, next] };
};

const mergeSteps = (known: Steps, next: Steps): Steps => {
  const { steps, stays } = next.steps.reduce(withStep, known);
  return steps.length > maxSteps
    ? { steps: steps.slice(-maxSteps), stays: true }
    : { steps, stays };
};

/** What a run changed in all, from what it had changed and what it changed now. */
export const mergeStudioBoardRunChanges = (
  first: StudioBoardRunChanges,
  next: StudioBoardRunChanges,
): StudioBoardRunChanges => {
  const items = new Map(first.items.map((item) => [item.id, item]));
  for (const change of next.items) {
    const merged = mergeSteps(items.get(change.id) ?? noSteps, change);
    if (merged.steps.length === 0 && !merged.stays) items.delete(change.id);
    else items.set(change.id, { ...change, ...merged });
  }
  const title = next.title === null ? first.title : mergeSteps(first.title ?? noSteps, next.title);
  const assets = new Map([...first.assets, ...next.assets].map((asset) => [asset.assetId, asset]));
  return {
    version: 1,
    items: [...items.values()],
    assets: [...assets.values()],
    title: title === null || (title.steps.length === 0 && !title.stays) ? null : title,
  };
};

/** `known` without a say in the field, which someone else made theirs. */
const withoutSay = ({ steps, stays }: Steps, name: string): Steps => {
  const life = lastIndexWhere(steps, ({ kind }) => kind !== "changed");
  return {
    steps: steps.map((each, at): Step => {
      if (at > life) return leaving(each, name, each.before);
      if (at < life || each.kind === "deleted") return each;
      const left = leaving(each, name, {});
      return name === "order" ? left : { ...left, isShared: true };
    }),
    stays: stays || steps[life]?.kind !== "added" || name !== "order",
  };
};

/**
 * What a run did to one item, once someone else made the change `by` to it.
 * `theirs` is all that other run did to it by then, `null` for a person.
 */
const stepsBeside = (
  known: Steps,
  by: Step,
  theirs: Steps | null,
  changeOf: (id: string | null) => Step | undefined,
): Steps => {
  const last = known.steps.at(-1);
  const isTheirs = (name: string) => {
    const step = theirs?.steps[lastWriteOf(theirs.steps, name)];
    return theirs === null || (step !== undefined && sameValue(step.after[name], by.after[name]));
  };
  const [first, ...more] = theirs?.steps ?? [by];
  const isAllTheirs =
    by.kind === "added"
      ? // What they had deleted themselves goes on where it was.
        first?.kind === "added" && more.length === 0 && sameValue(first.after, by.after)
      : theirs === null || theirs.steps.at(-1)?.kind === by.kind;
  if (by.kind === "deleted" && !isAllTheirs) {
    // The item they brought back is gone again, and with it what the run did to that one.
    const life = lastIndexWhere(known.steps, ({ kind }) => kind === "deleted");
    return { ...known, steps: known.steps.slice(0, life + 1) };
  }
  // The run had deleted it too, and someone brought it back in between.
  if (by.kind === "deleted" && last?.kind === "deleted") return noSteps;
  // A person deletes for good: whoever brings it back brings back their own.
  if (by.kind === "deleted" && theirs === null) return { steps: [], stays: true };
  if (by.kind === "added" && isAllTheirs) {
    return last === undefined || last.kind === "deleted" ? known : { steps: [], stays: true };
  }
  const isLoosened = (name: string) => by.loosened?.includes(name) === true;
  /** An end that came loose with its item, or was put back to it as both came back. */
  const isByItself = (name: string) => {
    if (!isTheirs(name)) return true;
    if (isLoosened(name)) return true;
    const loose = left.steps[lastWriteOf(left.steps, name)]?.loose?.[name];
    return (
      loose !== undefined &&
      sameValue(loose, by.after[name]) &&
      changeOf(targetOf(loose))?.kind === "added"
    );
  };
  let left = known;
  for (const name of by.kind === "deleted" ? ["from", "to"] : namesIn(by)) {
    const index = lastWriteOf(left.steps, name);
    const step = left.steps[index];
    if (step === undefined || !hasField(step, name)) continue;
    const isAsLeft = sameValue(step.after[name], by.before[name]);
    if (by.kind === "deleted") {
      // Told apart while it still can be: the arrow may come back with other ends.
      if (!isAsLeft) left = withoutSay(left, name);
    } else if (
      isEnd(name) &&
      (by.kind === "added" ? !isTheirs(name) : isAsLeft && isByItself(name))
    ) {
      const steps = [...left.steps];
      steps[index] = leaving(step, name, by.after);
      left = { ...left, steps };
    } else if (
      (isTheirs(name) || isLoosened(name)) &&
      sameValue(step.after[name], by.after[name])
    ) {
      left = withoutSay(left, name);
    }
  }
  return { ...left, steps: left.steps.filter((step) => !isNothing(step)) };
};

/**
 * What a run changed, once someone else made the changes `by` to the board
 * after it. `theirs` is all that another run changed by then, for what it
 * only put back as it had found it is not its own: nothing, for a Discard.
 * It is `null` for a person. An arrow's end that came loose because its
 * item was deleted, or was put back as that came back, is as the run left it.
 */
export const studioBoardRunChangesBeside = (
  known: StudioBoardRunChanges,
  by: StudioBoardRunChanges,
  theirs: StudioBoardRunChanges | null,
): StudioBoardRunChanges => {
  const changeOf = new Map(by.items.map(({ id, steps }) => [id, steps[0]]));
  const theirsOf = new Map(theirs?.items.map((item) => [item.id, item]));
  const changeTo = (id: string | null) => (id === null ? undefined : changeOf.get(id));
  const items = known.items.flatMap((item): ReadonlyArray<ItemChanges> => {
    const change = changeOf.get(item.id);
    if (change === undefined) return [item];
    const steps = theirs === null ? null : (theirsOf.get(item.id) ?? noSteps);
    const beside = stepsBeside(item, change, steps, changeTo);
    return beside.steps.length === 0 && !beside.stays ? [] : [{ ...item, ...beside }];
  });
  const renamed = by.title?.steps[0];
  const title =
    known.title === null || renamed === undefined
      ? known.title
      : stepsBeside(
          known.title,
          renamed,
          theirs === null ? null : (theirs.title ?? noSteps),
          changeTo,
        );
  return { ...known, items, title };
};

/** `fields` without what `step` changed. A field not as the step left it is `closed`: earlier steps leave it too. */
const undoChange = (
  fields: Fields,
  step: Step,
  closed: Set<string>,
): { readonly fields: Fields; readonly closedNow: ReadonlyArray<string> } => {
  let left = fields;
  const closedNow: Array<string> = [];
  for (const name of namesIn(step)) {
    if (closed.has(name)) continue;
    if (sameValue(left[name], step.after[name])) {
      left = withField(left, name, step.before);
    } else {
      closed.add(name);
      closedNow.push(name);
    }
  }
  return { fields: left, closedNow };
};

interface Undone {
  /** The item without what the run did to it; `null` for no item. */
  readonly fields: Fields | null;
  /** Whether something of that stayed. */
  readonly stays: boolean;
  /** The fields it stayed for: they are not as the run left them. */
  readonly held: ReadonlyArray<string>;
  /** Whether those are not as the run added the item with, whatever it wrote after. */
  readonly isSinceAdded: boolean;
}

interface StudioBoardUndoOptions<Edited> {
  readonly isWhole: boolean;
  /** The fields someone else wrote since the run did. */
  readonly edited: Edited;
}

const noNames: ReadonlySet<string> = new Set();

/**
 * An item without what the run did to it. With `isWhole`, one that has a
 * field the run changed and someone else changed since is left all as it is;
 * its place in the stack is no such field, unless the run changed only that.
 * So is one with a field of `edited` that taking back would change: someone
 * wrote that since, though it reads as the run left it.
 */
const undoSteps = (
  now: Fields | null,
  known: Steps,
  { isWhole = false, edited = noNames }: Partial<StudioBoardUndoOptions<ReadonlySet<string>>> = {},
): Undone => {
  let fields = now;
  let { stays } = known;
  let isSinceAdded = false;
  // One the run deleted comes back as it was then, with what others had made of it.
  let isBack = false;
  const isOnlyOrder = known.steps.every((step) => namesIn(step).every((name) => name === "order"));
  const counts = (name: string) => name !== "order" || isOnlyOrder;
  const whole = (names: ReadonlyArray<string>): Undone => ({
    fields: now,
    stays: true,
    held: [...new Set([...names, ...[...edited].filter(counts)])],
    isSinceAdded,
  });
  const held: Array<string> = [];
  const closed = new Set<string>();
  const undone = new Set<string>();
  for (const step of [...known.steps].reverse()) {
    if (step.kind === "deleted") {
      if (fields !== null) break;
      fields = step.before;
      isBack = true;
    } else if (fields === null) {
      break;
    } else if (step.kind === "added") {
      if (!isAsAdded(fields, step, closed)) {
        stays = true;
        isSinceAdded = true;
        const { after } = step;
        held.push(
          ...namesIn({ ...step, before: fields }).filter(
            (name) => name !== "order" && !sameValue(fields?.[name], after[name]),
          ),
        );
        break;
      }
      fields = null;
    } else {
      const found = fields;
      const { closedNow, ...left } = undoChange(found, step, closed);
      ({ fields } = left);
      // One that is as before the run is no longer the run's either way.
      const theirs = closedNow.filter(
        (name) => !isBack && !undone.has(name) && !sameValue(found[name], step.before[name]),
      );
      const kept = isWhole ? theirs.filter(counts) : theirs;
      if (isWhole && kept.length > 0) return whole(kept);
      stays ||= kept.length > 0;
      held.push(...kept);
      for (const name of namesIn(step)) undone.add(name);
    }
  }
  stays &&= fields !== null;
  if (!isWhole) return { fields, stays, held, isSinceAdded };
  if (now === null) return { fields, stays: false, held: [], isSinceAdded };
  const isWrittenOver = (name: string) => fields === null || !sameValue(fields[name], now[name]);
  if (stays || [...edited].some((name) => counts(name) && isWrittenOver(name))) return whole(held);
  if (fields !== null && edited.has("order")) fields = withField(fields, "order", now);
  return { fields, stays, held, isSinceAdded };
};

/** What became of one item as a run was taken back. */
export interface StudioBoardItemTakenBack {
  readonly id: string;
  /**
   * As it was before the run, gone again, still there as someone changed it,
   * or deleted by someone; `null` when there is nothing to say of it.
   */
  readonly outcome: "restored" | "removed" | "kept" | "gone" | null;
  /** Of a kept one: the fields someone changed since. */
  readonly held: ReadonlyArray<string>;
  /** Whether that was at any time since the run added the item, also before it wrote them again. */
  readonly isSinceAdded: boolean;
}

const outcomeOf = (
  { steps }: Steps,
  now: Fields | null,
  { fields, stays }: Undone,
): StudioBoardItemTakenBack["outcome"] => {
  if (stays) return "kept";
  // Someone may have put it back by hand.
  if (fields !== null) return now !== null && sameValue(fields, now) ? null : "restored";
  if (now !== null) return "removed";
  return steps.some(({ kind }) => kind === "added") ? null : "gone";
};

/**
 * `now` without what the run changed. An item it added goes, one it deleted
 * comes back, and a field it wrote is as before, unless anyone changed that
 * item or field since. `kept` counts the items where something stayed.
 */
export const takeBackStudioBoardRunChanges = (
  now: StudioBoardState,
  changes: StudioBoardRunChanges,
): { readonly state: StudioBoardState; readonly kept: number } => {
  const { state, items, keepsTitle } = undoStudioBoardRun(now, changes);
  const kept = items.filter(({ outcome }) => outcome === "kept").length;
  return { state, kept: kept + (keepsTitle ? 1 : 0) };
};

/**
 * {@link takeBackStudioBoardRunChanges}, with what became of each item. With
 * `isWhole` an item someone changed where the run had is not taken apart: it
 * stays as it is, with all the run did to it. `edited` holds the fields of
 * each item that someone wrote since, also where they read as the run left them.
 */
export const undoStudioBoardRun = (
  now: StudioBoardState,
  changes: StudioBoardRunChanges,
  {
    isWhole = false,
    edited,
  }: Partial<StudioBoardUndoOptions<ReadonlyMap<string, ReadonlySet<string>>>> = {},
): {
  readonly state: StudioBoardState;
  readonly items: ReadonlyArray<StudioBoardItemTakenBack>;
  readonly keepsTitle: boolean;
} => {
  const before = new Map(now.body.items.map((item) => [item.id, item]));
  const items = new Map(before);
  const added = new Set<string>();
  const written: Array<string> = [];
  const outcomes: Array<StudioBoardItemTakenBack> = [];
  const isLoosened = loosenedArrowsOf(changes);
  for (const change of changes.items) {
    const { id } = change;
    const item = before.get(id);
    const is = item === undefined ? null : fieldsOf(item);
    const undone = undoSteps(is, change, { isWhole, edited: edited?.get(id) ?? noNames });
    const { fields, held, isSinceAdded } = undone;
    const outcome = outcomeOf(change, is, undone);
    outcomes.push({
      id,
      outcome: outcome !== "kept" && isLoosened(change) ? null : outcome,
      held,
      isSinceAdded,
    });
    if (fields !== null) {
      items.set(id, { ...fields, id });
      written.push(id);
    } else if (item !== undefined) {
      added.add(id);
    }
  }
  for (const id of written) {
    // What an arrow pointed at may be gone for good by now.
    const item = items.get(id)!;
    const loose = ["from", "to"].flatMap((name): ReadonlyArray<readonly [string, unknown]> => {
      const end = item[name];
      const target = targetOf(end);
      if (!isRecord(end) || target === null || items.has(target)) return [];
      const { itemId: _gone, ...free } = end;
      const is = before.get(id)?.[name];
      return [[name, isRecord(is) && targetOf(is) === null ? is : free]];
    });
    if (loose.length > 0) items.set(id, { ...item, ...Object.fromEntries(loose), id });
  }
  let body: StudioBoardBody = {
    ...now.body,
    items: [...items.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  if (added.size > 0) {
    // As on the canvas: an arrow someone drew to one of them stays, its end where the item was.
    const ydoc: Y.Doc = studioBoardToYDoc(body);
    deleteWhiteboardItems(ydoc, added);
    body = studioBoardFromYDoc(ydoc);
    ydoc.destroy();
  }
  let { title } = now;
  let keepsTitle = false;
  if (changes.title !== null) {
    const { fields, stays } = undoSteps({ title }, changes.title);
    keepsTitle = stays;
    if (typeof fields?.["title"] === "string") title = fields["title"];
  }
  const assets = new Map([...changes.assets, ...now.assets].map((asset) => [asset.assetId, asset]));
  return { state: { title, body, assets: [...assets.values()] }, items: outcomes, keepsTitle };
};

const countedTypes: ReadonlySet<string> = new Set([
  "sticky",
  "text",
  "shape",
  "arrow",
  "pen",
  "picture",
  "frame",
  "card",
] satisfies ReadonlyArray<WhiteboardItemType>);
const isCountedType = (type: string): type is WhiteboardItemType => countedTypes.has(type);

/**
 * Whether the run did no more to an arrow than let go of an item it deleted:
 * that is part of the delete, and nothing to tell of the arrow.
 */
const loosenedArrowsOf = ({ items }: StudioBoardRunChanges) => {
  const deleted = new Set(
    items.flatMap(({ id, steps }) => (steps.at(-1)?.kind === "deleted" ? [id] : [])),
  );
  return ({ type, steps }: ItemChanges): boolean =>
    type === "arrow" &&
    steps.length > 0 &&
    steps.every(
      (step) =>
        step.kind === "changed" &&
        namesIn(step).every(
          (name) =>
            isEnd(name) &&
            targetOf(step.after[name]) === null &&
            deleted.has(targetOf(step.before[name]) ?? ""),
        ),
    );
};

const sizeOf = ({ box }: Fields) => (Array.isArray(box) ? (box as unknown[]).slice(2) : null);

/** Whether a change only put an item elsewhere, the same size and otherwise as it was. */
const isOnlyMoved = (step: Step): boolean =>
  namesIn(step).every(
    (name) =>
      name === "box" ||
      name === "order" ||
      (isEnd(name) && targetOf(step.before[name]) === targetOf(step.after[name])),
  ) && sameValue(sizeOf(step.before), sizeOf(step.after));

/** An item a run changed, with what it did to it all in all. */
interface Deed {
  readonly id: string;
  readonly type: string;
  readonly deed: "added" | "moved" | "changed" | "deleted";
}

export const studioBoardRunDeeds = (record: StudioBoardRunChanges): ReadonlyArray<Deed> => {
  const isLoosened = loosenedArrowsOf(record);
  return record.items.flatMap((item): ReadonlyArray<Deed> => {
    const { id, type, steps } = item;
    const last = steps.at(-1);
    if (last === undefined || isLoosened(item)) return [];
    if (last.kind !== "changed") return [{ id, type, deed: last.kind }];
    if (steps[lastIndexWhere(steps, ({ kind }) => kind !== "changed")]?.kind === "added") {
      return [{ id, type, deed: "added" }];
    }
    const changes = steps.filter(({ kind }) => kind === "changed");
    return [{ id, type, deed: changes.every(isOnlyMoved) ? "moved" : "changed" }];
  });
};

export const summarizeStudioBoardRunChanges = (
  record: StudioBoardRunChanges,
): StudioBoardRunSummary => {
  const summary = { added: {}, moved: {}, changed: {}, deleted: {} } as {
    readonly [Verb in "added" | "moved" | "changed" | "deleted"]: {
      -readonly [Kind in keyof StudioBoardItemCounts]: StudioBoardItemCounts[Kind];
    };
  };
  for (const { type, deed } of studioBoardRunDeeds(record)) {
    const counted = isCountedType(type) ? type : "item";
    summary[deed][counted] = (summary[deed][counted] ?? 0) + 1;
  }
  return { ...summary, renamed: (record.title?.steps.length ?? 0) > 0 };
};

/** A stored record, or `null` when it does not read as one: from a newer app, or broken. */
export const readStudioBoardRunChanges = (value: unknown): StudioBoardRunChanges | null => {
  if (!isRecord(value) || value["version"] !== 1) return null;
  const { items, assets, title } = value;
  const isStep = (each: unknown): each is Step =>
    isRecord(each) &&
    (each["kind"] === "added" || each["kind"] === "changed" || each["kind"] === "deleted") &&
    isRecord(each["before"]) &&
    isRecord(each["after"]) &&
    (each["isShared"] === undefined || each["isShared"] === true) &&
    (each["loose"] === undefined || isRecord(each["loose"]));
  const isSteps = (each: unknown): each is Steps =>
    isRecord(each) &&
    typeof each["stays"] === "boolean" &&
    Array.isArray(each["steps"]) &&
    each["steps"].every(isStep);
  const isItem = (each: unknown): each is ItemChanges =>
    isSteps(each) &&
    "id" in each &&
    isWhiteboardItemId(each.id) &&
    "type" in each &&
    typeof each.type === "string";
  const isAsset = (each: unknown): each is StudioDocumentAssetRef =>
    isRecord(each) &&
    typeof each["assetId"] === "string" &&
    typeof each["libraryFileId"] === "string";
  return Array.isArray(items) &&
    items.every(isItem) &&
    Array.isArray(assets) &&
    assets.every(isAsset) &&
    (title === null || isSteps(title))
    ? { version: 1, items, assets, title }
    : null;
};
