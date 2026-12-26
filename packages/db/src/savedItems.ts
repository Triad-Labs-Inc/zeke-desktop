import { docAccessRoles } from "@zeke/shared/docRules";
import { writtenSlackNamesOf } from "@zeke/shared/mentionClaims";
import {
  savedItemsMaxLimit,
  type SavedItemStatus,
  savedReminderMaxFutureDays,
  savedReminderPastGraceMillis,
} from "@zeke/shared/savedItemRules";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import {
  type MessageAuthorDetails,
  type SlackAuthorDetails,
  slackMentionPeopleOf,
  slackNamesOfRow,
} from "./messageRowParts.ts";
import { channelCutoffOf } from "./messageRetention.ts";
import { liveKeptMessage } from "./pinRows.ts";
import {
  channelMembers,
  channels,
  messages,
  savedItems,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import {
  exactTime,
  messageAuthorColumns,
  messageAuthorOf,
  type MessageAuthorRow,
  type PlaceDetails,
  placeColumns,
  placeOf,
  type PlaceRow,
} from "./threadRowParts.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * "Save for later" (`saved_items` in `schema.ts`; the statuses, limits and
 * reminder rules in `@zeke/shared/savedItemRules`).
 *
 * A saved item is its person's alone: every operation names the owner
 * from a `ChannelAccess` (saving a message) or a `WorkspaceMember` (the
 * list, a change), never from a request, and touches only their rows.
 *
 * Who sees what is decided inside each statement, from our own rows, by
 * {@link savedItemReach}: an item shows only while its owner is an active
 * member, may read its channel now (`readablePlace`'s rule: in it, or a
 * public channel and no guest), and its message is not deleted and not
 * past what the channel keeps by Postgres' clock. So someone taken out of a
 * private channel stops seeing that channel's items at once, in the list,
 * the counts and the reminders, and sees them again if added back; the
 * row itself is never deleted for it.
 *
 * Reminders fire by Postgres' clock alone ({@link claimDueSavedReminders}):
 * each claim stamps `reminded_at` in one statement with `FOR UPDATE SKIP
 * LOCKED`, so two sweeps never fire one twice, and an item its owner can
 * no longer read is stamped too (never retried) but never delivered.
 * Nothing here logs an id or any text.
 */

/**
 * The message to save is not one the person may read here: an unknown id,
 * an id that is not a uuid, another channel's message, a history line, or
 * one deleted or past what the channel keeps. One error for every case.
 */
export class SavedMessageNotFound extends Schema.TaggedError<
  SavedMessageNotFound,
  { readonly brand: unique symbol }
>()("SavedMessageNotFound", {}) {}

/**
 * The saved item is not the person's in this workspace, or its message is
 * one they can no longer read: one error for every case.
 */
export class SavedItemNotFound extends Schema.TaggedError<
  SavedItemNotFound,
  { readonly brand: unique symbol }
>()("SavedItemNotFound", {}) {}

/**
 * The reminder is refused by Postgres' clock: more than
 * `savedReminderPastGraceMillis` in the past, or more than
 * `savedReminderMaxFutureDays` ahead.
 */
export class SavedReminderRefused extends Schema.TaggedError<
  SavedReminderRefused,
  { readonly brand: unique symbol }
>()("SavedReminderRefused", { reason: Schema.Literals(["in-the-past", "too-far"]) }) {}

/** A doc card's event, as a saved card shows it. */
export interface SavedDocCardDetails {
  readonly docId: string;
  readonly title: string;
  readonly role: (typeof docAccessRoles)[number];
}

