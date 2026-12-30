/**
 * The Worker's Cron Trigger expressions, kept free of service imports so
 * `Server.ts` can declare its schedules without loading `@zeke/db` or the
 * sweep runners during script startup.
 */

/** When the hourly sweeps run: every hour, at 23 minutes past. */
export const sweepSchedule = "23 * * * *";

/** When saved messages' reminders run: every minute. */
export const savedReminderSchedule = "* * * * *";
