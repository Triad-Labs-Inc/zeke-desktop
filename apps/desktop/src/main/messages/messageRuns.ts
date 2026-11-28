/**
 * The one rule for keeping a channel's messages as a run with no gap: a
 * stretch of sequences from a first to a last with none missing. The
 * messages on screen (`addMessages` in `messageLists.ts`) and the local
 * cache (`cacheDatabase.ts`) each keep one run per channel, and both decide
 * with {@link joinRun} what a new stretch of messages does to it, so
 * neither can show messages from two places in the history as one.
 *
 * Sequences start at 1 and grow by one with each message, with no gaps
 * (the server gives them out under a lock; see `sendMessage` in
 * `packages/db/src/messages.ts`).
 */

/** The first and last sequence of a run, or of a stretch of messages. */
export interface SequenceSpan {
  readonly first: number;
  readonly last: number;
}

/**
 * What a stretch of messages does to a run:
 *
 * - `merge`: it overlaps the run or touches either end, so together they
 *   are still one run.
 * - `replace`: it is all newer, with a gap after the run, so it becomes the
 *   run, and the old one is dropped. The newest messages matter most, and
 *   the gap cannot be shown as if it were not there.
 * - `ignore`: it is all older, with a gap before the run, so it is left
 *   out.
 *
 * With no run yet, the stretch starts one (`replace`).
 */
export type RunChange = "merge" | "replace" | "ignore";

export const joinRun = (run: SequenceSpan | undefined, incoming: SequenceSpan): RunChange => {
  if (run === undefined || incoming.first > run.last + 1) {
    return "replace";
  }
  if (incoming.last < run.first - 1) {
    return "ignore";
  }
  return "merge";
};

/**
 * The span of `sequences` when they are a stretch with no gap, sorted and
 * each once; `undefined` for none, or for any other list. The cache keeps
 * only such stretches, so a list with a hole can never enter it.
 */
export const spanOfStretch = (sequences: ReadonlyArray<number>): SequenceSpan | undefined => {
  const first = sequences[0];
  if (first === undefined) {
    return undefined;
  }
  for (const [index, sequence] of sequences.entries()) {
    if (sequence !== first + index) {
      return undefined;
    }
  }
  return { first, last: first + sequences.length - 1 };
};
