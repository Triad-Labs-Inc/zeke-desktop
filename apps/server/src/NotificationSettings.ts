import {
  type ChannelAccess,
  type Database,
  type SavedNotificationSettings,
  findNotificationSettings,
  saveNotificationSettings,
  setChannelNotify,
} from "@zeke/db";
import { WorkspaceActionNotAllowed, type WorkspacesUnavailable } from "@zeke/shared/Server";
import type { ChannelNotify, NotificationSettingsValues } from "@zeke/shared/notifySettings";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The answer to setting the notifications of a channel the person is not
 * in (they only see it because it is public, or they left it): only
 * someone in a channel has a setting there.
 */
const joinChannelToSetNotify = new WorkspaceActionNotAllowed({
  message: "Join this channel before you change its notifications.",
});

/**
 * Notification settings: the account's, for the routes in
 * `accountRoutes.ts` after sign-in, and a channel's own, for the channel
 * route after `Channels.accessTo`. `Server.ts` picks the implementation,
 * and tests provide their own. A failed query is logged only by its
 * category (`databaseFailures`).
 */
export class NotificationSettings extends Context.Service<
  NotificationSettings,
  {
    /** The person's account settings: the defaults when they never saved any. */
    readonly find: (
      userId: string,
    ) => Effect.Effect<NotificationSettingsValues, WorkspacesUnavailable>;

    /**
     * Saves the person's account settings whole, and answers what is
     * stored; `notifyReactions` left out keeps the value stored.
     */
    readonly save: (
      userId: string,
      values: SavedNotificationSettings,
    ) => Effect.Effect<NotificationSettingsValues, WorkspacesUnavailable>;

    /**
     * Sets the person's own setting in the channel, and answers the one
     * stored. Someone not in the channel gets 403 `WorkspaceActionNotAllowed`.
     */
    readonly setForChannel: (
      access: ChannelAccess,
      setting: ChannelNotify,
    ) => Effect.Effect<ChannelNotify, WorkspaceActionNotAllowed | WorkspacesUnavailable>;
  }
>()("@zeke/server/NotificationSettings") {
  /**
   * For a server without a database: every call answers 503. The routes
   * never get this far on such a server, since sign-in answers first.
   */
  static readonly unavailable = NotificationSettings.of({
    find: () => Effect.fail(workspacesUnavailable),
    save: () => Effect.fail(workspacesUnavailable),
    setForChannel: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return NotificationSettings.of({
      find: (userId) =>
        run(findNotificationSettings(userId)).pipe(Effect.catchTags(databaseFailures)),
      save: (userId, values) =>
        run(saveNotificationSettings(userId, values)).pipe(Effect.catchTags(databaseFailures)),
      setForChannel: (access, setting) =>
        run(setChannelNotify(access, setting)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToSetNotify),
          }),
        ),
    });
  };
}
