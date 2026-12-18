/**
 * The calls to other services one hourly run of the sweeps may make
 * (`Server.ts`, `hourlySweeps.ts`), shared by the sweeps that make the most
 * of them: the message files sweep's store calls (`files/fileRemoval.ts`)
 * and the "Keep messages" sweep's store calls and room notices
 * (`messageRetentionSweep.ts`). A Cron Trigger is one Worker invocation,
 * and every call to R2 or a Durable Object counts toward its subrequest
 * limit (1,000 on the Workers Paid plan as recalled, not checked again
 * when this was written; it may be higher). Each of those sweeps has its
 * own cap too, and takes only what the run has left: the files sweep runs
 * first and takes at most `sweepStoreCalls`, so the retention sweep
 * always keeps at least the difference.
 *
 * The doc images sweep (`DocMedia.sweep`) takes its few store calls from
 * the same budget, between the two; the wipes of abandoned Space publishes'
 * rooms and the Spaces sweep's room notices (`abandonedPublishesSweep` and
 * `tellSweepSpacesPromoted` in `spacesSweep.ts`) take what is left after both. The other
 * sweeps (custom emoji, Slack, link previews) are bounded by their own
 * limits (their batches, time budgets and `revokesPerClaim`-like caps) and
 * are not counted here: they make few calls an hour beside these, and
 * threading a budget through Slack's reads would touch every one of them.
 * The 100 calls of the limit this leaves are theirs and the database
 * connections'.
 *
 * Plain mutable state, made afresh for each run ({@link makeSweepBudget}).
 */

/** The calls one run shares between the files sweep and the retention sweep. */
export const hourlyCallBudget = 900;

/** What a sweep reads and spends of its run's budget. */
export interface SweepBudget {
  /** The calls the run has left. */
  readonly left: () => number;
  /** Counts `calls` spent (never below 0 left). */
  readonly spend: (calls: number) => void;
}

/** A fresh budget of `calls`, for one run (or one sweep run alone, as tests do). */
export const makeSweepBudget = (calls: number): SweepBudget => {
  let left = calls;
  return {
    left: () => left,
    spend: (spent) => {
      left = Math.max(0, left - spent);
    },
  };
};
