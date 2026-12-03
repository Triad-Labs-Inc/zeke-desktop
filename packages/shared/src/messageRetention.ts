/**
 * How long a workspace keeps its messages ("Keep messages", issue #154),
 * in a file with no Effect import, so the window reads the same choices
 * and words without bundling Effect. The routes and their Schemas are
 * `MessageRetentionRoutes.ts` (a name of its own: on a case-insensitive
 * disk `MessageRetention.ts` would be this file).
 *
 * A workspace keeps them {@link retentionForever} unless an owner or admin
 * chooses one of the other {@link retentionChoices}; a channel (kind
 * `channel`) follows its workspace, or its own choice from the same list,
 * `forever` included, set by an owner or admin. Conversations and notes
 * always follow the workspace. Each message goes by its own age, when it
 * was written (`created_at`; a message copied from Slack's history was
 * written at its Slack time), deleted for everyone as a delete does, with
 * its files and reactions; a thread's parent that still has replies shows
 * "This message was deleted." until its last reply goes. Messages go in the
 * server's hourly sweep, never at once, and only in Zeke: a channel synced
 * with Slack keeps everything in Slack.
 *
 * The server decides every cutoff by Postgres' clock, from the interval
 * `@zeke/db` maps each choice to (`messageRetention.ts` there);
 * {@link retentionCutoff} is the same rule in JavaScript, for words and
 * tests, never for deleting.
 *
 * The list is read strictly by installed apps (`RetentionChoice` in
 * `Workspaces.ts`): a choice added later needs a key of its own on the
 * wire, or older apps would refuse the whole answer.
 */

/** Kept until someone deletes them: the default. */
export const retentionForever = "forever";

/** The choices, in the order the picker lists them. */
export const retentionChoices = ["forever", "2y", "1y", "6m", "90d", "30d", "7d"] as const;

/** One of {@link retentionChoices}. */
export type RetentionChoice = (typeof retentionChoices)[number];

/** A choice that deletes something: every choice but {@link retentionForever}. */
export type RetentionPeriod = Exclude<RetentionChoice, typeof retentionForever>;

/** How each choice reads in the window. */
export const retentionWords: Readonly<Record<RetentionChoice, string>> = {
  forever: "Forever",
  "2y": "2 years",
  "1y": "1 year",
  "6m": "6 months",
  "90d": "90 days",
  "30d": "30 days",
  "7d": "7 days",
};

/** Whether `value` is one of {@link retentionChoices}. */
export const isRetentionChoice = (value: unknown): value is RetentionChoice =>
  typeof value === "string" && (retentionChoices as ReadonlyArray<string>).includes(value);

/**
 * What a channel keeps: its own choice when it has one (`null`: it follows
 * the workspace), else its workspace's. A conversation has no choice of
 * its own and passes `null`.
 */
export const effectiveRetention = (
  own: RetentionChoice | null,
  workspace: RetentionChoice,
): RetentionChoice => own ?? workspace;

/** Each period as a calendar step back: days, or whole months. */
const periodSteps: Readonly<
  Record<RetentionPeriod, { readonly days: number } | { readonly months: number }>
> = {
  "2y": { months: 24 },
  "1y": { months: 12 },
  "6m": { months: 6 },
  "90d": { days: 90 },
  "30d": { days: 30 },
  "7d": { days: 7 },
};

/**
 * The moment before which `choice` deletes messages, seen from `now`, or
 * `null` for {@link retentionForever}. Months and years step back on the
 * calendar in UTC (`setUTCMonth`). Near a month's end it can differ from
 * Postgres' `now() - interval` by a few days (six months before 31 August
 * is 3 March here, 29 February there): good for words only, since the
 * server decides by Postgres' clock alone.
 */
export const retentionCutoff = (choice: RetentionChoice, now: Date): Date | null => {
  if (choice === retentionForever) {
    return null;
  }
  const step = periodSteps[choice];
  const cutoff = new Date(now.getTime());
  if ("days" in step) {
    cutoff.setUTCDate(cutoff.getUTCDate() - step.days);
  } else {
    cutoff.setUTCMonth(cutoff.getUTCMonth() - step.months);
  }
  return cutoff;
};

/**
 * How many messages an estimate counts at most (`MessageRetentionEstimate`):
 * past it, the answer says "at least" (`capped`), so a shortening's
 * confirmation costs one bounded read however large the history.
 */
export const retentionEstimateCap = 100_000;
