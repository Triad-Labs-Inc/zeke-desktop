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
 * The rules themselves are the desktop app's (`notificationRules.ts`).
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
}

/** What an account without saved settings gets. */
export const defaultNotificationSettings: NotificationSettingsValues = {
  notifyAbout: "direct-and-mentions",
  showMessage: true,
  playSound: true,
  notifyReactions: true,
};

/** What a channel row starts with: the account's setting. */
export const defaultChannelNotify = "usual" satisfies ChannelNotify;

/** The words of the account's choices, as the settings dialog shows them. */
export const notifyAboutLabels: Readonly<Record<NotifyAbout, string>> = {
  all: "All new messages",
  "direct-and-mentions": "Direct messages and mentions",
  nothing: "Nothing",
};

/** The words of a channel's choices, as its "…" menu shows them. */
export const channelNotifyLabels: Readonly<Record<ChannelNotify, string>> = {
  usual: "My usual setting",
  all: "All new messages",
  mentions: "Mentions only",
  nothing: "Nothing (mute)",
};