/** A saved item as its owner's list shows it. */
export interface SavedItemDetails extends PlaceDetails {
  readonly id: string;
  readonly workspaceId: string;
  readonly messageId: string;
  readonly status: SavedItemStatus;
  readonly remindAt: Date | null;
  readonly remindedAt: Date | null;
  /** `in_progress` with a reminder whose time has passed, by Postgres' clock. */
  readonly isDue: boolean;
  readonly savedAt: Date;
  readonly updatedAt: Date;
  readonly parentMessageId: string | null;
  readonly sequence: number;
  /** The message's text, each person only in Slack it names written by name. */
  readonly text: string;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly messageCreatedAt: Date;
  readonly replyCount: number;
  readonly fileCount: number;
  readonly docShared: SavedDocCardDetails | null;
}

/** How many items the owner can see, by status, and how many `in_progress` ones are due. */
export interface SavedItemCountsDetails {
  readonly inProgress: number;
  readonly archived: number;
  readonly completed: number;
  readonly due: number;
}

/**
 * Where a page continues: its last item's reminder key (`infinity` for
 * none, or for statuses other than `in_progress`), its last change
 * exactly as Postgres stored it, and its id. Because due reminders always
 * precede upcoming ones by timestamp alone (`remind_at <= now()` < `remind_at > now()`),
 * the order needs no time-dependent bucket and never skips rows as time passes.
 */
export interface SavedItemsCursor {
  readonly remindKey: string;
  readonly updatedAt: string;
  readonly id: string;
}

/** What {@link listSavedItems} is asked. */
export interface SavedItemsQuery {
  readonly status: SavedItemStatus;
  /** Only items with a reminder. */
  readonly remindersOnly: boolean;
  readonly limit: number;
  readonly cursor?: SavedItemsCursor | undefined;
}

/** A page of {@link listSavedItems}. */
export interface SavedItemsPage {
  readonly items: ReadonlyArray<SavedItemDetails>;
  readonly counts: SavedItemCountsDetails;
  readonly nextCursor: SavedItemsCursor | null;
}

/** The owner's due and `in_progress` counts. */
export interface SavedItemsDue {
  readonly dueCount: number;
  readonly inProgressCount: number;
}

/** A saved item's owner: from a `ChannelAccess` or a `WorkspaceMember`, never a request. */
interface SavedItemOwner {
  readonly workspaceId: string;
  readonly userId: string;
}

/** The aliases one {@link savedItemReach} reads under. */
interface ReachAliases {
  readonly item: string;
  readonly message: string;
  readonly place: string;
  readonly kept: string;
  readonly own: string;
  readonly member: string;
}

/**
 * What decides whether the `saved_items` row `aliases.item` shows to its
 * owner, as joins and a condition: its message (not deleted, kept), its
 * channel with what the workspace keeps, the owner's `channel_members` row
 * and their member row while active, and the rule of `readablePlace`. Every
 * join is by a primary or unique key. The aliases are constants of this
 * file, never input.
 */
export const savedItemReach = (aliases: ReachAliases) => {
  const item = sql.raw(aliases.item);
  const message = sql.raw(aliases.message);
  const place = sql.raw(aliases.place);
  const kept = sql.raw(aliases.kept);
  const own = sql.raw(aliases.own);
  const member = sql.raw(aliases.member);
  return {
    joins: sql`
      join ${messages} as ${message}
        on ${message}.id = ${item}.message_id and ${message}.channel_id = ${item}.channel_id
      join ${channels} as ${place}
        on ${place}.id = ${item}.channel_id and ${place}.workspace_id = ${item}.workspace_id
      join ${workspaces} as ${kept} on ${kept}.id = ${item}.workspace_id
      left join ${channelMembers} as ${own}
        on ${own}.channel_id = ${item}.channel_id and ${own}.user_id = ${item}.user_id
          and ${own}.workspace_id = ${item}.workspace_id
      left join lateral (
        select ${workspaceMembers.role} as role from ${workspaceMembers}
        where ${workspaceMembers.workspaceId} = ${item}.workspace_id
          and ${workspaceMembers.userId} = ${item}.user_id
          and ${activeMember}
      ) as ${member} on true`,
    readable: sql`(${member}.role is not null
      and ${liveKeptMessage(message, channelCutoffOf(sql`${place}.message_retention`, sql`${kept}.message_retention`))}
      and (${own}.user_id is not null
        or (${place}.kind = 'channel' and ${place}.visibility = 'public' and ${member}.role <> 'guest')))`,
  };
};

