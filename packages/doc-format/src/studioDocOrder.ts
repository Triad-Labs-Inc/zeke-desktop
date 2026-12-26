import type { StudioDocBlockChange, StudioDocChanges } from "./studioDocRunChanges.ts";

/**
 * The order of a doc's blocks with those that agents' runs deleted or moved
 * away still in it, so that any run can be taken back first and each block
 * still finds its place. A change says between which blocks of that moment one
 * was. So a neighbour that is gone by now went later, and its own place has to
 * be found before. No other record of what came first is needed.
 */

/** One block's spot, or an edge of the doc. */
export interface DocSpot {
  readonly id: string;
  /** It stood there when the order was read; the others are where a block was. */
  readonly isBlock: boolean;
  /** Higher for what went earlier; the same for what one call took away, and 0 for what is there. */
  readonly age: number;
  above: DocSpot | null;
  below: DocSpot | null;
}

export interface DocOrder {
  readonly top: DocSpot;
  readonly bottom: DocSpot;
  /** Where the block of just this id is, or was; `undefined` when nothing on record tells. */
  readonly spotOf: (id: string) => DocSpot | undefined;
  /** The same for a block that may have got another id from a change since. */
  readonly find: (id: string) => DocSpot | undefined;
}

/** Whether `spot`, whose block is gone, still had it when that of `other` went. */
export const stoodBy = (spot: DocSpot, other: DocSpot): boolean =>
  !spot.isBlock && spot.age < other.age;

export const isTakenAway = (
  change: StudioDocBlockChange,
): change is Extract<StudioDocBlockChange, { readonly kind: "removed" | "moved" }> =>
  change.kind === "removed" || change.kind === "moved";

/** The order of `blockIds`, the doc as it is, and of what `runs` took away, the calls of each oldest first. */
export const docOrderOf = (
  blockIds: ReadonlyArray<string>,
  runs: ReadonlyArray<ReadonlyArray<StudioDocChanges>>,
): DocOrder => {
  const top: DocSpot = { id: "", isBlock: true, age: 0, above: null, below: null };
  const bottom: DocSpot = { id: "", isBlock: true, age: 0, above: top, below: null };
  top.below = bottom;
  const spots = new Map<string, DocSpot>();
  const putBelow = (above: DocSpot, id: string, age: number): DocSpot => {
    const spot: DocSpot = { id, isBlock: age === 0, age, above, below: above.below };
    if (above.below !== null) above.below.above = spot;
    above.below = spot;
    spots.set(id, spot);
    return spot;
  };
  for (const id of blockIds) putBelow(bottom.above!, id, 0);

  /** The call that took a block away. */
  const takenBy = new Map<string, { readonly run: number; readonly call: number }>();
  const changedTo = new Map<string, string>();
  for (const [run, calls] of runs.entries()) {
    for (const [call, { blocks }] of calls.entries()) {
      for (const change of blocks) {
        if (isTakenAway(change)) takenBy.set(change.wasId, { run, call });
        else if (change.kind === "changed" && change.id !== change.wasId) {
          changedTo.set(change.wasId, change.id);
        }
      }
    }
  }

  const find = (id: string): DocSpot | undefined => {
    let now: string | undefined = id;
    for (let steps = 0; now !== undefined && steps <= changedTo.size; steps += 1) {
      const taken = takenBy.get(now);
      if (taken !== undefined) putBack(taken.run, taken.call);
      const spot = spots.get(now);
      if (spot !== undefined) return spot;
      now = changedTo.get(now);
    }
    return undefined;
  };

  /** Of each run, the oldest call whose blocks are in, or are just being put in. */
  const reached = runs.map((calls) => calls.length);
  let ages = 0;
  /** Puts in what a run's call and those after it took away. */
  const putBack = (run: number, call: number) => {
    while (reached[run]! > call) {
      reached[run]! -= 1;
      const taken = runs[run]![reached[run]!]!.blocks.filter(isTakenAway);
      // First whatever these stood next to, which went after them.
      const found = taken.map(({ place: { above, below } }) => ({
        over: above === null ? top : find(above),
        under: below === null ? bottom : find(below),
      }));
      ages += 1;
      /** Of what one call took from below the same block: the last, which the next then follows. */
      const lastBelow = new Map<string | null, DocSpot>();
      for (const [step, change] of taken.entries()) {
        const { above } = change.place;
        const { over, under } = found[step]!;
        const at =
          lastBelow.get(above) ??
          (over?.isBlock !== true && under?.isBlock === true ? under.above : over) ??
          under?.above;
        if (at === undefined || at === null) continue;
        lastBelow.set(above, spots.get(change.wasId) ?? putBelow(at, change.wasId, ages));
      }
    }
  };
  for (const run of runs.keys()) putBack(run, 0);
  return { top, bottom, spotOf: (id) => spots.get(id), find };
};
