import { maxPinnedMessagesPerChannel, pinnedMessagesMaxLimit } from "@zeke/shared/pinRules";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { canPinMessage, canUnpinMessage } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import { stampMessage } from "./channelRowLock.ts";
import { channelCutoffOf } from "./messageRetention.ts";
import {
  type ChannelMessage,
  checkCanRead,
  selectMessages,
  toChannelMessages,
} from "./messageRows.ts";
import { shownPinCountOf, liveKeptMessage } from "./pinRows.ts";
import { channels, messages, pinnedMessages, users, workspaces } from "./schema.ts";
import { exactTime } from "./threadRowParts.ts";
import { type NotAWorkspaceMember, uuidShape, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Pinned messages (`pinned_messages` in `schema.ts`; the limits and who may
 * pin in `@zeke/shared/pinRules` and `workspacePermissions`).
 *
 * - **Reading.** Whoever can read the channel (`ChannelAccess`, someone who
 *   only views a public channel and the readers of an archived one too)
 *   sees its pins, newest first, with who pinned each. A pin whose message
 *   is deleted, or past what the channel keeps by Postgres' clock, is
 *   never listed or counted (`pinRows.ts`), even before the sweep took it.
 * - **Pinning.** Whoever is in the channel or conversation, guests
 *   included, while it is not archived (`canPinMessage`); in a named
 *   channel the workspace's owners and admins may also unpin
 *   (`canUnpinMessage`). A history line or a Slack link's line is never
 *   pinned. At most `maxPinnedMessagesPerChannel` shown pins per channel.
 * - **Writes.** One transaction under `lockChannel` (the actor's member
 *   row, then the channel row: the lock order of every write to one
 *   channel), which reads the message, the pin and the count under the
 *   lock and only then writes. A pin or unpin that changes a row stamps the
 *   message's `change`, so every app's change catch-up reads it again with
 *   its `pinned` state; one that changes nothing stamps nothing.
 *
 * No history line is written: an app from before pins refuses a page with
 * an event it does not know (see `Message.docShared` in `@zeke/shared`), so
 * apps learn of pins from the stamped message and `PinsChanged`. Pins stay
 * in Zeke: nothing goes to Slack. Nothing here logs an id or any text.
 */

/**
 * The message is not a message of this channel that a pin shows: an
 * unknown id, an id that is not a uuid, another channel's message, or one
 * deleted or past what the channel keeps. One error for every case.
 */
export class PinMessageNotFound extends Schema.TaggedError<
  PinMessageNotFound,
  { readonly brand: unique symbol }
>()("PinMessageNotFound", {}) {}

/** The entry is a history line or a Slack link's line, which nobody pins. */
export class PinEntryNotPinnable extends Schema.TaggedError<
  PinEntryNotPinnable,
  { readonly brand: unique symbol }
>()("PinEntryNotPinnable", {}) {}

/** The channel already shows `maxPinnedMessagesPerChannel` pins. */
export class PinLimitExceeded extends Schema.TaggedError<
  PinLimitExceeded,
  { readonly brand: unique symbol }
>()("PinLimitExceeded", {}) {}

/** Who pinned a message, and when, by Postgres' clock. */
export interface PinDetails {
  /** `null` once their account is gone. */
  readonly pinnedByUserId: string | null;
  /** Their name now; `null` once their account is gone. */
  readonly pinnedByName: string | null;
  readonly pinnedAt: Date;
}

/** What a pin or an unpin answers. */
export interface PinChange {
  /** Whether the message is pinned now. */
  readonly pinned: boolean;
  /** How many pins the channel shows now. */
  readonly pinnedCount: number;
  /** The pin, while pinned. */
  readonly pin: PinDetails | null;
  /**
   * The change number the request gave the message, under the channel's
   * lock, or `null` when it changed nothing (already pinned, or not): the
   * room is told only then.
   */
  readonly change: number | null;
}

/** The kinds of entry a pin may name: a written message, or a doc card. */
const pinnableKinds: ReadonlyArray<string> = ["text", "doc-shared"];

/** The message, its pin and the channel's count, as read under the lock. */
interface PinFactsRow {
  readonly kind: string;
  readonly shown: boolean;
  readonly pinned_by_user_id: string | null;
  readonly pinned_by_name: string | null;
  readonly pinned_at: string | null;
  readonly pinned_count: number | string;
}

/**
 * The one read under the lock: the message (none when it is not of this
 * channel), whether a pin shows it, its pin with the pinner's name now,
 * and how many pins the channel shows.
 */
const pinFacts = (tx: Transaction, access: ChannelAccess, messageId: string) =>
  tx
    .execute<PinFactsRow>(
      sql`select message.kind,
        ${liveKeptMessage(
          sql`message`,
          channelCutoffOf(sql`place.message_retention`, sql`kept_by.message_retention`),
        )} as shown,
        pin.pinned_by_user_id, pinner.name as pinned_by_name,
        case when pin.message_id is null then null else ${exactTime(sql`pin.pinned_at`)} end as pinned_at,
        ${shownPinCountOf(sql`place.id`, sql`place.message_retention`, sql`kept_by.message_retention`)} as pinned_count
      from ${messages} as message
      join ${channels} as place
        on place.id = message.channel_id and place.workspace_id = message.workspace_id
      join ${workspaces} as kept_by on kept_by.id = message.workspace_id
      left join ${pinnedMessages} as pin
        on pin.channel_id = message.channel_id and pin.message_id = message.id
      left join ${users} as pinner on pinner.id = pin.pinned_by_user_id
      where message.workspace_id = ${access.workspaceId}::uuid
        and message.channel_id = ${access.channelId}::uuid
        and message.id = ${messageId}::uuid`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row),
    );