const listAliases: ReachAliases = {
  item: "item",
  message: "message",
  place: "reach_place",
  kept: "kept_by",
  own: "own",
  member: "owner_now",
};

const countAliases: ReachAliases = {
  item: "counted",
  message: "counted_message",
  place: "counted_place",
  kept: "counted_kept",
  own: "counted_own",
  member: "counted_owner",
};

/** Whether `item` is due now, by Postgres' clock. */
const isDueOf = (item: SQL) =>
  sql`(${item}.status = 'in_progress' and ${item}.remind_at is not null and ${item}.remind_at <= now())`;

/**
 * The owner's due and `in_progress` counts, as a lateral subquery
 * (`due_count`, `in_progress_count`) over `saved_items_list_idx`, by the
 * reach of every item. `workspaceId` and `userId` are SQL the outer
 * statement reads.
 */
export const savedDueCountsOf = (workspaceId: SQL, userId: SQL) => {
  const reach = savedItemReach(countAliases);
  return sql`(
    select count(*) filter (where ${isDueOf(sql`counted`)})::int as due_count,
      count(*)::int as in_progress_count
    from ${savedItems} as counted
    ${reach.joins}
    where counted.workspace_id = ${workspaceId}
      and counted.user_id = ${userId}
      and counted.status = 'in_progress'
      and ${reach.readable}
  )`;
};

/** What a page of saved items reads: a status's page, or one item by its id. */
type SavedItemsFilter =
  | { readonly kind: "page"; readonly query: SavedItemsQuery }
  | { readonly kind: "one"; readonly id: string };

/**
 * The statement of the list (and of one item, read back after a write),
 * exported for the plan test: the owner's items within reach (`reach`),
 * their counts, the page in the list's order one past the limit, and what
 * each item shows of its place and message. One row with no item when the
 * page is empty.
 */
export const savedItemsStatement = (owner: SavedItemOwner, filter: SavedItemsFilter) => {
  const reach = savedItemReach(listAliases);
  const inProgress = filter.kind === "page" ? filter.query.status === "in_progress" : false;
  const remindKey = inProgress
    ? sql`coalesce(reach.remind_at, 'infinity'::timestamptz)`
    : sql`'infinity'::timestamptz`;
  const cursorRemind = inProgress
    ? sql`case when page.remind_at is null then 'infinity' else ${exactTime(sql`page.remind_at`)} end`
    : sql`'infinity'`;
  const pageConditions: Array<SQL> = [];
  let limit = 1;
  if (filter.kind === "page") {
    pageConditions.push(sql`reach.status = ${filter.query.status}`);
    if (filter.query.remindersOnly) {
      pageConditions.push(sql`reach.remind_at is not null`);
    }
    limit = filter.query.limit + 1;
  } else {
    pageConditions.push(sql`reach.id = ${filter.id}::uuid`);
  }
  const cursor = filter.kind === "page" ? filter.query.cursor : undefined;
  const after =
    cursor === undefined
      ? sql`true`
      : sql`(ordered.remind_key > ${cursor.remindKey}::timestamptz
          or (ordered.remind_key = ${cursor.remindKey}::timestamptz
            and (ordered.updated_at, ordered.id) < (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)))`;
  return sql`with reach as (
    select item.id, item.status, item.remind_at, item.reminded_at, item.saved_at,
      item.updated_at, item.message_id, item.channel_id, ${isDueOf(sql`item`)} as is_due
    from ${savedItems} as item
    ${reach.joins}
    where item.workspace_id = ${owner.workspaceId}::uuid
      and item.user_id = ${owner.userId}
      and ${reach.readable}
  ), counts as (
    select count(*) filter (where reach.status = 'in_progress')::int as in_progress,
      count(*) filter (where reach.status = 'archived')::int as archived,
      count(*) filter (where reach.status = 'completed')::int as completed,
      count(*) filter (where reach.is_due)::int as due
    from reach
  ), page as (
    select ordered.* from (
      select reach.*, ${remindKey} as remind_key
      from reach
      where ${sql.join(pageConditions, sql` and `)}
    ) as ordered
    where ${after}
    order by ordered.remind_key, ordered.updated_at desc, ordered.id desc
    limit ${limit}
  )
  select counts.in_progress, counts.archived, counts.completed, counts.due,
    page.id as item_id, page.status, page.is_due,
    ${exactTime(sql`page.remind_at`)} as remind_at,
    ${exactTime(sql`page.reminded_at`)} as reminded_at,
    ${exactTime(sql`page.saved_at`)} as saved_at,
    ${exactTime(sql`page.updated_at`)} as updated_at,
    ${cursorRemind}
      as cursor_remind,
    page.message_id, ${placeColumns},
    message.parent_message_id, ${messageAuthorColumns(sql`message`)},
    message.text, message.kind, message.event,
    ${slackMentionPeopleOf(sql`message.mentions`, owner.workspaceId)} as slack_mention_people,
    message.reply_count, message.file_count
  from counts
  left join page on true
  left join ${messages} as message
    on message.id = page.message_id and message.channel_id = page.channel_id
  left join ${channels} as place
    on place.id = page.channel_id and place.workspace_id = ${owner.workspaceId}::uuid
  left join ${users} as author on author.id = message.author_user_id
  order by page.remind_key, page.updated_at desc, page.id desc`;
};

