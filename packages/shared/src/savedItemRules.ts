import { isUtcInstantText } from "./utcInstants.ts";

/**
 * "Save for later": the statuses, limits and reminder rules of a person's
 * saved messages, without Effect, so the desktop window and the mobile app
 * read them too. The Schemas are in `SavedItems.ts`.
 *
 * Saved items are a person's own: nobody else lists, counts, changes or
 * hears of them. A saved message the person can no longer read (they left
 * a private channel, it was deleted, or it is past what the channel keeps)
 * is left out of every list and count, and its reminder never fires.
 */

/** Where a saved item stands: still to do, put away, or done. */
export const savedItemStatuses = ["in_progress", "archived", "completed"] as const;

export type SavedItemStatus = (typeof savedItemStatuses)[number];

/** Whether `text` is one of {@link savedItemStatuses}. */
export const isSavedItemStatus = (text: string): text is SavedItemStatus =>
  (savedItemStatuses as ReadonlyArray<string>).includes(text);

/** The words of the statuses, as the lists show them. */
export const savedItemStatusLabels: Readonly<Record<SavedItemStatus, string>> = {
  in_progress: "In progress",
  archived: "Archived",
  completed: "Completed",
};

/** How many saved items one page holds when the request does not say. */
export const savedItemsPageSize = 30;

/** The most saved items one page may hold. */
export const savedItemsMaxLimit = 50;

/** How far ahead a reminder may be set, in days. */
export const savedReminderMaxFutureDays = 365;

/**
 * How far in the past a reminder may still be set, in milliseconds: a
 * "remind me in 1 minute" sent over a slow network arrives a little late,
 * and fires at the next sweep rather than being refused.
 */
export const savedReminderPastGraceMillis = 60_000;

/** Why a reminder time is refused; `undefined` when it is fine. */
export type SavedReminderProblem = "not-an-instant" | "in-the-past" | "too-far";

/**
 * Whether `remindAt` (ISO 8601 in UTC, `utcInstants.ts`' form) may be set
 * at `nowMs`: not before `nowMs` minus {@link savedReminderPastGraceMillis},
 * and at most {@link savedReminderMaxFutureDays} after it. The server checks
 * it with its own clock; the window uses it to grey out a choice.
 */
export const savedReminderProblemOf = (
  remindAt: string,
  nowMs: number,
): SavedReminderProblem | undefined => {
  if (!isUtcInstantText(remindAt)) {
    return "not-an-instant";
  }
  const at = Date.parse(remindAt);
  if (at < nowMs - savedReminderPastGraceMillis) {
    return "in-the-past";
  }
  if (at > nowMs + savedReminderMaxFutureDays * 24 * 60 * 60 * 1000) {
    return "too-far";
  }
  return undefined;
};

/** The refusal of each {@link SavedReminderProblem}, as the server answers it. */
export const savedReminderRefusals: Readonly<Record<SavedReminderProblem, string>> = {
  "not-an-instant": "Send the reminder as an ISO 8601 time in UTC, like 2026-12-07T09:00:00Z.",
  "in-the-past": "Pick a reminder time that has not passed.",
  "too-far": `Pick a reminder time within ${savedReminderMaxFutureDays} days.`,
};

/** The refusal of a saved item that is not the person's, or not readable now. */
export const savedItemNotFoundRefusal = "This saved item is not in your list.";
