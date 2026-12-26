import { isEmptyDraftText, maxMessageDrafts } from "@zeke/shared/messageDraftRules";
import { and, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { ChannelAccess } from "./channels.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  onlyWorkspacesOf,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import {
  channelMembers,
  channels,
  isShownRow,
  messageDrafts,
  messages,
  slackLinks,
  type StoredDraftPick,
  workspaceMembers,
} from "./schema.ts";
import {
  exactTime,
  type PlaceDetails,
  placeColumns,
  placeOf,
  type PlaceRow,
} from "./threadRowParts.ts";
import {
  activeMember,
  lockActorAmong,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
} from "./workspaces.ts";

/**
 * A person's unsent drafts (`message_drafts` in `schema.ts`;
 * `MessageDrafts.ts` in `@zeke/shared` says what an app does with them).
 *
 * The last save to arrive wins, but a sent or deleted draft never comes
 * back. That holds without comparing any clock or counting requests: the
 * device that begins a draft gives it an id, every save and the send name
 * that id, and ending it ({@link endMessageDraft}, in the transaction that
 * inserts the message) leaves a row that says the id is over. Every write
 * here and every send first locks the person's member row, so a save either
 * commits before the end, which clears it, or runs after it and finds the
 * row, also when no save of that draft had arrived before. The row stays
 * {@link endedDraftKeptDays}, or until the person leaves the workspace.
 *
 * An id belongs to the box it was begun in: a save or a send of another box
 * that names it changes nothing.
 *
 * Locks, in the order in `workspaces.ts`: the member row, then the channel,
 * then drafts. Deleting a channel takes its drafts with it, so no write may
 * hold a draft while it waits for the channel, as an insert's foreign key does.
 *
 * A draft is its writer's alone: every operation names them from a
 * `ChannelAccess` or a `WorkspaceMember`. No other read in this package
 * touches the table, and nothing here logs an id or any text.
 */

/** The person may not write in this place now (see {@link writablePlace}). */
export class MessageDraftPlaceNotWritable extends Schema.TaggedError<
  MessageDraftPlaceNotWritable,
  { readonly brand: unique symbol }
>()("MessageDraftPlaceNotWritable", {}) {}

/** The draft was begun in another box, and is still there. */
export class MessageDraftInOtherBox extends Schema.TaggedError<
  MessageDraftInOtherBox,
  { readonly brand: unique symbol }
>()("MessageDraftInOtherBox", {}) {}

/** The person has `maxMessageDrafts` drafts already, and this box had none. */
export class MessageDraftLimitExceeded extends Schema.TaggedError<
  MessageDraftLimitExceeded,
  { readonly brand: unique symbol }
>()("MessageDraftLimitExceeded", {}) {}

/** Whose drafts: from a `ChannelAccess` or a `WorkspaceMember`, never a request. */
interface DraftOwner {
  readonly workspaceId: string;
  readonly userId: string;
}

/** A box of a channel. */
interface DraftBox {
  readonly channelId: string;
  /** The thread's parent, or `null` for the channel's own box. */
  readonly parentMessageId: string | null;
}

/** What {@link saveMessageDraft} keeps. */
export interface MessageDraftToSave extends Pick<DraftBox, "parentMessageId"> {
  readonly draftId: string;
  readonly text: string;
  readonly picked: ReadonlyArray<StoredDraftPick>;
}

/** One of the person's drafts, as their list shows it. */
export interface MessageDraftDetails extends PlaceDetails {
  readonly id: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<StoredDraftPick>;
  readonly updatedAt: Date;
}

/** How long the row of an ended draft stays to refuse a late save of it. */
export const endedDraftKeptDays = 30;

/** The most rows of each kind one {@link sweepMessageDrafts} removes. */
const draftsPerSweep = 2_000;

/**
 * Joins the place of a draft of `owner`: `place` (its channel), `own` (their
 * `channel_members` row, so nothing joins once they left) and the `messages`
 * row of its thread's parent, if any.
 */
const placeJoins = (owner: DraftOwner, channelId: SQL, parentMessageId: SQL) => sql`
  join ${channels} as place
    on place.id = ${channelId} and place.workspace_id = ${owner.workspaceId}::uuid
  join ${channelMembers} as own
    on own.channel_id = place.id and own.user_id = ${owner.userId}
      and own.workspace_id = place.workspace_id
  left join ${messages}
    on ${messages.id} = ${parentMessageId} and ${messages.channelId} = place.id`;

/**
 * Whether the person may send what a box of `place` holds, over
 * {@link placeJoins}: `sendMessage`'s checks (`canPostInChannel`,
 * `canPostInConversation` and `findReplyParent`) in one condition, so the
 * list and a save agree. A one-to-one is read from its people key, which
 * outlives a deleted account. Whether Slack would take it is left to the send.
 */
