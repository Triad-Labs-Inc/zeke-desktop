import { Effect } from "effect";
import { Push } from "./Push.ts";
import type { Rooms } from "./Rooms.ts";
import type { SavedItems } from "./SavedItems.ts";
import { tellSavedItemsChanged } from "./tellOwnRooms.ts";

/**
 * The saved messages' reminders, run every minute from their own Cron
 * Trigger (`Server.ts`), apart from the hourly sweeps.
 *
 * Each run claims at most {@link savedRemindersPerRun} due reminders by
 * Postgres' clock (`claimDueSavedReminders` in `@zeke/db`, which stamps
 * them in the same statement, so a reminder never fires twice, even with
 * two runs at once). For each one its owner may still read: their own
 * connections hear `SavedItemsChanged` with the reminded item and their
 * due count, and their phones get a push job (`saved_reminder`), whose
 * consumer reads everything again before it sends. A reminder its owner
 * can no longer read was claimed all the same and tells nobody.
 *
 * A run that leaves reminders due (more than its share) is followed by the
 * next minute's. A failure is logged as a fixed sentence and the next run
 * goes on: the claim is the only write, so nothing is half done. It logs
 * counts only, never an id.
 */

/** The cron of the reminders: every minute. */
export const savedReminderSchedule = "* * * * *";

/** How many reminders one run claims at most. */
export const savedRemindersPerRun = 50;

/** What one run did: counts only. */
export interface SavedReminderSweepCounts {
  /** Reminders claimed, deliverable or not. */
  readonly claimed: number;
  /** Reminders told and pushed. */
  readonly delivered: number;
  /** Whether claiming failed (logged); the next run tries again. */
  readonly failed: boolean;
}

/** One run over `savedItems`; the rooms and the push queue come from the caller. */
export const savedReminderSweep = (
  savedItems: SavedItems["Service"],
): Effect.Effect<SavedReminderSweepCounts, never, Rooms | Push> =>
  Effect.gen(function* () {
    const claimed = yield* savedItems.claimDue(savedRemindersPerRun).pipe(
      Effect.map((reminders) => ({ reminders, failed: false })),
      Effect.catchCause(() =>
        Effect.logWarning("Claiming due reminders failed; the next run tries again.").pipe(
          Effect.as({ reminders: [], failed: true }),
        ),
      ),
    );
    const push = yield* Push;
    let delivered = 0;
    let enqueueFailed = false;
    for (const reminder of claimed.reminders) {
      if (!reminder.deliverable) {
        continue;
      }
      const owner = { workspaceId: reminder.workspaceId, userId: reminder.userId };
      const queued = yield* push.savedReminder({
        ...owner,
        savedItemId: reminder.savedItemId,
        channelId: reminder.channelId,
        messageId: reminder.messageId,
        remindedAt: reminder.remindedAt,
      });
      if (!queued) {
        enqueueFailed = true;
        yield* savedItems
          .releaseClaim(reminder.savedItemId, reminder.remindedAt)
          .pipe(
            Effect.catchCause(() =>
              Effect.logWarning(
                "Releasing a failed reminder claim failed; the next run continues.",
              ),
            ),
          );
        continue;
      }
      yield* tellSavedItemsChanged(owner, reminder.dueCount, reminder.savedItemId);
      delivered += 1;
    }
    const counts: SavedReminderSweepCounts = {
      claimed: claimed.reminders.length,
      delivered,
      failed: claimed.failed || enqueueFailed,
    };
    if (counts.claimed > 0) {
      yield* Effect.logInfo("The saved reminders ran.").pipe(Effect.annotateLogs({ ...counts }));
    }
    return counts;
  });
