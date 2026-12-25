import type { QueuedRunEntry } from "./studioScheduler.ts";

/**
 * Which waiting Studio run gets the next free slot. The person's messages go
 * before runs an agent started, first come first served within each group.
 *
 * So an agent-started run cannot wait forever, the first one in line goes next
 * once `personRunsBeforeAgentRun` of the person's runs were started ahead of it.
 * Only the first in line is counted: counting all of them would let many agent
 * runs become due together and hold up the person.
 */
export const personRunsBeforeAgentRun = 3;

export interface QueuedRun {
  readonly entry: QueuedRunEntry;
  /** How many of the person's runs took a slot this one could have had. */
  timesPassed: number;
}

export const chatKeyOf = (run: { readonly scopeKey: string; readonly chatId: string }): string =>
  `${run.scopeKey}:${run.chatId}`;

/** Each chat's earliest run: a chat's own turns never swap places. */
export const firstOfEachChat = (queued: ReadonlyArray<QueuedRun>): ReadonlyArray<QueuedRun> => {
  const seen = new Set<string>();
  return queued.filter(({ entry }) => {
    const key = chatKeyOf(entry);
    const isFirst = !seen.has(key);
    seen.add(key);
    return isFirst;
  });
};

/**
 * Chooses among `startable`, which holds at most one run per chat. A chat where
 * the person's message waits behind an agent's run goes with the person's, since
 * that run has to finish before their message can start.
 */
export const chooseNextRun = (
  startable: ReadonlyArray<QueuedRun>,
  queued: ReadonlyArray<QueuedRun>,
): QueuedRun | undefined => {
  const personChats = new Set(
    queued.filter(({ entry }) => entry.isFromPerson).map(({ entry }) => chatKeyOf(entry)),
  );
  const firstPerson = startable.find(({ entry }) => personChats.has(chatKeyOf(entry)));
  const firstAgent = startable.find(({ entry }) => !personChats.has(chatKeyOf(entry)));
  if (firstPerson === undefined || firstAgent === undefined) {
    return firstPerson ?? firstAgent;
  }
  if (firstAgent.timesPassed >= personRunsBeforeAgentRun) {
    return firstAgent;
  }
  firstAgent.timesPassed += 1;
  return firstPerson;
};