const writablePlace = (parentMessageId: SQL) => sql`(
  place.archived_at is null
  and (${parentMessageId} is null
    or (${messages.kind} = 'text' and ${messages.parentMessageId} is null and ${isShownRow}))
  and (place.kind = 'channel'
    or jsonb_array_length(place.people_key::jsonb) <> 2
    or exists (
      select 1 from ${slackLinks}
      where ${slackLinks.workspaceId} = place.workspace_id
        and ${slackLinks.channelId} = place.id
        and ${slackLinks.status} = 'active')
    or not exists (
      select 1 from jsonb_array_elements_text(place.people_key::jsonb) as person(id)
      where not starts_with(person.id, 'slack:')
        and not exists (
          select 1 from ${workspaceMembers}
          where ${workspaceMembers.workspaceId} = place.workspace_id
            and ${workspaceMembers.userId} = person.id
            and ${activeMember}))))`;

const ownedBy = (owner: DraftOwner) =>
  and(eq(messageDrafts.workspaceId, owner.workspaceId), eq(messageDrafts.userId, owner.userId));

const isInBox = (box: DraftBox) =>
  and(
    eq(messageDrafts.channelId, box.channelId),
    sql`${messageDrafts.parentMessageId} is not distinct from ${box.parentMessageId}::uuid`,
  );

/**
 * Keeps `draft` as the one draft of its box in the channel `access` names,
 * in place of whatever the box held, and answers when by Postgres' clock.
 * Answers `null`, keeping nothing, for a draft that was sent or deleted, and
 * for a text with nothing in it, which deletes the draft.
 *
 * A draft of another box fails with {@link MessageDraftInOtherBox}, a place
 * the person may not write in with {@link MessageDraftPlaceNotWritable}, and
 * one draft more than `maxMessageDrafts`, those not listed now among them,
 * with {@link MessageDraftLimitExceeded}. The ids must be uuids, which the
 * server checks first.
 */
export const saveMessageDraft = (
  access: ChannelAccess,
  draft: MessageDraftToSave,
): Effect.Effect<
  Date | null,
  | NotAWorkspaceMember
  | MessageDraftInOtherBox
  | MessageDraftPlaceNotWritable
  | MessageDraftLimitExceeded
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const box = { channelId: access.channelId, parentMessageId: draft.parentMessageId };
    const parent = sql`${draft.parentMessageId}::uuid`;
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActorAmong(tx, access.workspaceId, access.userId);
        const [known] = yield* tx
          .select({ endedAt: messageDrafts.endedAt, isHere: sql<boolean>`${isInBox(box)}` })
          .from(messageDrafts)
          .where(and(ownedBy(access), eq(messageDrafts.id, draft.draftId)))
          .pipe(Effect.mapError(toDatabaseError));
        if (known !== undefined && known.endedAt !== null) {
          return null;
        }
        if (known !== undefined && !known.isHere) {
          return yield* new MessageDraftInOtherBox();
        }
        if (isEmptyDraftText(draft.text)) {
          yield* endMessageDraft(tx, access, draft.draftId);
          return null;
        }
        const writable = yield* tx
          .execute(
            sql`select 1 from (select 1) as asked
              ${placeJoins(access, sql`${access.channelId}::uuid`, parent)}
              where ${writablePlace(parent)}
              for key share of place`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (writable.length === 0) {
          return yield* new MessageDraftPlaceNotWritable();
        }
        const replaced = yield* tx
          .delete(messageDrafts)
          .where(
            and(
              ownedBy(access),
              ne(messageDrafts.id, draft.draftId),
              isNull(messageDrafts.endedAt),
              isInBox(box),
            ),
          )
          .returning({ id: messageDrafts.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (known === undefined && replaced.length === 0) {
          const live = yield* tx
            .select({ id: messageDrafts.id })
            .from(messageDrafts)
            .where(and(ownedBy(access), isNull(messageDrafts.endedAt)))
            .limit(maxMessageDrafts)
            .pipe(Effect.mapError(toDatabaseError));
          if (live.length >= maxMessageDrafts) {
            return yield* new MessageDraftLimitExceeded();
          }
        }
        // Not `now()`, the transaction's start: it may have waited for the
        // lock, and a later save must read as later.
        const kept = {
          ...box,
          text: draft.text,
          picked: draft.picked,
          updatedAt: sql`clock_timestamp()`,
        };
        const [saved] = yield* tx
          .insert(messageDrafts)
          .values({
            workspaceId: access.workspaceId,
            userId: access.userId,
            id: draft.draftId,
            ...kept,
          })
          .onConflictDoUpdate({
            target: [messageDrafts.workspaceId, messageDrafts.userId, messageDrafts.id],
            set: kept,
          })
          .returning({ updatedAt: messageDrafts.updatedAt })
          .pipe(Effect.mapError(toDatabaseError));
        if (saved === undefined) {
          return yield* Effect.die(new Error("Saving a draft returned no row."));
        }
        return saved.updatedAt;
      }),
    );
  }).pipe(Effect.withSpan("saveMessageDraft"));

/**
 * Ends draft `draftId` of `owner` for good, inside a transaction that holds
 * their member row (`sendMessage`, {@link deleteMessageDraft}): its text and
 * place are cleared and only the ended id stays, written also for an id no
 * save has named yet. With `box`, a draft that is in another one stays as it
 * is. Answers whether the id is over now.
 */
