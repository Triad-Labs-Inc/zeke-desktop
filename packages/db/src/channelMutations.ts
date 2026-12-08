import { normalizeChannelDescription } from "@zeke/shared/channelNames";
import { archiveActionOf, canEditChannelDescription } from "@zeke/shared/workspacePermissions";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type ChannelListOptions, type ChannelOfMember, readChannel } from "./channelReads.ts";
import {
  type ChannelAccess,
  ChannelSyncedWithSlack,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { channels, slackLinks } from "./schema.ts";
import { type NotAWorkspaceMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Changes to one channel's details beyond its name: its description, and
 * whether it is archived. Each runs in one transaction that starts with
 * `lockChannel` (the actor's member row, then the channel row), asks the
 * rule in `@zeke/shared/workspacePermissions` with what it just read, and
 * answers the channel as the actor sees it after the change, with
 * `changed` saying whether anything moved, so a retry tells nobody twice.
 */

/** A change to a channel's details, and whether it moved anything. */
export interface ChannelDetailsChange {
  readonly channel: ChannelOfMember;
  readonly changed: boolean;
}

type ChannelDetailsFailure =
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError;

const thisChannel = (access: ChannelAccess) =>
  and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId));

/**
 * Sets the channel's description, saved trimmed and blank as none
 * (`normalizeChannelDescription`), if `canEditChannelDescription` allows
 * it: whoever runs the channel, "general" included, never an archived
 * one. The length and characters are the request Schema's to check
 * (`ChannelDescription`); the `channels` CHECK holds the length again.
 */
export const setChannelDescription = (
  access: ChannelAccess,
  description: string | null,
  options: ChannelListOptions = {},
): Effect.Effect<ChannelDetailsChange, ChannelDetailsFailure, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (
          !canEditChannelDescription({
            kind: channel.kind,
            actor,
            isArchived: channel.isArchived,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const saved = normalizeChannelDescription(description);
        const updated = yield* (
          tx
            .update(channels)
            // `updated_at` is stamped by the column's `$onUpdate`.
            .set({ description: saved })
            .where(and(thisChannel(access), sql`${channels.description} is distinct from ${saved}`))
            .returning({ id: channels.id })
            .pipe(Effect.mapError(toDatabaseError))
        );
        return {
          channel: yield* readChannel(tx, access.workspaceId, actor.userId, access.channelId, {
            ...options,
            includeSharedInvite: actor.role !== "guest",
          }),
          changed: updated.length > 0,
        };
      }),
    );
  }).pipe(Effect.withSpan("setChannelDescription"));

/**
 * Archives the channel (`archived`) or brings it back, if
 * `archiveActionOf` allows it from the state it is in now; never "general"
 * or a conversation. Postgres stamps `archived_at` by its own clock. Its
 * people stay in it and keep reading it; while archived it is read-only
 * (every write refuses it with `ChannelArchived` under the lock).
 *
 * A channel with an active Slack link is never archived
 * ({@link ChannelSyncedWithSlack}): Slack's messages would keep landing in
 * it. The link is read under the channel's lock, which a new link to an
 * existing channel takes first too (`lockForExistingLink`), so neither
 * slips past the other.
 *
 * Asking for the state it is already in succeeds and changes nothing, for
 * whoever could take it back, so a retry after a lost answer is harmless.
 */
export const setChannelArchived = (
  access: ChannelAccess,
  archived: boolean,
  options: ChannelListOptions = {},
): Effect.Effect<ChannelDetailsChange, ChannelDetailsFailure | ChannelSyncedWithSlack, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        const rule = {
          kind: channel.kind,
          actor,
          visibility: channel.visibility,
          isGeneral: channel.isGeneral,
          isArchived: channel.isArchived,
        };
        // Who may change it at all, before Slack's reason is worth reading.
        if (archiveActionOf({ ...rule, isSyncedWithSlack: false }) === null) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const changed = archived !== channel.isArchived;
        if (changed && archived) {
          const isSyncedWithSlack = yield* hasActiveSlackLink(tx, access);
          if (archiveActionOf({ ...rule, isSyncedWithSlack }) !== "archive") {
            return yield* new ChannelSyncedWithSlack();
          }
        }
        if (changed) {
          yield* tx
            .update(channels)
            .set({ archivedAt: archived ? sql`now()` : null })
            .where(
              and(
                thisChannel(access),
                archived ? isNull(channels.archivedAt) : isNotNull(channels.archivedAt),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return {
          channel: yield* readChannel(tx, access.workspaceId, actor.userId, access.channelId, {
            ...options,
            includeSharedInvite: actor.role !== "guest",
          }),
          changed,
        };
      }),
    );
  }).pipe(Effect.withSpan("setChannelArchived"));

/** Whether the channel has an active Slack link now; call it under the channel's lock. */
const hasActiveSlackLink = (tx: Transaction, access: ChannelAccess) =>
  tx
    .select({ id: slackLinks.id })
    .from(slackLinks)
    .where(
      and(
        eq(slackLinks.workspaceId, access.workspaceId),
        eq(slackLinks.channelId, access.channelId),
        eq(slackLinks.status, "active"),
      ),
    )
    .limit(1)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );
