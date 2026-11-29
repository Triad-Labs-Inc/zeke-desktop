import { Schema } from "effect";
import { notificationSettingsFields } from "./NotificationSettings.ts";

/**
 * What the desktop window may know about each signed-in account's
 * notification settings (`src/main/notificationSettings` in the desktop
 * app keeps them): the settings shown, whether they came from the server,
 * and whether a save is out. Like the other views, it never carries a
 * session token.
 */

/**
 * Where an account's settings stand: `loading` before the server first
 * answered this run, `loaded` once it did, `unreachable` when the last
 * load failed (a load after one that answered keeps it `loaded`). Until
 * `loaded` the settings shown are the defaults, nothing notifies (the
 * defaults could notify for what the person turned off), and the window
 * offers no change, only Try again once it is `unreachable`: saving is a
 * whole object, which would overwrite what the server holds.
 */
export const NotificationSettingsStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type NotificationSettingsStatus = typeof NotificationSettingsStatus.Type;

/** One account's settings. */
export const NotificationSettingsAccountView = Schema.Struct({
  accountId: Schema.String,
  status: NotificationSettingsStatus,
  /** While a save is out, the settings being saved; else what the server holds. */
  ...notificationSettingsFields,
  /** Whether a save is out: the window offers no other change until it answers. */
  saving: Schema.Boolean,
  /** The last problem with this account's settings, as a plain sentence, or `null`. */
  notice: Schema.NullOr(Schema.String),
});

export type NotificationSettingsAccountView = typeof NotificationSettingsAccountView.Type;

/** Every signed-in account's settings, in no particular order. */
export const NotificationSettingsView = Schema.TaggedStruct("NotificationSettingsView", {
  accounts: Schema.Array(NotificationSettingsAccountView),
});

export type NotificationSettingsView = typeof NotificationSettingsView.Type;
export type NotificationSettingsViewEncoded = typeof NotificationSettingsView.Encoded;
