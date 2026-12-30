import * as Y from "yjs";
import { lastIndexWhere } from "./lastIndex.ts";
import { sameValue } from "./yjsEntries.ts";

/**
 * What an agent's calls did to the things a Space's deck or workbook is made
 * of (a slide, an object on it, a cell, a sheet), and taking that back one
 * thing at a time. Each call keeps, for each thing, the fields as it found
 * them and as it left them; nothing is joined until a run is shown or undone.
 *
 * Whether something is still the run's goes by who wrote it since, not only
 * by what it says: a teammate may have put the agent's words back on purpose.
 */

export type Fields = Readonly<Record<string, unknown>>;

/**
 * Which copies of the document wrote a value, those it replaced included, and
 * how far each had got: a Yjs client id and its clock, by turns.
 */
export type Wrote = ReadonlyArray<number>;

export interface RunStep {
  readonly kind: "added" | "changed" | "deleted";
  /** Of "changed" the changed fields as they were, one that was not there left out; of "deleted" all. */
  readonly before: Fields;
  /** Of "changed" the changed fields as they are now; of "added" all. */
  readonly after: Fields;
  /** Of something deleted for good with its Yjs types: who had written each field. */
  readonly wrote?: Readonly<Record<string, Wrote>>;
}

/** A step, with which of the run's calls it is of. */
export interface StepMade {
  readonly at: number;
  readonly step: RunStep;
}

/** The copies of the doc that agents and Undos wrote as, which are nobody's own edits. */
export interface SpaceAgentCopies {
  /** The run's own calls. */
  readonly own: ReadonlySet<number>;
  /** Runs that were taken back, and what took them back: all in all, those changed nothing. */
  readonly undone: ReadonlySet<number>;
}

/** Whose copies changed something since; `null` where that cannot be known. */
export type Editors = ReadonlySet<number> | null;

const noteWriters = (item: Y.Item, into: Map<number, number>): void => {
  const { client, clock } = item.id;
  into.set(client, Math.max(into.get(client) ?? 0, clock + item.length));
  if (!(item.content instanceof Y.ContentType)) return;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public way to the items of a type
  for (let next = item.content.type._start; next !== null; next = next.right) {
    noteWriters(next, into);
  }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- as above
  for (const entry of item.content.type._map.values()) noteWriters(entry, into);
};

const flat = (writers: ReadonlyMap<number, number>): Wrote => [...writers].flat();

/** Who wrote the entry `key` of `map`, also what it held before and lost. */
export const wroteEntry = (map: Y.Map<unknown> | undefined, key: string): Wrote => {
  const writers = new Map<number, number>();
  // To its left are the values it replaced, which someone else may have written.
  // oxlint-disable-next-line eslint/no-underscore-dangle -- as above
  for (let item = map?._map.get(key) ?? null; item !== null; item = item.left) {
    noteWriters(item, writers);
  }
  return flat(writers);
};

/** Who wrote any entry of `map`. */
export const wroteMap = (map: Y.Map<unknown> | undefined): Wrote => {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- as above
  return map === undefined ? [] : [...map._map.keys()].flatMap((key) => wroteEntry(map, key));
};

/** Who put `id` where it is in `order`. */
export const wrotePlace = (order: Y.Array<unknown> | undefined, id: string): Wrote => {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- as above
  for (let item = order?._start ?? null; item !== null; item = item.right) {
    if (item.deleted) continue;
    const index = item.content.getContent().indexOf(id);
    if (index >= 0) return [item.id.client, item.id.clock + index + 1];
  }
  return [];
};

/** Tells who but the run wrote something since one of its calls. */
export type EditorsSince = (wrote: Wrote, at: number) => Editors;

/**
 * `vectors` are the document's state vectors right after each call, `null`
 * where nobody knows it any more: then only the next one's tells.
 */
export const editorsSinceCalls =
  (
    vectors: ReadonlyArray<ReadonlyMap<number, number> | null>,
    { own }: SpaceAgentCopies,
  ): EditorsSince =>
  (wrote, at) => {
    const since = vectors.slice(at).find((vector) => vector !== null);
    if (since === undefined || since === null) return null;
    const editors = new Set<number>();
    for (let index = 0; index < wrote.length; index += 2) {
      const [client, clock] = [wrote[index]!, wrote[index + 1]!];
      if (!own.has(client) && clock > (since.get(client) ?? 0)) editors.add(client);
    }
    return editors;
  };

/** `editors` without the copies of runs that were undone, but where those are all there is. */
export const peopleOf = (editors: Editors, { undone }: SpaceAgentCopies): Editors => {
  if (editors === null) return null;
  const people = new Set([...editors].filter((client) => !undone.has(client)));
  return people.size > 0 ? people : editors;
};

/** Whether somebody's own edit is among `editors`. */
export const isByPeople = (editors: Editors, { undone }: SpaceAgentCopies): boolean =>
  editors !== null && [...editors].some((client) => !undone.has(client));

export const withField = (fields: Fields, name: string, from: Fields): Fields => {
  const { [name]: _was, ...others } = fields;
  return from[name] === undefined ? others : { ...others, [name]: from[name] };
};

const namesIn = (...all: ReadonlyArray<Fields>): ReadonlyArray<string> => [
  ...new Set(all.flatMap((fields) => Object.keys(fields))),
];

/** What changed between two states of a thing; `null` for nothing. */
export const changeBetween = (was: Fields, is: Fields): RunStep | null => {
  const names = namesIn(was, is).filter((name) => !sameValue(was[name], is[name]));
  const pick = (fields: Fields): Fields =>
    Object.fromEntries(
      names.flatMap((name) => (fields[name] === undefined ? [] : [[name, fields[name]]])),
    );
  return names.length === 0 ? null : { kind: "changed", before: pick(was), after: pick(is) };
};

export interface ThingTakenBack {
  /** The thing without what the run did to it; `null` for none. */
  readonly fields: Fields | null;
  /**
   * As it was before the run, gone again, still as someone changed it, or
   * deleted by someone; `null` when there is nothing to say of it.
   */
  readonly outcome: "restored" | "removed" | "kept" | "gone" | null;
  /** Whose edits it was kept for, one for each thing kept. */
  readonly editors: ReadonlyArray<Editors>;
  /** Whether the run had added it, and it stays as something of someone else's by now. */
  readonly isAddedKept: boolean;
  /** Whether anything of it is put back, also where something else is kept. */
  readonly isPutBack: boolean;
}

/**
 * One thing without what the run's steps, oldest first, did to it. They are
 * walked from the last to the first, and a field stops where it is not as the
 * step left it, or someone wrote it since that call. If that leaves
 * something of the run's in it the thing stays whole, as it is now, unless
 * its fields have nothing to do with each other (`isWhole`).
 */
export const takeBackThing = (
  now: Fields | null,
  made: ReadonlyArray<StepMade>,
  {
    wroteNow,
    editorsSince,
    copies,
    touchedSince = () => [],
    isWhole = true,
  }: {
    readonly isWhole?: boolean;
    /** Who wrote a field of the thing as it is. */
    readonly wroteNow: (name: string) => Wrote;
    readonly editorsSince: EditorsSince;
    readonly copies: SpaceAgentCopies;
    /**
     * Whose edits are in what a thing holds, since the call that added it;
     * empty for nobody's. `isBack` is of one the run had deleted after.
     */
    readonly touchedSince?: (at: number, isBack: boolean) => ReadonlyArray<Editors>;
  },
): ThingTakenBack => {
  let fields = now;
  let whole = now;
  let wrote = wroteNow;
  // One the run deleted comes back as it was then, with what others had made of it.
  let isBack = false;
  /** The fields that stopped, by the call they stopped at. */
  const stopped = new Map<string, number>();
  const undone = new Set<string>();
  /** The fields as the run first found them. */
  let found: Fields = {};
  for (const { at, step } of [...made].reverse()) {
    if (step.kind === "deleted") {
      // Someone brought it back: it is theirs.
      if (fields !== null) break;
      fields = step.before;
      whole = fields;
      isBack = true;
      wrote = (name) => step.wrote?.[name] ?? wroteNow(name);
      stopped.clear();
      undone.clear();
      found = {};
      continue;
    }
    if (fields === null) break;
    if (step.kind === "added") {
      const editors: Array<Editors> = [];
      for (const name of namesIn(fields, step.after)) {
        const since = editorsSince(wrote(name), at);
        if (isByPeople(since, copies) || !sameValue(fields[name], step.after[name])) {
          editors.push(peopleOf(since, copies));
        }
      }
      editors.push(...touchedSince(at, isBack));
      if (editors.length > 0) {
        return isBack
          ? { fields: whole, outcome: "restored", editors: [], isAddedKept: true, isPutBack: true }
          : { fields: whole, outcome: "kept", editors, isAddedKept: true, isPutBack: false };
      }
      fields = null;
      break;
    }
    for (const name of namesIn(step.before, step.after)) {
      found = withField(found, name, step.before);
      if (stopped.has(name)) continue;
      if (
        !sameValue(fields[name], step.after[name]) ||
        isByPeople(editorsSince(wrote(name), at), copies)
      ) {
        stopped.set(name, at);
      } else {
        fields = withField(fields, name, step.before);
        undone.add(name);
      }
    }
  }
  if (fields === null) {
    const isAdded = made.some(({ step }) => step.kind === "added");
    const outcome = now !== null ? "removed" : isAdded ? null : "gone";
    return { fields, outcome, editors: [], isAddedKept: false, isPutBack: false };
  }
  // One that is as before the run, or as someone had it before the run went over it, holds nothing back.
  const held = [...stopped].filter(
    ([name]) => !isBack && !undone.has(name) && !sameValue(whole?.[name], found[name]),
  );
  const isPutBack = now === null || !sameValue(fields, now);
  if (held.length > 0) {
    const editors = held.map(([name, at]) => peopleOf(editorsSince(wrote(name), at), copies));
    return {
      fields: isWhole ? whole : fields,
      outcome: "kept",
      editors,
      isAddedKept: false,
      isPutBack: !isWhole && isPutBack,
    };
  }
  const outcome = isPutBack ? "restored" : null;
  return { fields, outcome, editors: [], isAddedKept: false, isPutBack };
};

