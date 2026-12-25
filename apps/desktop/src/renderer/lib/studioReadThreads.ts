import type { StudioActivityItem } from "@zeke/shared";

/** What some steps of a turn did with other threads, for the lines that tell the person. */

export interface StudioReadThread {
  readonly chatId: string;
  /** What it was called then. */
  readonly title: string;
}

export interface StudioReadThreads {
  /** The ones it opened. */
  readonly read: ReadonlyArray<StudioReadThread>;
  /** The ones it went through in a list or a search, apart for each project or thread they are in. */
  readonly looked: ReadonlyArray<{
    readonly inside: string | null;
    readonly threads: ReadonlyArray<StudioReadThread>;
  }>;
  /** The ones whose questions it answered. */
  readonly answered: ReadonlyArray<StudioReadThread>;
  /** It only looked, and there was nothing. */
  readonly foundNone: boolean;
}

export const studioReadThreadsOf = (
  items: ReadonlyArray<StudioActivityItem>,
): StudioReadThreads | null => {
  const read = new Map<string, StudioReadThread>();
  const answered = new Map<string, StudioReadThread>();
  const looked = new Map<string | null, Map<string, StudioReadThread>>();
  let isAny = false;
  for (const { otherThreads } of items) {
    if (otherThreads === undefined) continue;
    isAny = true;
    const { how, threads, inside = null } = otherThreads;
    if (how === "looked" && threads.length > 0 && !looked.has(inside)) {
      looked.set(inside, new Map());
    }
    const seen = how === "read" ? read : how === "answered" ? answered : looked.get(inside);
    for (const thread of threads) seen?.set(thread.chatId, thread);
  }
  return isAny
    ? {
        read: [...read.values()],
        looked: [...looked].map(([inside, threads]) => ({
          inside,
          threads: [...threads.values()],
        })),
        answered: [...answered.values()],
        foundNone: read.size + answered.size + looked.size === 0,
      }
    : null;
};
