/**
 * The values of the notification settings, and their words, without
 * Effect: the database's CHECK constraints (`@zeke/db`), the Schemas in
 * `NotificationSettings.ts` and the desktop window all read them from here.
 *
 * Two settings decide whether a message notifies:
 *
 * - the account's "Notify me about" ({@link NotifyAbout}), one for every
 *   workspace of the account, on every computer;
 * - a channel's own setting ({@link ChannelNotify}), per person and per
 *   channel or conversation, which wins over the account's in both
 *   directions; "usual" defers to the account's.
 *
 * The rules themselves are in `notificationRules.ts`, shared by the desktop
 * app's notifications and the server's mobile pushes.
 */

/** The account's "Notify me about": every new message, direct messages and mentions, or nothing. */
export const notifyAboutValues = ["all", "direct-and-mentions", "nothing"] as const;

export type NotifyAbout = (typeof notifyAboutValues)[number];

/** A channel's own setting: the account's, every new message, mentions only, or nothing (muted). */
export const channelNotifyValues = ["usual", "all", "mentions", "nothing"] as const;

export type ChannelNotify = (typeof channelNotifyValues)[number];

/**
 * Whether a channel's own setting mutes it: no notification, greyed in the
 * sidebar, and its mentions alone badged there, on the rail and on the
 * Dock.
 */
export const isMutedSetting = (setting: ChannelNotify) => setting === "nothing";

/** The account's settings, as the server stores them per account. */
export interface NotificationSettingsValues {
  readonly notifyAbout: NotifyAbout;
  /** Whether a notification shows the message's text, or only who wrote it and where. */
  readonly showMessage: boolean;
  /** Whether a notification plays the system's sound. */
  readonly playSound: boolean;
  /**
   * Whether the person hears of someone else's reaction to a message they
   * wrote ("Reactions to my messages"). Any notification at all still
   * needs "Notify me about" not to be "Nothing", and the channel not muted.
   */
  readonly notifyReactions: boolean;
  /**
   * "Pause notifications": until when no notification shows or sounds, on
   * any computer of the account, as an ISO 8601 time in UTC
   * (`isUtcInstantText` in `utcInstants.ts`), or `null` when not paused. A time that has
   * passed pauses nothing ({@link isNotificationsPaused}), so a pause ends
   * by itself with no save. Badges and unread counts are unchanged by it.
   */
  readonly pausedUntil: string | null;
}

/** What an account without saved settings gets. */
export const defaultNotificationSettings: NotificationSettingsValues = {
  notifyAbout: "direct-and-mentions",
  showMessage: true,
  playSound: true,
  notifyReactions: true,
  pausedUntil: null,
};

/**
 * Whether notifications are paused at `nowMs`: a pause is set and its end
 * is still ahead. Its end is not paused, so a pause ends by itself.
 */
export const isNotificationsPaused = (pausedUntil: string | null, nowMs: number): boolean => {
  if (pausedUntil === null) {
    return false;
  }
  const end = Date.parse(pausedUntil);
  return !Number.isNaN(end) && nowMs < end;
};

/** The pause's end while notifications are paused at `nowMs`, else `null` (none, or one that has ended). */
export const activePauseOf = (pausedUntil: string | null, nowMs: number): string | null =>
  isNotificationsPaused(pausedUntil, nowMs) ? pausedUntil : null;

/** The pauses the app offers: for 30 minutes, for an hour, or until tomorrow morning. */
export const pausePresetValues = ["30-minutes", "1-hour", "tomorrow"] as const;

export type PausePreset = (typeof pausePresetValues)[number];

/** The hour, local time, that "Until tomorrow" ends at. */
export const pauseTomorrowHour = 9;

/** The words of the pauses, as a menu shows them. */
export const pausePresetLabels: Readonly<Record<PausePreset, string>> = {
  "30-minutes": "For 30 minutes",
  "1-hour": "For 1 hour",
  tomorrow: "Until tomorrow",
};

/**
 * When a pause chosen at `nowMs` ends, as {@link NotificationSettingsValues}
 * holds it: 30 minutes or an hour later, or the next day at
 * {@link pauseTomorrowHour}:00 in the computer's own time zone.
 */
export const pausedUntilOf = (preset: PausePreset, nowMs: number): string => {
  if (preset === "30-minutes") {
    return new Date(nowMs + 30 * 60_000).toISOString();
  }
  if (preset === "1-hour") {
    return new Date(nowMs + 60 * 60_000).toISOString();
  }
  const end = new Date(nowMs);
  end.setDate(end.getDate() + 1);
  end.setHours(pauseTomorrowHour, 0, 0, 0);
  return end.toISOString();
};

/** What a channel row starts with: the account's setting. */
export const defaultChannelNotify = "usual" satisfies ChannelNotify;

/** The words of the account's choices, as the settings dialog shows them. */
export const notifyAboutLabels: Readonly<Record<NotifyAbout, string>> = {
  all: "All new messages",
  "direct-and-mentions": "Direct messages and mentions",
  nothing: "Nothing",
};

/** The words of a channel's choices, as its header's Notifications menu shows them. */
export const channelNotifyLabels: Readonly<Record<ChannelNotify, string>> = {
  usual: "My usual setting",
  all: "All new messages",
  mentions: "Mentions only",
  nothing: "Nothing (mute)",
};