/** The counts every row of {@link savedItemsStatement} carries. */
interface CountsRow {
  readonly in_progress: number;
  readonly archived: number;
  readonly completed: number;
  readonly due: number;
}

/** The single row of an empty page: the counts alone. */
interface EmptyRow extends CountsRow {
  readonly item_id: null;
}

/** One item of the page, as the driver answers it. */
interface ItemRow extends CountsRow, PlaceRow, MessageAuthorRow {
  readonly item_id: string;
  readonly status: SavedItemStatus;
  readonly is_due: boolean;
  readonly remind_at: string | null;
  readonly reminded_at: string | null;
  readonly saved_at: string;
  readonly updated_at: string;
  readonly cursor_remind: string;
  readonly message_id: string;
  readonly parent_message_id: string | null;
  readonly text: string;
  readonly kind: string;
  readonly event: unknown;
  readonly slack_mention_people: unknown;
  readonly reply_count: number;
  readonly file_count: number;
}

type SavedItemsRow = EmptyRow | ItemRow;

const isItemRow = (row: SavedItemsRow): row is ItemRow => row.item_id !== null;

/** A doc card's stored event, as a saved item (and its Inbox reminder) shows it. */
export const decodeDocCard = Schema.decodeUnknownSync(
  Schema.Struct({
    docId: Schema.String,
    title: Schema.String,
    role: Schema.Literals(docAccessRoles),
  }),
);

const dateOrNull = (text: string | null) => (text === null ? null : new Date(text));

const toSavedItem = (owner: SavedItemOwner, row: ItemRow): SavedItemDetails => {
  const message = messageAuthorOf(row);
  return {
    id: row.item_id,
    workspaceId: owner.workspaceId,
    messageId: row.message_id,
    status: row.status,
    remindAt: dateOrNull(row.remind_at),
    remindedAt: dateOrNull(row.reminded_at),
    isDue: row.is_due,
    savedAt: new Date(row.saved_at),
    updatedAt: new Date(row.updated_at),
    ...placeOf(row),
    parentMessageId: row.parent_message_id,
    sequence: message.sequence,
    text: writtenSlackNamesOf(row.text, slackNamesOfRow(row.slack_mention_people)),
    author: message.author,
    slackAuthor: message.slackAuthor,
    messageCreatedAt: message.createdAt,
    replyCount: row.reply_count,
    fileCount: row.file_count,
    docShared: row.kind === "doc-shared" ? decodeDocCard(row.event) : null,
  };
};