const pinOfRow = (row: PinFactsRow): PinDetails | null =>
  row.pinned_at === null
    ? null
    : {
        pinnedByUserId: row.pinned_by_user_id,
        pinnedByName: row.pinned_by_name,
        pinnedAt: new Date(row.pinned_at),
      };

/** The facts of a message a pin may name, or the refusal of one it may not. */
const pinnableFacts = (tx: Transaction, access: ChannelAccess, messageId: string) =>
  Effect.gen(function* () {
    const row = yield* pinFacts(tx, access, messageId);
    if (row === undefined || !row.shown) {
      return yield* new PinMessageNotFound();
    }
    if (!pinnableKinds.includes(row.kind)) {
      return yield* new PinEntryNotPinnable();
    }
    return { pin: pinOfRow(row), pinnedCount: Number(row.pinned_count) };
  });

/**
 * Pins message `messageId` in the channel `access` names, in one
 * transaction under `lockChannel`, and answers the pin. Already pinned,
 * it changes nothing and answers the pin as it is.
 *
 * Refusals, in this order: someone no longer in the workspace
 * ({@link NotAWorkspaceMember}) or who can no longer see the channel
 * ({@link NoChannelAccess}); someone not in it
 * ({@link WorkspaceRoleNotAllowed}: join first); an archived channel
 * ({@link ChannelArchived}); a message a pin does not show
 * ({@link PinMessageNotFound}); a history line ({@link PinEntryNotPinnable});
 * a channel at its limit ({@link PinLimitExceeded}).
 */
export const pinMessage = (
  access: ChannelAccess,
  messageId: string,
): Effect.Effect<
  PinChange,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelArchived
  | PinMessageNotFound
  | PinEntryNotPinnable
  | PinLimitExceeded
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId)) {
      return yield* new PinMessageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!actor.isInChannel) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!canPinMessage({ isInChannel: actor.isInChannel, isArchived: channel.isArchived })) {
          return yield* new ChannelArchived();
        }
        const facts = yield* pinnableFacts(tx, access, messageId);
        if (facts.pin !== null) {
          return { pinned: true, pinnedCount: facts.pinnedCount, pin: facts.pin, change: null };
        }
        if (facts.pinnedCount >= maxPinnedMessagesPerChannel) {
          return yield* new PinLimitExceeded();
        }
        // `clock_timestamp()`, the time under the lock, never the column's
        // `now()`, the transaction's start: pins sort by it, and one whose
        // transaction began first but took the lock second must not sort
        // before the pin that went first.
        const [inserted] = yield* tx
          .insert(pinnedMessages)
          .values({
            workspaceId: access.workspaceId,
            channelId: access.channelId,
            messageId,
            pinnedByUserId: actor.userId,
            pinnedAt: sql`clock_timestamp()`,
          })
          .returning({ pinnedAt: sql<string>`${exactTime(pinnedMessages.pinnedAt)}` })
          .pipe(Effect.mapError(toDatabaseError));
        const change = yield* stampMessage(tx, {
          workspaceId: access.workspaceId,
          channelId: access.channelId,
          messageId,
        });
        if (inserted === undefined || change === null) {
          return yield* Effect.die(new Error("A pin was lost inside its own transaction."));
        }
        return {
          pinned: true,
          pinnedCount: facts.pinnedCount + 1,
          pin: {
            pinnedByUserId: actor.userId,
            pinnedByName: actor.name,
            pinnedAt: new Date(inserted.pinnedAt),
          },
          change,
        };
      }),
    );
  }).pipe(Effect.withSpan("pinMessage"));

