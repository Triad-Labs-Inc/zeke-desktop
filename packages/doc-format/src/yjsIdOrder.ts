import type * as Y from "yjs";

/** Ids kept in order in a Y.Array, as a deck's slides are: moving as few of them as it takes. */

/** Indexes into `values` of one longest strictly increasing run of them, in order. */
const longestIncreasing = (values: ReadonlyArray<number>): Array<number> => {
  // tails[k]: the index of the smallest last value of an increasing run of length k + 1.
  const tails: Array<number> = [];
  const previous: Array<number> = [];
  values.forEach((value, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = index;
  });
  const run: Array<number> = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) run.push(index);
  return run.reverse();
};

/** Those of the ids in both lists that {@link writeIdOrder} moves to get from one to the other. */
export const idsMovedBetween = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): ReadonlySet<string> => {
  const targetIndex = new Map(after.map((id, index) => [id, index]));
  const common = before.filter((id) => targetIndex.has(id));
  const stays = new Set(
    longestIncreasing(common.map((id) => targetIndex.get(id)!)).map((index) => common[index]!),
  );
  return new Set(common.filter((id) => !stays.has(id)));
};

const placeIn = (order: ReadonlyArray<string>): ReadonlyMap<string, number> =>
  new Map(order.map((id, index) => [id, index]));

/**
 * Those of `ids` that stand elsewhere among the others in `after` than in `before`. Of two that
 * changed places either may be the one that moved, so {@link idsMovedBetween} may name the other.
 */
export const idsPutElsewhere = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  ids: ReadonlySet<string>,
): ReadonlySet<string> => {
  const [was, is] = [placeIn(before), placeIn(after)];
  const others = before.filter((id) => is.has(id) && !ids.has(id));
  const isPastOthers = (id: string) =>
    ids.has(id) &&
    is.has(id) &&
    others.some((other) => was.get(other)! < was.get(id)! !== is.get(other)! < is.get(id)!);
  const past = before.filter(isPastOthers);
  const among = idsMovedBetween(
    before.filter((id) => !past.includes(id)),
    after,
  );
  return new Set([...past, ...among]);
};

/**
 * Makes `array` list exactly `target`, moving as few ids as it can: the
 * ids already in `target`'s order stay where they are, and every other one
 * is deleted and inserted where it goes. A slide moved by one person and
 * another moved by someone else at once both end where they were put.
 */
export const writeIdOrder = (array: Y.Array<unknown>, target: ReadonlyArray<string>) => {
  const current = array.toArray();
  const targetIndex = new Map(target.map((id, index) => [id, index]));
  // Each id's first place, in `current`'s order: later ones are deleted.
  const candidates: Array<{ readonly id: string; readonly position: number }> = [];
  const seen = new Set<string>();
  current.forEach((value, position) => {
    if (typeof value === "string" && targetIndex.has(value) && !seen.has(value)) {
      seen.add(value);
      candidates.push({ id: value, position });
    }
  });
  const kept = longestIncreasing(candidates.map(({ id }) => targetIndex.get(id)!)).map(
    (index) => candidates[index]!,
  );
  const stays = new Set(kept.map(({ position }) => position));
  for (let end = current.length; end > 0;) {
    if (stays.has(end - 1)) {
      end -= 1;
      continue;
    }
    let start = end - 1;
    while (start > 0 && !stays.has(start - 1)) start -= 1;
    array.delete(start, end - start);
    end = start;
  }
  const staying = new Set(kept.map(({ id }) => id));
  for (let index = 0; index < target.length;) {
    if (staying.has(target[index]!)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < target.length && !staying.has(target[end]!)) end += 1;
    array.insert(index, target.slice(index, end));
    index = end;
  }
};