const countsOf = (row: CountsRow | undefined): SavedItemCountsDetails => ({
  inProgress: row?.in_progress ?? 0,
  archived: row?.archived ?? 0,
  completed: row?.completed ?? 0,
  due: row?.due ?? 0,
});

const readRows = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  owner: SavedItemOwner,
  filter: SavedItemsFilter,
) =>
  db.execute<SavedItemsRow>(savedItemsStatement(owner, filter), "objects").pipe(
    Effect.mapError(toDatabaseError),
    Effect.map((rows): ReadonlyArray<SavedItemsRow> => [...rows]),
  );

/** Item `id` of `owner` as their list shows it, or {@link SavedItemNotFound}. */
const readOne = (
  db: Transaction | ReturnType<typeof drizzleOf>,
  owner: SavedItemOwner,
  id: string,
) =>
  Effect.gen(function* () {
    const [row] = (yield* readRows(db, owner, { kind: "one", id })).filter(isItemRow);
    if (row === undefined) {
      return yield* new SavedItemNotFound();
    }
    return toSavedItem(owner, row);
  });

/** Refuses `remindAt` by Postgres' clock: see {@link SavedReminderRefused}. */
const checkReminder = (tx: Transaction, remindAt: Date) =>
  Effect.gen(function* () {
    const at = remindAt.toISOString();
    const [row] = yield* tx
      .execute<{ readonly past: boolean; readonly far: boolean }>(
        sql`select ${at}::timestamptz < now() - ${sql.raw(`interval '${String(savedReminderPastGraceMillis)} milliseconds'`)} as past,
          ${at}::timestamptz > now() + ${sql.raw(`interval '${String(savedReminderMaxFutureDays)} days'`)} as far`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row?.past === true) {
      return yield* new SavedReminderRefused({ reason: "in-the-past" });
    }
    if (row?.far === true) {
      return yield* new SavedReminderRefused({ reason: "too-far" });
    }
    return undefined;
  });

/**
 * Saves message `messageId` of the channel `access` names for its person,
 * `in_progress`, with reminder `remindAt` (or none), in one transaction:
 * saving it again sets it back to `in_progress` with the new reminder, to
 * fire again, and keeps when it was first saved. Answers the item as their
 * list shows it.
 *
 * The message must be one they may read now: of this channel, a written
 * message or a doc card, not deleted, not past what the channel keeps
 * ({@link SavedMessageNotFound} otherwise); the reminder must pass
 * {@link SavedReminderRefused}'s checks, by Postgres' clock.
 */
export const saveMessage = (
  access: ChannelAccess,
  messageId: string,
  input: { readonly remindAt: Date | null },
): Effect.Effect<
  SavedItemDetails,
  SavedMessageNotFound | SavedReminderRefused | SavedItemNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId)) {
      return yield* new SavedMessageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (input.remindAt !== null) {
          yield* checkReminder(tx, input.remindAt);
        }
        const remindAt = input.remindAt === null ? null : input.remindAt.toISOString();
        const owner = { workspaceId: access.workspaceId, userId: access.userId };
        const [saved] = yield* tx
          .execute<{ readonly id: string }>(
            sql`with me as materialized (
              select ${workspaceMembers.role} as role from ${workspaceMembers}
              where ${workspaceMembers.workspaceId} = ${owner.workspaceId}::uuid
                and ${workspaceMembers.userId} = ${owner.userId}
                and ${activeMember}
            ), target as (
              select message.id as message_id, message.channel_id
              from me
              cross join ${messages} as message
              join ${channels} as place
                on place.id = message.channel_id and place.workspace_id = message.workspace_id
              join ${workspaces} as kept_by on kept_by.id = message.workspace_id
              left join ${channelMembers} as own
                on own.channel_id = place.id and own.user_id = ${owner.userId}
                  and own.workspace_id = place.workspace_id
              where message.workspace_id = ${owner.workspaceId}::uuid
                and message.channel_id = ${access.channelId}::uuid
                and message.id = ${messageId}::uuid
                and message.kind in ('text', 'doc-shared')
                and ${liveKeptMessage(sql`message`, channelCutoffOf(sql`place.message_retention`, sql`kept_by.message_retention`))}
                and (own.user_id is not null
                  or (place.kind = 'channel' and place.visibility = 'public' and me.role <> 'guest'))
            )
            insert into ${savedItems}
              (workspace_id, user_id, channel_id, message_id, status, remind_at, reminded_at)
            select ${owner.workspaceId}::uuid, ${owner.userId}, target.channel_id,
              target.message_id, 'in_progress', ${remindAt}::timestamptz, null
            from target
            on conflict (workspace_id, user_id, message_id) do update
              set status = 'in_progress', remind_at = excluded.remind_at,
                reminded_at = null, updated_at = now()
            returning id`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (saved === undefined) {
          return yield* new SavedMessageNotFound();
        }
        return yield* readOne(tx, owner, saved.id);
      }),
    );
  }).pipe(Effect.withSpan("saveMessage"));