export interface Deed {
  readonly kind: "added" | "changed" | "deleted";
  /** The fields it changed or deleted, as the run first found them. */
  readonly before: Fields;
}

/** Whether nobody but the run wrote anything of what a step deleted. */
export const isOnlyOwn = ({ wrote = {} }: RunStep, own: ReadonlySet<number>): boolean =>
  Object.values(wrote).every((each) =>
    each.every((client, index) => index % 2 === 1 || own.has(client)),
  );

/**
 * What a run's steps did to a thing all in all, `null` for nothing: something
 * it put back itself, or added and deleted again. `own` are the run's copies.
 */
export const deedOf = (steps: ReadonlyArray<RunStep>, own: ReadonlySet<number>): Deed | null => {
  const last = steps.at(-1);
  if (last === undefined) return null;
  const start = lastIndexWhere(steps, ({ kind }) => kind !== "changed");
  if (last.kind === "deleted") {
    const isAdded = steps.some(({ kind }) => kind === "added");
    return isAdded && isOnlyOwn(last, own) ? null : { kind: "deleted", before: last.before };
  }
  if (steps[start]?.kind === "added") return { kind: "added", before: {} };
  // Each field's changes, joined where one found what the last had left.
  const changes = new Map<string, Array<{ before: unknown; after: unknown }>>();
  for (const { before, after } of steps.slice(start + 1)) {
    for (const name of namesIn(before, after)) {
      const known = changes.get(name) ?? [];
      changes.set(name, known);
      const previous = known.at(-1);
      if (previous !== undefined && sameValue(previous.after, before[name])) {
        previous.after = after[name];
      } else {
        known.push({ before: before[name], after: after[name] });
      }
    }
  }
  const changed = [...changes].flatMap(([name, each]) => {
    const first = each.find(({ before, after }) => !sameValue(before, after));
    return first === undefined ? [] : [[name, first.before] as const];
  });
  return changed.length === 0 ? null : { kind: "changed", before: Object.fromEntries(changed) };
};

/** `now` with each of `ids` after the nearest that stood before it in `before`, or else first. */
export const putBackIn = (
  now: ReadonlyArray<string>,
  ids: ReadonlySet<string>,
  before: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (ids.size === 0) return now;
  const known = new Set(before);
  const order = now.filter((id) => !ids.has(id) || !known.has(id));
  for (const [index, id] of before.entries()) {
    if (!ids.has(id)) continue;
    let place = 0;
    for (let at = index - 1; at >= 0; at -= 1) {
      const found = order.indexOf(before[at]!);
      if (found >= 0) {
        place = found + 1;
        break;
      }
    }
    order.splice(place, 0, id);
  }
  return order;
};

/** The order of a list before and after a call that changed it. */
export interface OrderChange {
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
}