/**
 * Unpins message `messageId` in the channel `access` names, as
 * {@link pinMessage} pins it: not pinned, it changes nothing. Whoever is
 * in the channel may, and in a named channel the workspace's owners and
 * admins too (`canUnpinMessage`); the refusals are {@link pinMessage}'s,
 * but for the limit.
 */
export const unpinMessage = (
  access: ChannelAccess,
  messageId: string,
): Effect.Effect<
  PinChange,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ChannelArchived
  | PinMessageNotFound
  | PinEntryNotPinnable
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId)) {
      return yield* new PinMessageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        const asked = {
          isInChannel: actor.isInChannel,
          role: actor.role,
          kind: channel.kind,
        };
        if (!canUnpinMessage({ ...asked, isArchived: false })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!canUnpinMessage({ ...asked, isArchived: channel.isArchived })) {
          return yield* new ChannelArchived();
        }
        const facts = yield* pinnableFacts(tx, access, messageId);
        if (facts.pin === null) {
          return { pinned: false, pinnedCount: facts.pinnedCount, pin: null, change: null };
        }
        yield* tx
          .delete(pinnedMessages)
          .where(
            and(
              eq(pinnedMessages.channelId, access.channelId),
              eq(pinnedMessages.messageId, messageId),
              eq(pinnedMessages.workspaceId, access.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const change = yield* stampMessage(tx, {
          workspaceId: access.workspaceId,
          channelId: access.channelId,
          messageId,
        });
        return {
          pinned: false,
          pinnedCount: Math.max(0, facts.pinnedCount - 1),
          pin: null,
          change,
        };
      }),
    );
  }).pipe(Effect.withSpan("unpinMessage"));

/**
 * Where a page of pins continues: its last pin's time exactly as Postgres
 * stored it (to the microsecond, which a `Date` would cut) and its
 * message's id.
 */
export interface PinnedMessagesCursor {
  readonly pinnedAt: string;
  readonly messageId: string;
}

/** What {@link listPinnedMessages} is asked. */
export interface PinnedMessagesQuery {
  readonly limit: number;
  readonly cursor?: PinnedMessagesCursor | undefined;
}

/** One pinned message: the message as a page reads it for the person, and its pin. */
export interface PinnedMessageDetails {
  readonly message: ChannelMessage;
  readonly pin: PinDetails;
}

/** A page of {@link listPinnedMessages}. */
export interface PinnedMessagesPage {
  readonly items: ReadonlyArray<PinnedMessageDetails>;
  /** How many pins the channel shows now, whatever the page. */
  readonly totalCount: number;
  /** Where the next page starts; `null` on the last. */
  readonly nextCursor: PinnedMessagesCursor | null;
}

/** A page's pins as the statement answers them. */
interface PinPageRow {
  readonly message_id: string | null;
  readonly pinned_at: string | null;
  readonly pinned_by_user_id: string | null;
  readonly pinned_by_name: string | null;
  readonly total_count: number | string;
}

/**
 * The statement of {@link listPinnedMessages}, exported for the plan
 * test: the channel's shown pins after the cursor, newest first, one past
 * the limit, through `pinned_messages_channel_pinned_at_idx`, with each
 * pinner's name and the channel's count. One row with no pin when there is
 * none.
 */