export const endMessageDraft = (
  tx: Transaction,
  owner: DraftOwner,
  draftId: string,
  box?: DraftBox,
) => {
  const ended = {
    channelId: null,
    parentMessageId: null,
    text: "",
    picked: [],
    updatedAt: sql`now()`,
    endedAt: sql`now()`,
  };
  return tx
    .insert(messageDrafts)
    .values({ workspaceId: owner.workspaceId, userId: owner.userId, id: draftId, ...ended })
    .onConflictDoUpdate({
      target: [messageDrafts.workspaceId, messageDrafts.userId, messageDrafts.id],
      set: ended,
      setWhere:
        box === undefined
          ? sql`true`
          : sql`(${messageDrafts.endedAt} is not null or ${isInBox(box)})`,
    })
    .returning({ id: messageDrafts.id })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );
};

/** Deletes draft `draftId` of `member`, wherever it is: see {@link endMessageDraft}. */
export const deleteMessageDraft = (
  member: WorkspaceMember,
  draftId: string,
): Effect.Effect<void, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.andThen(
        lockActorAmong(tx, member.workspaceId, member.userId),
        endMessageDraft(tx, member, draftId),
      ),
    );
  }).pipe(Effect.withSpan("deleteMessageDraft"));

interface DraftRow extends PlaceRow {
  readonly id: string;
  readonly parent_message_id: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<StoredDraftPick>;
  readonly updated_at: string;
}

/** Every draft of `member` in a place they may write now, last saved first. One statement. */
export const listMessageDrafts = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<MessageDraftDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<DraftRow>(
        sql`select draft.id, draft.parent_message_id, draft.text, draft.picked,
            ${exactTime(sql`draft.updated_at`)} as updated_at, ${placeColumns}
          from ${messageDrafts} as draft
          ${placeJoins(member, sql`draft.channel_id`, sql`draft.parent_message_id`)}
          where draft.workspace_id = ${member.workspaceId}::uuid
            and draft.user_id = ${member.userId}
            and draft.ended_at is null
            and ${writablePlace(sql`draft.parent_message_id`)}
          order by draft.updated_at desc, draft.id desc`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      ...placeOf(row),
      id: row.id,
      parentMessageId: row.parent_message_id,
      text: row.text,
      picked: row.picked,
      updatedAt: new Date(row.updated_at),
    }));
  }).pipe(Effect.withSpan("listMessageDrafts"));

/** Deletes at most `limit` drafts that are `outdated`, passing over those being written. */
const deleteDrafts = (outdated: SQL, limit: number) =>
  sql`delete from ${messageDrafts} where ctid = any(array(
    select ctid from ${messageDrafts}
    where ${outdated}
    limit ${limit}
    for update skip locked))`;

/**
 * Deletes drafts of threads whose parent was deleted with no reply left
 * (`isShownRow`), which deleting a message only hides. The parent is read by
 * a subquery that answers a value, not by `exists`: that is asked draft by
 * draft, while Postgres turns an `exists` into a join and may read every
 * message there is. Exported for its plan test.
 */
export const deletedThreadDraftsStatement = (limit: number, ofWorkspaces: SQL = sql`true`) =>
  deleteDrafts(
    sql`${messageDrafts.parentMessageId} is not null and ${ofWorkspaces} and (
      select not ${isShownRow} from ${messages}
      where ${messages.id} = ${messageDrafts.parentMessageId})`,
    limit,
  );

/** What a test keeps {@link sweepMessageDrafts} to: its own workspaces, and a smaller batch. */
export interface MessageDraftSweepScope {
  readonly limit?: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}

/**
 * One batch of the hourly sweep, acting for nobody on our own rows: ended
 * drafts past {@link endedDraftKeptDays}, and drafts of deleted threads
 * ({@link deletedThreadDraftsStatement}). Answers whether a batch was full,
 * so more may be left.
 */
export const sweepMessageDrafts = (
  scope: MessageDraftSweepScope = {},
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const limit = scope.limit ?? draftsPerSweep;
    const ofWorkspaces = onlyWorkspacesOf(
      scope.onlyWorkspaceIds?.filter((id) => uuidShape.test(id)),
    );
    const drizzle = drizzleOf(yield* Database);
    const isFull = (statement: SQL) =>
      drizzle.execute(statement).pipe(
        Effect.mapError(toDatabaseError),
        Effect.map(({ rowCount }) => (rowCount ?? 0) >= limit),
      );
    const isOld = sql`${messageDrafts.endedAt} < now() - make_interval(days => ${endedDraftKeptDays})`;
    const [ended, ofDeletedThreads] = [
      yield* isFull(deleteDrafts(sql`${isOld} and ${ofWorkspaces}`, limit)),
      yield* isFull(deletedThreadDraftsStatement(limit, ofWorkspaces)),
    ];
    return ended || ofDeletedThreads;
  }).pipe(Effect.withSpan("sweepMessageDrafts"));