/**
 * Unsaves message `messageId` for the person `access` names: deletes
 * their item of it, if any. Answers whether one was there.
 */
export const unsaveMessage = (
  access: ChannelAccess,
  messageId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(messageId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const removed = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`delete from ${savedItems}
          where workspace_id = ${access.workspaceId}::uuid
            and user_id = ${access.userId}
            and channel_id = ${access.channelId}::uuid
            and message_id = ${messageId}::uuid
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return removed.length > 0;
  }).pipe(Effect.withSpan("unsaveMessage"));

/**
 * Deletes item `savedItemId` of `member`: only their own, in their
 * workspace ({@link SavedItemNotFound} otherwise). Deleting takes no
 * reach: a person may always remove their own row.
 */
export const deleteSavedItem = (
  member: WorkspaceMember,
  savedItemId: string,
): Effect.Effect<void, SavedItemNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(savedItemId)) {
      return yield* new SavedItemNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const removed = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`delete from ${savedItems}
          where id = ${savedItemId}::uuid
            and workspace_id = ${member.workspaceId}::uuid
            and user_id = ${member.userId}
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (removed.length === 0) {
      return yield* new SavedItemNotFound();
    }
    return undefined;
  }).pipe(Effect.withSpan("deleteSavedItem"));

/** What {@link updateSavedItem} changes: a status, a reminder (`null` clears it), or both. */
export interface SavedItemPatch {
  readonly status?: SavedItemStatus | undefined;
  /** Left out: the reminder stays. `null`: cleared. */
  readonly remindAt?: Date | null | undefined;
}

/**
 * Changes item `savedItemId` of `member`, within reach
 * ({@link SavedItemNotFound} otherwise), and answers it. A reminder set or
 * cleared fires again (`reminded_at` back to null); moving back to
 * `in_progress` with a reminder still ahead fires it then too. A status
 * other than `in_progress` keeps the reminder, which fires only while
 * `in_progress`.
 */
