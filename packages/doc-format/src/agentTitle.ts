/** What agents do to the title of a prose doc or a whiteboard, which is no part of its Yjs document. */

/** What one call made of the title. */
export interface AgentTitleChange {
  readonly before: string;
  readonly after: string;
}

/**
 * Why an agent may not give the title `next`, or `null`. `seen` is the title
 * it last read, and `null` when it read none.
 */
export const agentTitleConflict = (
  title: string,
  next: string,
  seen: string | null,
  what: string,
): string | null =>
  seen === title || next === title
    ? null
    : `${seen === null ? "There is no record of you reading the title" : "The title changed since you read it"}. Now: ${JSON.stringify(title)}. Read the ${what} again, and if yours still makes sense, send it again.`;

/** Whether a run's calls, oldest first, gave another title than there was before them. */
export const isRenamedBy = (titles: ReadonlyArray<AgentTitleChange | null>): boolean =>
  titles.find((each) => each !== null)?.before !== titles.findLast((each) => each !== null)?.after;

/**
 * `title` without what a run's calls made of it. Under a title someone gave
 * since, no older one is taken back, also when it is one the run had given
 * on the way.
 */
export const takeBackTitle = (
  title: string,
  titles: ReadonlyArray<AgentTitleChange | null>,
): { readonly title: string; readonly keeps: boolean } => {
  let now = title;
  for (const each of titles.toReversed()) {
    if (each === null) continue;
    if (now !== each.after) return { title: now, keeps: true };
    now = each.before;
  }
  return { title: now, keeps: false };
};
