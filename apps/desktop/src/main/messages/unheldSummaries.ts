import type { MessageViewEncoded } from "@zeke/shared";
import {
  isLateSummary,
  maxLateSummaries,
  type PlacedMessage,
  type RunChange,
  type Sequence,
} from "../cache/messageRuns.ts";
import {
  type DroppedMessages,
  holdsMessage,
  mergeSummaries,
  type ThreadSummaries,
  type ToldSummary,
} from "./messageViews.ts";

/**
 * The state's side of late summaries (the rule is at `isLateSummary` in
 * `messageRuns.ts`): the summaries replies told of parents the main list
 * does not hold (`ChannelMessages.unheldSummaries`), and what a stretch
 * takes from them. Plain values and pure functions, which `addMessages`
 * in `messageLists.ts` calls.
 */

/** The summaries kept for parents the main list does not hold, by the parent's id, oldest noted first. */
export type UnheldSummaries = ThreadSummaries;

/**
 * `summaries`, told by a stretch read when the channel's latest sequence
 * was `readSequence`, with the kept summary of each parent the stretch
 * carries (`messages`) merged forward when it is late (`isLateSummary`)
 * and its last reply is not known deleted (`dropped`). The very same map
 * when none is.
 */
export const withLateSummaries = (
  summaries: ThreadSummaries,
  unheld: UnheldSummaries,
  messages: ReadonlyArray<PlacedMessage>,
  readSequence: Sequence | undefined,
  dropped: DroppedMessages,
  accountId: string,
): ThreadSummaries => {
  if (unheld.size === 0 || readSequence === undefined) {
    return summaries;
  }
  let next: Map<string, ToldSummary> | undefined;
  for (const message of messages) {
    const kept = unheld.get(message.id);
    if (
      kept === undefined ||
      !isLateSummary(kept.summary.lastReplySequence, readSequence) ||
      dropped.has(kept.summary.lastReplySequence)
    ) {
      continue;
    }
    const told = (next ?? summaries).get(message.id)?.summary ?? null;
    const summary = mergeSummaries(told, kept.summary, accountId);
    if (summary !== null && summary !== told) {
      next ??= new Map(summaries);
      next.set(message.id, { parentPosition: message.position, summary });
    }
  }
  return next ?? summaries;
};

/**
 * The kept summaries after a stretch that joined the run as `change`,
 * told of `summaries` (by its own messages, before {@link withLateSummaries})
 * and brought `entered` (its main-list messages) into `messages`, the
 * main list after it: a run replaced forgets what it kept, as the cache's
 * rows go with it; each summary of a parent the list does not hold is
 * noted, merged forward ({@link mergeSummaries}) and moved to the end;
 * a parent that entered the list, or whose last reply is known deleted
 * (`dropped`), leaves; and the oldest noted go first past
 * `maxLateSummaries`. A parent enters the list only through a stretch,
 * so only the parents of `summaries` are looked up in `messages`. The
 * very same map when nothing changes.
 */
export const unheldAfter = (
  unheld: UnheldSummaries,
  stretch: {
    readonly change: RunChange;
    readonly summaries: ThreadSummaries;
    readonly entered: ReadonlyArray<MessageViewEncoded>;
    readonly messages: ReadonlyArray<MessageViewEncoded>;
    readonly dropped: DroppedMessages;
  },
  accountId: string,
): UnheldSummaries => {
  const { change, summaries, entered, messages, dropped } = stretch;
  const base: UnheldSummaries = change === "replace" ? new Map() : unheld;
  if (base.size === 0 && summaries.size === 0) {
    return base.size === unheld.size ? unheld : base;
  }
  let changed = base !== unheld;
  const next = new Map(base);
  for (const [parentId, told] of summaries) {
    if (holdsMessage(messages, parentId, told.parentPosition)) {
      continue;
    }
    const known = next.get(parentId);
    const summary = mergeSummaries(known?.summary ?? null, told.summary, accountId);
    if (summary !== null && summary !== known?.summary) {
      // Deleted first, so the parent counts as noted last.
      next.delete(parentId);
      next.set(parentId, { parentPosition: told.parentPosition ?? known?.parentPosition, summary });
      changed = true;
    }
  }
  const joined = change === "merge" || change === "replace";
  for (const message of joined ? entered : []) {
    changed = next.delete(message.id) || changed;
  }
  for (const [parentId, kept] of next) {
    if (dropped.has(kept.summary.lastReplySequence)) {
      next.delete(parentId);
      changed = true;
    }
  }
  for (const parentId of next.keys()) {
    if (next.size <= maxLateSummaries) {
      break;
    }
    next.delete(parentId);
    changed = true;
  }
  return changed ? next : unheld;
};