export const updateSavedItem = (
  member: WorkspaceMember,
  savedItemId: string,
  patch: SavedItemPatch,
): Effect.Effect<
  SavedItemDetails,
  SavedItemNotFound | SavedReminderRefused | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(savedItemId)) {
      return yield* new SavedItemNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const owner = { workspaceId: member.workspaceId, userId: member.userId };
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const setsReminder = patch.remindAt !== undefined;
        if (patch.remindAt !== undefined && patch.remindAt !== null) {
          yield* checkReminder(tx, patch.remindAt);
        }
        const remindAt =
          patch.remindAt === undefined || patch.remindAt === null
            ? null
            : patch.remindAt.toISOString();
        const status = patch.status ?? null;
        const reach = savedItemReach(listAliases);
        const [updated] = yield* tx
          .execute<{ readonly id: string }>(
            sql`update ${savedItems} as changed set
                status = coalesce(${status}::text, changed.status),
                remind_at = case when ${setsReminder}::boolean
                  then ${remindAt}::timestamptz else changed.remind_at end,
                reminded_at = case
                  when ${setsReminder}::boolean then null
                  when ${status}::text = 'in_progress' and changed.status <> 'in_progress'
                    and changed.remind_at > now() then null
                  else changed.reminded_at end,
                updated_at = now()
              where changed.id = ${savedItemId}::uuid
                and changed.workspace_id = ${owner.workspaceId}::uuid
                and changed.user_id = ${owner.userId}
                and exists (
                  select 1 from ${savedItems} as item
                  ${reach.joins}
                  where item.id = changed.id and ${reach.readable}
                )
              returning changed.id`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (updated === undefined) {
          return yield* new SavedItemNotFound();
        }
        return yield* readOne(tx, owner, updated.id);
      }),
    );
  }).pipe(Effect.withSpan("updateSavedItem"));

/**
 * A page of at most `limit` of `member`'s saved items of one status, in
 * the list's order (`SavedItemsList` in `@zeke/shared`), after `cursor`
 * (the `nextCursor` of the page before) or from the first, with the counts
 * of all their items within reach. One statement.
 *
 * `limit` must be 1 to `savedItemsMaxLimit` and `cursor` whole
 * ({@link isSavedItemsCursor}), which the server checks first; another
 * value is a defect here.
 */
export const listSavedItems = (
  member: WorkspaceMember,
  query: SavedItemsQuery,
): Effect.Effect<SavedItemsPage, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > savedItemsMaxLimit ||
      (query.cursor !== undefined && !isSavedItemsCursor(query.cursor))
    ) {
      return yield* Effect.die(
        new Error(
          `A page of saved items takes a limit of 1 to ${savedItemsMaxLimit} and a cursor.`,
        ),
      );
    }
    const drizzle = drizzleOf(yield* Database);
    const owner = { workspaceId: member.workspaceId, userId: member.userId };
    const rows = yield* readRows(drizzle, owner, { kind: "page", query });
    const items = rows.filter(isItemRow);
    const hasMore = items.length > query.limit;
    const kept = hasMore ? items.slice(0, query.limit) : items;
    const last = kept.at(-1);
    return {
      items: kept.map((row) => toSavedItem(owner, row)),
      counts: countsOf(rows[0]),
      nextCursor:
        hasMore && last !== undefined
          ? {
              remindKey: last.cursor_remind,
              updatedAt: last.updated_at,
              id: last.item_id,
            }
          : null,
    };
  }).pipe(Effect.withSpan("listSavedItems"));

/** Whether `cursor` is of the form a page answers. */
export const isSavedItemsCursor = (cursor: SavedItemsCursor) =>
  (cursor.remindKey === "infinity" || isUtcInstantText(cursor.remindKey)) &&
  isUtcInstantText(cursor.updatedAt) &&
  uuidShape.test(cursor.id);

/**
 * How many of `member`'s `in_progress` items within reach are due now,
 * and how many there are: one statement, by {@link savedDueCountsOf}.
 */
export const countDueSavedItems = (
  member: WorkspaceMember,
): Effect.Effect<SavedItemsDue, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly due_count: number; readonly in_progress_count: number }>(
        sql`select counts.due_count, counts.in_progress_count
          from ${savedDueCountsOf(sql`${member.workspaceId}::uuid`, sql`${member.userId}`)} as counts`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return { dueCount: row?.due_count ?? 0, inProgressCount: row?.in_progress_count ?? 0 };
  }).pipe(Effect.withSpan("countDueSavedItems"));

