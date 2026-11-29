import { Schema } from "effect";
import { ChannelId, channelPath } from "./Channels.ts";
import { currentUserPath } from "./CurrentUser.ts";
import { channelNotifyValues, notifyAboutValues } from "./notifySettings.ts";

/**
 * The notification settings the server keeps: the account's, one for all
 * its workspaces and computers, and each channel's own, per person. The
 * values and their words are in `notifySettings.ts`; what they decide is
 * the desktop app's (`notificationRules.ts`).
 */

/** The account's "Notify me about". */
export const NotifyAbout = Schema.Literals(notifyAboutValues);

export type NotifyAbout = typeof NotifyAbout.Type;

/** A channel's own setting; `usual` defers to the account's. */
export const ChannelNotify = Schema.Literals(channelNotifyValues);

export type ChannelNotify = typeof ChannelNotify.Type;

/**
 * `GET` the signed-in person's notification settings (answers
 * {@link NotificationSettings}: the defaults when they never saved any),
 * and `PUT` them whole ({@link SaveNotificationSettingsRequest}, with
 * `content-type: application/json`), answered with what was saved. They
 * belong to the account, not to a workspace. After a `PUT` the person's own
 * live connections hear `NotificationSettingsChanged`, so their other
 * computers read them again.
 */
export const notificationSettingsPath = `${currentUserPath}/notification-settings`;

/**
 * The fields of the account's settings, as the answer, the request and
 * the desktop window's view (`DesktopNotificationSettings.ts`) carry them.
 */
export const notificationSettingsFields = {
  notifyAbout: NotifyAbout,
  /** Off: a notification says only who wrote and where, never the text. */
  showMessage: Schema.Boolean,
  /** Off: a notification is silent. */
  playSound: Schema.Boolean,
};

/** The account's notification settings, as the server answers them. */
export const NotificationSettings = Schema.TaggedStruct(
  "NotificationSettings",
  notificationSettingsFields,
);

export type NotificationSettings = typeof NotificationSettings.Type;

/** The JSON body of `PUT /api/me/notification-settings`: every field. Other fields are ignored. */
export const SaveNotificationSettingsRequest = Schema.Struct(notificationSettingsFields);

export type SaveNotificationSettingsRequest = typeof SaveNotificationSettingsRequest.Type;

/**
 * `PUT` the person's own setting for one channel or conversation
 * ({@link SetChannelNotifyRequest}), answered with {@link ChannelNotifySaved}.
 * Only someone in the channel has one: someone viewing a public channel
 * they have not joined is refused (403 `WorkspaceActionNotAllowed`). The
 * person's own live connections then hear `ChannelNotifyChanged`.
 */
export const channelNotifyPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/notification-setting`;

/** The JSON body of `PUT …/channels/<channelId>/notification-setting`. Other fields are ignored. */
export const SetChannelNotifyRequest = Schema.Struct({ setting: ChannelNotify });

export type SetChannelNotifyRequest = typeof SetChannelNotifyRequest.Type;

/** The answer to setting a channel's own setting: the setting now stored. */
export const ChannelNotifySaved = Schema.TaggedStruct("ChannelNotifySaved", {
  channelId: ChannelId,
  setting: ChannelNotify,
});

export type ChannelNotifySaved = typeof ChannelNotifySaved.Type;