export const pinnedMessagesStatement = (access: ChannelAccess, query: PinnedMessagesQuery) => {
  const cutoff = channelCutoffOf(sql`place.message_retention`, sql`kept_by.message_retention`);
  const after =
    query.cursor === undefined
      ? sql``
      : sql`and (listed.pinned_at, listed.message_id) < (${query.cursor.pinnedAt}::timestamptz, ${query.cursor.messageId}::uuid)`;
  return sql`select page.message_id, page.pinned_at, page.pinned_by_user_id,
      pinner.name as pinned_by_name,
      ${shownPinCountOf(sql`place.id`, sql`place.message_retention`, sql`kept_by.message_retention`)} as total_count
    from ${channels} as place
    join ${workspaces} as kept_by on kept_by.id = place.workspace_id
    left join lateral (
      select listed.message_id, ${exactTime(sql`listed.pinned_at`)} as pinned_at,
        listed.pinned_at as sort_at, listed.pinned_by_user_id
      from ${pinnedMessages} as listed
      join ${messages} as message
        on message.id = listed.message_id and message.channel_id = listed.channel_id
      where listed.channel_id = place.id
        and listed.workspace_id = place.workspace_id
        and ${liveKeptMessage(sql`message`, cutoff)}
        ${after}
      order by listed.pinned_at desc, listed.message_id desc
      limit ${query.limit + 1}
    ) as page on true
    left join ${users} as pinner on pinner.id = page.pinned_by_user_id
    where place.id = ${access.channelId}::uuid
      and place.workspace_id = ${access.workspaceId}::uuid
    order by page.sort_at desc, page.message_id desc`;
};

/**
 * A page of at most `limit` pins of the channel `access` names, newest pin
 * first, after `cursor` (the `nextCursor` of the page before) or from the
 * newest, each with its message as a page of the channel reads it for the
 * person (`selectMessages`, so a pinned card shows what a row shows).
 *
 * `limit` must be 1 to `pinnedMessagesMaxLimit` and `cursor` hold a time of
 * `isUtcInstantText`'s form and a uuid, which the server checks first;
 * another value is a defect here.
 */
export const listPinnedMessages = (
  access: ChannelAccess,
  query: PinnedMessagesQuery,
): Effect.Effect<PinnedMessagesPage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > pinnedMessagesMaxLimit ||
      (query.cursor !== undefined &&
        (!isUtcInstantText(query.cursor.pinnedAt) || !uuidShape.test(query.cursor.messageId)))
    ) {
      return yield* Effect.die(
        new Error(`A page of pins takes a limit of 1 to ${pinnedMessagesMaxLimit} and a cursor.`),
      );
    }
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<PinPageRow>(pinnedMessagesStatement(access, query), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    const pins = rows.flatMap((row) =>
      row.message_id === null || row.pinned_at === null
        ? []
        : [
            {
              messageId: row.message_id,
              pinnedAtText: row.pinned_at,
              pin: {
                pinnedByUserId: row.pinned_by_user_id,
                pinnedByName: row.pinned_by_name,
                pinnedAt: new Date(row.pinned_at),
              },
            },
          ],
    );
    const totalCount = Number(rows[0]?.total_count ?? 0);
    const hasMore = pins.length > query.limit;
    const kept = hasMore ? pins.slice(0, query.limit) : pins;
    if (kept.length === 0) {
      return { items: [], totalCount, nextCursor: null };
    }
    const messageRows = yield* selectMessages(
      drizzle,
      access,
      inArray(
        messages.id,
        kept.map((pinned) => pinned.messageId),
      ),
    ).pipe(Effect.mapError(toDatabaseError));
    const read = yield* toChannelMessages(drizzle, access, messageRows);
    const byId = new Map(read.map((message) => [message.id, message]));
    const last = kept.at(-1);
    return {
      items: kept.flatMap((pinned) => {
        const message = byId.get(pinned.messageId);
        // A message deleted between the two reads drops out of this page.
        return message === undefined || message.deletedAt !== null
          ? []
          : [{ message, pin: pinned.pin }];
      }),
      totalCount,
      nextCursor:
        hasMore && last !== undefined
          ? { pinnedAt: last.pinnedAtText, messageId: last.messageId }
          : null,
    };
  }).pipe(Effect.withSpan("listPinnedMessages"));