/** A reminder {@link claimDueSavedReminders} claimed. */
export interface ClaimedSavedReminder {
  readonly savedItemId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly channelId: string;
  readonly messageId: string;
  /** Exact Postgres UTC instant stamped on `reminded_at` by this claim. */
  readonly remindedAt: string;
  /**
   * Whether its owner may still read it now (active, in reach): only then
   * is anyone told. A reminder that is not is claimed all the same, so it
   * is never tried again.
   */
  readonly deliverable: boolean;
  /** The owner's due count now, for a deliverable one; 0 otherwise. */
  readonly dueCount: number;
}

/**
 * Claims at most `limit` due reminders, soonest first, by Postgres' clock:
 * in one statement, every `in_progress` item whose `remind_at` has passed
 * and that has not fired is stamped `reminded_at = now()`, its rows locked
 * with `SKIP LOCKED` so a sweep running beside this one claims others, and
 * none fires twice. Each claimed reminder says whether its owner may still
 * read it ({@link ClaimedSavedReminder.deliverable}) and their due count.
 *
 * Exception to design decision 1: the reminder sweep acts for nobody, on
 * the ids of our own rows, and re-checks every one's reach here and again
 * at push delivery (`readPushRecipientForSavedReminder`).
 */
export const claimDueSavedReminders = (
  limit: number,
  scope: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<ReadonlyArray<ClaimedSavedReminder>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return yield* Effect.die(new Error("A reminder claim takes a positive limit."));
    }
    const onlyWorkspaces =
      scope.onlyWorkspaceIds === undefined
        ? sql``
        : scope.onlyWorkspaceIds.length === 0
          ? sql`and false`
          : sql`and due_item.workspace_id in (${sql.join(
              scope.onlyWorkspaceIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`;
    const reach = savedItemReach({ ...listAliases, item: "claimed" });
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly id: string;
        readonly workspace_id: string;
        readonly user_id: string;
        readonly channel_id: string;
        readonly message_id: string;
        readonly reminded_at: string;
        readonly deliverable: boolean;
        readonly due_count: number | null;
      }>(
        sql`with due as (
          select due_item.id from ${savedItems} as due_item
          where due_item.status = 'in_progress'
            and due_item.remind_at is not null
            and due_item.reminded_at is null
            and due_item.remind_at <= now()
            ${onlyWorkspaces}
          order by due_item.remind_at
          limit ${limit}
          for update skip locked
        ), claimed as (
          update ${savedItems} as stamped set reminded_at = now()
          from due
          where stamped.id = due.id
          returning stamped.id, stamped.workspace_id, stamped.user_id,
            stamped.channel_id, stamped.message_id, stamped.reminded_at
        )
        select claimed.id, claimed.workspace_id, claimed.user_id, claimed.channel_id,
          claimed.message_id, ${exactTime(sql`claimed.reminded_at`)} as reminded_at,
          coalesce(reached.ok, false) as deliverable,
          case when coalesce(reached.ok, false) then counts.due_count end as due_count
        from claimed
        left join lateral (
          select ${reach.readable} as ok
          from (select 1) as one
          ${reach.joins}
        ) as reached on true
        left join lateral ${savedDueCountsOf(sql`claimed.workspace_id`, sql`claimed.user_id`)}
          as counts on true
        order by claimed.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      savedItemId: row.id,
      workspaceId: row.workspace_id,
      userId: row.user_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      remindedAt: row.reminded_at,
      deliverable: row.deliverable,
      dueCount: row.due_count ?? 0,
    }));
  }).pipe(Effect.withSpan("claimDueSavedReminders"));

/**
 * Releases a claim when enqueueing its push job failed, only if `reminded_at`
 * still holds this exact claim's timestamp so a concurrent snooze or clear is
 * never overwritten. The next sweep tick retries it.
 */
export const releaseClaimedSavedReminder = (
  savedItemId: string,
  remindedAt: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(savedItemId) || !isUtcInstantText(remindedAt)) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`update ${savedItems}
          set reminded_at = null
          where id = ${savedItemId}::uuid
            and reminded_at = ${remindedAt}::timestamptz`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseClaimedSavedReminder"));
