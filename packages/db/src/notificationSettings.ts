import {
  type ChannelNotify,
  defaultNotificationSettings,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import { and, eq, exists, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { channelMembers, notificationSettings, workspaceMembers } from "./schema.ts";
import { activeMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Notification settings: the account's (`notification_settings`, one row
 * per person, for every workspace of theirs), and each channel's own
 * (`channel_members.notify`, per person and channel). What they decide is
 * `@zeke/shared/notificationRules`, shared by the desktop app and the
 * server's mobile pushes (`pushDevices.ts` reads them for those, after the
 * send); sending a message never reads them.
 *
 * The account's settings belong to the signed-in person, not to a
 * workspace, so they take the person's user id from the session, as
 * `listWorkspacesOf` does: nobody else's id ever reaches them.
 */

/** The columns every read answers; `pausedUntil` as a `Date`, see {@link valuesOf}. */
const settingsColumns = {
  notifyAbout: notificationSettings.notifyAbout,
  showMessage: notificationSettings.showMessage,
  playSound: notificationSettings.playSound,
  notifyReactions: notificationSettings.notifyReactions,
  pausedUntil: notificationSettings.pausedUntil,
};

type SettingsRow = Omit<NotificationSettingsValues, "pausedUntil"> & {
  readonly pausedUntil: Date | null;
};

/** A row as `NotificationSettingsValues`: the pause's end in ISO 8601, UTC. */
const valuesOf = (row: SettingsRow): NotificationSettingsValues => ({
  ...row,
  pausedUntil: row.pausedUntil === null ? null : row.pausedUntil.toISOString(),
});

/**
 * What a save takes: every setting, but `notifyReactions` and
 * `pausedUntil` may be left out (an app from before them), which keeps the
 * value stored, or the default for a new row. `pausedUntil` is an ISO 8601
 * time the server checked (`isUtcInstantText`), or `null` to end a pause.
 */
export type SavedNotificationSettings = Omit<
  NotificationSettingsValues,
  "notifyReactions" | "pausedUntil"
> & {
  readonly notifyReactions?: boolean | undefined;
  readonly pausedUntil?: string | null | undefined;
};

/** The person's account settings: the defaults when they never saved any. */
export const findNotificationSettings = (
  userId: string,
): Effect.Effect<NotificationSettingsValues, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select(settingsColumns)
      .from(notificationSettings)
      .where(eq(notificationSettings.userId, userId))
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? defaultNotificationSettings : valuesOf(row);
  }).pipe(Effect.withSpan("findNotificationSettings"));

/**
 * Saves the person's account settings whole, in one statement (an upsert
 * on their row), and answers what is stored after it. Two saves at once
 * from two computers both succeed; the later one stays. A save without
 * `notifyReactions` or `pausedUntil` (an app from before them) leaves that
 * column as it is, and a new row takes its default; a Worker from before
 * them wrote only the other columns too, so a rollback never resets them
 * either. `pausedUntil` must be `null` or an ISO 8601 time, which the
 * server checks first; another value is a defect here.
 */
export const saveNotificationSettings = (
  userId: string,
  values: SavedNotificationSettings,
): Effect.Effect<NotificationSettingsValues, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const saved = {
      notifyAbout: values.notifyAbout,
      showMessage: values.showMessage,
      playSound: values.playSound,
      ...(values.notifyReactions === undefined ? {} : { notifyReactions: values.notifyReactions }),
      ...(values.pausedUntil === undefined
        ? {}
        : { pausedUntil: values.pausedUntil === null ? null : new Date(values.pausedUntil) }),
    };
    if (saved.pausedUntil instanceof Date && Number.isNaN(saved.pausedUntil.getTime())) {
      return yield* Effect.die(new Error("A pause's end must be an ISO 8601 time."));
    }
    const [row] = yield* drizzle
      .insert(notificationSettings)
      .values({ userId, ...saved })
      .onConflictDoUpdate({
        target: notificationSettings.userId,
        set: { ...saved, updatedAt: sql`now()` },
      })
      .returning(settingsColumns)
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("An upsert returned no row."));
    }
    return valuesOf(row);
  }).pipe(Effect.withSpan("saveNotificationSettings"));

/**
 * Sets the person's own notification setting in the channel `access`
 * names, in one statement, and answers the setting stored.
 *
 * Only someone in the channel has one: someone who only sees a public
 * channel, or who left it, fails with {@link WorkspaceRoleNotAllowed}, the
 * tag every refused channel action uses. Like `markChannelRead`, the
 * statement re-checks that the person's member row is still active, so
 * someone removed, or a guest whose end date passed, since `access` was
 * read fails the same way, and it locks only the person's own
 * `channel_members` row.
 */
export const setChannelNotify = (
  access: ChannelAccess,
  setting: ChannelNotify,
): Effect.Effect<ChannelNotify, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!access.isInChannel) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const isStillMember = exists(
      drizzle
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, access.workspaceId),
            eq(workspaceMembers.userId, access.userId),
            activeMember,
          ),
        ),
    );
    const [row] = yield* drizzle
      .update(channelMembers)
      .set({ notify: setting })
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
          eq(channelMembers.userId, access.userId),
          isStillMember,
        ),
      )
      .returning({ notify: channelMembers.notify })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    return row.notify;
  }).pipe(Effect.withSpan("setChannelNotify"));
