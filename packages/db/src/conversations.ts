import {
  canAddPeopleToConversation,
  canConverse,
  canShareDocWithPerson,
  canHideConversation,
  conversationHistoryCopyLimit,
  conversationPeopleLimit,
  type PersonForConversation,
} from "@zeke/shared/workspacePermissions";
import {
  conversationPreviewOf,
  conversationPreviewSourceLength,
  type ConversationPreviewKind,
} from "@zeke/shared/conversationPreviews";
import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type ChannelAccess, lockChannel, NoChannelAccess } from "./channels.ts";
import { hasEntry, isListedFor, isRoutedTo } from "./conversationLists.ts";
import { WorkspaceMemberNotFound } from "./members.ts";
import { copyHistory } from "./historyCopy.ts";
import { readLatestSequence } from "./messageRows.ts";
import { historyStatusOf, latestHistoryOf, type SlackHistoryStatus } from "./historyBand.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import { checkedPosition, livePositionNow } from "./messagePositions.ts";
import { joinedChannelCutoff } from "./messageRetention.ts";
import { shownPinCountOf } from "./pinRows.ts";
import {
  channelFavorites,
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  isMainListRow,
  isMentionableSlackPerson,
  isShownRow,
  isSlackDmChannel,
  messages,
  type PeopleAddedEvent,
  slackChannels,
  slackDmSyncLinks,
  slackDmSyncs,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  type WorkspaceRole,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { dmOutboundAllowedSql } from "./slack/slackDmOutboundRule.ts";
import {
  activeMember,
  lockMemberRows,
  NotAWorkspaceMember,
  peopleKey,
  sortedUserIds,
  splitPeopleKey,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Conversations (direct messages): one-to-one, groups of up to
 * `conversationPeopleLimit` people, and each person's notes, the
 * conversation with only themselves.
 *
 * A conversation is a `channels` row of the kind `conversation`: private,
 * with no name, and with a `people_key` that names its people
 * ({@link peopleKey}), unique per workspace. So sending, history, live
 * notices and the channel check (`findChannelAccess`, `lockChannel`) serve
 * it unchanged, and an operation on one conversation takes a
 * `ChannelAccess` like any channel operation.
 *
 * Two tables say who is in one:
 *
 * - `conversation_people`, its fixed set of people, written once when it is
 *   created and never changed. It keeps someone who left the workspace, so
 *   the others still see who the conversation was with.
 * - `channel_members`, as for any channel, who can reach it now: one row
 *   per person of the set while they are a workspace member. Leaving the
 *   workspace deletes it (its foreign key), and rejoining puts it back
 *   (`restoreConversations` in `workspaces.ts`).
 *
 * Who may do what is decided by the conversation functions in
 * `@zeke/shared/workspacePermissions`, asked inside each write with the
 * rows it just locked. Starting one, and adding people to one, lock the
 * member rows of the whole set of people first (the lock order next to
 * `lockMemberRows` in `workspaces.ts`): every write that changes someone's
 * channels or membership locks their member row too, so what these writes
 * read about the people (active, role, channels) cannot change before they
 * commit, and two writes for the same set of people take turns. The unique
 * index on the people key is the backstop: a start that still loses a race
 * to it answers the conversation the other one made.
 *
 * Which conversations show in a person's list is the one rule in
 * `conversationLists.ts`.
 */

/** One person of a conversation, as its people see them. */
export interface ConversationPersonDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  /** Whether they are an active member of the workspace now. */
  readonly isInWorkspace: boolean;
}

/** One Slack-only participant of a synced DM (never a workspace member). */
export interface ConversationSlackPersonDetails {
  readonly id: string;
  readonly name: string;
  readonly external: boolean;
  readonly company: string | null;
  readonly hasPicture: boolean;
  /** `true` when deactivated, forgotten, non-person, or lacking a Slack user id (not pickable for new `@` mentions). */
  readonly inactive: boolean;
}

/** Active Slack DM link metadata for a conversation, when synced with Slack. */
export interface ConversationSlackDetails {
  readonly kind: "im" | "mpim";
  readonly external: boolean;
  readonly broughtInByUserId: string | null;
  readonly broughtInByName: string | null;
  readonly linkedAt: Date;
  readonly history: SlackHistoryStatus | null;
  /** Whether Zeke replies mirror out to Slack (false when an all-Zeke DM has a non-syncing member). */
  readonly outbound: boolean;
  /** Whether the viewer personally has an active per-DM sync row and can stop syncing this DM. */
  readonly canStop: boolean;
}

/**
 * A conversation's last entry for the DMs list: its newest main-list
 * message that pages show and the workspace still keeps, by Postgres'
 * clock (`conversationPreviews.ts` says the words).
 */
export interface ConversationLastEntryPreviewDetails {
  readonly kind: ConversationPreviewKind;
  readonly text: string;
  /** Who sent it: a Zeke person's name, else someone only in Slack's; `null` when unknown. */
  readonly authorName: string | null;
  /** Whether the asker sent it. */
  readonly isSelf: boolean;
}

/** A conversation as one of its people sees it. */
export interface ConversationOfMember {
  readonly id: string;
  /** Everyone in it, the asker included, by name. */
  readonly people: ReadonlyArray<ConversationPersonDetails>;
  /** Slack-only participants (teammates not in Zeke and external Slack Connect contacts), by name. */
  readonly slackPeople: ReadonlyArray<ConversationSlackPersonDetails>;
  /** Active Slack DM sync metadata, or `null` for a plain Zeke conversation. */
  readonly slack: ConversationSlackDetails | null;
  /** Whether the viewer personally stopped Slack sync for this DM and can resume it. */
  readonly slackStopped: boolean;
  /** When its newest entry was saved, or `null` while it has none. */
  readonly lastEntryAt: Date | null;
  /** Whether it is the asker's notes: its people key names only them ({@link peopleKey}). */
  readonly isNotes: boolean;
  /** Whether the asker starred it (`channelFavorites.ts`). */
  readonly isFavorite: boolean;
  /** Whether it is out of the asker's list (`isListedFor`): in practice, they hid it. */
  readonly isHidden: boolean;
  /** Its last entry for the DMs list, `null` while it has none the asker can read. */
  readonly lastEntryPreview: ConversationLastEntryPreviewDetails | null;
  /** How many pins it shows now (`pinRows.ts`). */
  readonly pinnedCount: number;
}

/**
 * Every conversation the member can reach that has an entry or that they
 * opened (`listConversationDirectory`): those in their list, and those
 * out of it (hidden), each in the list's order.
 */
export interface ConversationDirectory {
  readonly listed: ReadonlyArray<ConversationOfMember>;
  readonly hidden: ReadonlyArray<ConversationOfMember>;
}

/** What {@link startConversation} answers. */
export interface StartedConversation {
  readonly conversation: ConversationOfMember;
  /** `false` when the conversation already existed: it was opened, and nothing else changed. */
  readonly created: boolean;
}

/** What {@link addConversationPeople} answers. */
export interface PeopleAddedToConversation extends StartedConversation {
  /**
   * The sequences of the two history lines it wrote, in the original
   * conversation and in the new one; `null` when nothing was written
   * (`created: false`).
   */
  readonly historyLines: {
    readonly original: number;
    readonly conversation: number;
    /** The lines' positions. */
    readonly originalPosition: number;
    readonly conversationPosition: number;
  } | null;
}

/** Someone for the asker's people picker ({@link listConversationCandidates}). */
export interface ConversationCandidateDetails {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  /** Whether the asker may give them a doc or a place in a Space (`canShareDocWithPerson`). */
  readonly canShareWith: boolean;
}

/**
 * These people may not be in one conversation (`canConverse`): a guest
 * among them shares no channel with someone else in it, or, when people
 * are added, someone already in the conversation is no longer an active
 * member of the workspace. It never says which.
 */
export class ConversationNotAllowed extends Schema.TaggedError<
  ConversationNotAllowed,
  { readonly brand: unique symbol }
>()("ConversationNotAllowed", {}) {}

/** The set of people would be larger than `conversationPeopleLimit`. */
export class ConversationTooLarge extends Schema.TaggedError<
  ConversationTooLarge,
  { readonly brand: unique symbol }
>()("ConversationTooLarge", {}) {}

/**
 * The conversation has more than `conversationHistoryCopyLimit` entries, so
 * its history cannot be copied. Nothing was written; adding the people
 * without the history works.
 */
export class ConversationHistoryTooLong extends Schema.TaggedError<
  ConversationHistoryTooLong,
  { readonly brand: unique symbol }
>()("ConversationHistoryTooLong", {}) {}

/** The unique index on people keys; see `channels` in `schema.ts`. */
const peopleKeyIndex = "channels_workspace_id_people_key_idx";

/**
 * Runs `write` once more, in a fresh transaction, when it lost a race on
 * the people key's unique index: the other transaction created the
 * conversation, and the retry finds and opens it. The member-row locks make
 * that race all but impossible; this keeps it from ever becoming an error.
 */
const retryIfRaced = <A, E>(write: Effect.Effect<A, E | DatabaseError>) =>
  write.pipe(
    Effect.catchIf(
      (error): error is DatabaseError =>
        error instanceof DatabaseError && isUniqueViolation(error, peopleKeyIndex),
      () => write,
    ),
  );

/** Whether the outer query's `conversation_people` row's person is an active member now. */
const personIsInWorkspace = sql<boolean>`exists (
  select 1 from ${workspaceMembers}
  where ${workspaceMembers.workspaceId} = ${conversationPeople.workspaceId}
    and ${workspaceMembers.userId} = ${conversationPeople.userId}
    and ${activeMember}
)`;

/**
 * How many of a conversation's newest main-list rows the DMs list looks
 * through for its last entry (`selectConversations`).
 */
export const previewWindowSize = 50;

/**
 * {@link selectConversations}' one row per conversation, before its
 * people: exported for the plan test.
 */
export const conversationRowsQuery = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
) => {
  const isNotes = sql<boolean>`${channels.peopleKey} = ${peopleKey([userId])}`;
  // The newest entry of each conversation, read once per row from the
  // `(channel_id, sequence)` index, and both selected and sorted on.
  const newest = db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.workspaceId, channels.workspaceId), eq(messages.channelId, channels.id)))
    .orderBy(desc(messages.sequence))
    .limit(1)
    .as("newest");
  // The last entry the DMs list shows: among the newest
  // `previewWindowSize` main-list rows (one bounded walk of
  // `messages_main_list_idx`, newest first), the newest that pages show,
  // written by someone (no history line), and not older than what the
  // workspace keeps now, so an expired message the sweep has not reached
  // yet never shows. The window keeps a quiet conversation's run of
  // tombstones from being walked to its start on every list load; one
  // whose newest rows are all hidden shows no preview. A deleted row
  // carries no text (and none is read for it), and only the start of a
  // long text travels.
  const previewWindow = db
    .select({
      deletedAt: sql<Date | null>`${messages.deletedAt}`.as("window_deleted_at"),
      text: sql<string>`case when ${messages.deletedAt} is null
          then left(${messages.text}, ${sql.raw(String(conversationPreviewSourceLength))})
          else '' end`.as("window_text"),
      fileCount: sql<number>`${messages.fileCount}`.as("window_file_count"),
      authorUserId: sql<string | null>`${messages.authorUserId}`.as("window_author_user_id"),
      slackAuthorId: sql<string | null>`${messages.slackAuthorId}`.as("window_slack_author_id"),
      isShown: sql<boolean>`${isShownRow}`.as("window_is_shown"),
      kind: sql<string>`${messages.kind}`.as("window_kind"),
      createdAt: sql<Date>`${messages.createdAt}`.as("window_created_at"),
      sequence: sql<number>`${messages.sequence}`.as("window_sequence"),
    })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, channels.workspaceId),
        eq(messages.channelId, channels.id),
        isMainListRow,
      ),
    )
    .orderBy(desc(messages.sequence))
    .limit(previewWindowSize)
    .as("preview_window");
  const previewAuthor = alias(users, "preview_author");
  const previewSlackAuthor = alias(slackPeople, "preview_slack_author");
  const lastEntry = db
    .select({
      previewText: sql<string>`${previewWindow.text}`.as("preview_text"),
      previewDeleted: sql<boolean>`${previewWindow.deletedAt} is not null`.as("preview_deleted"),
      previewFileCount: sql<number>`${previewWindow.fileCount}`.as("preview_file_count"),
      previewAuthorUserId: sql<string | null>`${previewWindow.authorUserId}`.as(
        "preview_author_user_id",
      ),
      previewAuthorName: sql<
        string | null
      >`coalesce(${previewAuthor.name}, ${previewSlackAuthor.name})`.as("preview_author_name"),
    })
    .from(previewWindow)
    .leftJoin(previewAuthor, eq(previewAuthor.id, previewWindow.authorUserId))
    .leftJoin(previewSlackAuthor, eq(previewSlackAuthor.id, previewWindow.slackAuthorId))
    .where(
      and(
        sql`${previewWindow.isShown}`,
        sql`${previewWindow.kind} = 'text'`,
        sql`${previewWindow.createdAt} >= coalesce(${joinedChannelCutoff}, '-infinity'::timestamptz)`,
      ),
    )
    .orderBy(desc(previewWindow.sequence))
    .limit(1)
    .as("last_entry");
  const hasSlackLink = sql<boolean>`exists (select 1 from ${slackLinks}
      where ${slackLinks.workspaceId} = ${channels.workspaceId}
        and ${slackLinks.channelId} = ${channels.id}
        and ${slackLinks.status} = 'active')`;
  const slackStopped = sql<boolean>`exists (
    select 1 from ${slackDmSyncLinks} as stopped_link
    join ${slackLinks} as stopped_slack_link
      on stopped_slack_link.id = stopped_link.link_id
        and stopped_slack_link.workspace_id = stopped_link.workspace_id
        and stopped_slack_link.channel_id = ${channels.id}
    join ${slackWorkspaces} as stopped_ws
      on stopped_ws.workspace_id = stopped_link.workspace_id
        and stopped_ws.status = 'connected'
        and stopped_ws.allow_dm_sync
    join ${slackDmSyncs} as own_dm_sync
      on own_dm_sync.workspace_id = stopped_link.workspace_id
        and own_dm_sync.user_id = stopped_link.user_id
        and own_dm_sync.state = 'active'
    join ${slackChannels} as stopped_ch
      on stopped_ch.workspace_id = stopped_slack_link.workspace_id
        and stopped_ch.slack_channel_id = stopped_slack_link.slack_channel_id
        and stopped_ch.kind <> 'channel'
        and not stopped_ch.gone
        and not stopped_ch.is_deleted
        and not stopped_ch.is_archived
    where stopped_link.workspace_id = ${workspaceId}::uuid
      and stopped_link.user_id = ${userId}
      and stopped_link.state = 'stopped'
      and not exists (
        select 1 from ${slackLinks} as other_channel_link
        where other_channel_link.workspace_id = stopped_slack_link.workspace_id
          and other_channel_link.channel_id = stopped_slack_link.channel_id
          and other_channel_link.status = 'active'
          and other_channel_link.id <> stopped_slack_link.id
      )
      and not exists (
        select 1 from ${slackLinks} as other_slack_link
        where other_slack_link.workspace_id = stopped_slack_link.workspace_id
          and other_slack_link.slack_channel_id = stopped_slack_link.slack_channel_id
          and other_slack_link.status = 'active'
          and other_slack_link.id <> stopped_slack_link.id
      )
  )`;
  return (
    db
      .select({
        id: channels.id,
        peopleKey: channels.peopleKey,
        lastEntryAt: newest.createdAt,
        isNotes,
        hasSlackLink,
        slackStopped,
        isFavorite: sql<boolean>`${channelFavorites.userId} is not null`,
        isHidden: sql<boolean>`not coalesce(${isListedFor(userId)}, false)`,
        pinnedCount: shownPinCountOf(
          sql`${channels.id}`,
          sql`${channels.messageRetention}`,
          sql`${workspaces.messageRetention}`,
        ),
        previewText: lastEntry.previewText,
        previewDeleted: lastEntry.previewDeleted,
        previewFileCount: lastEntry.previewFileCount,
        previewAuthorUserId: lastEntry.previewAuthorUserId,
        previewAuthorName: lastEntry.previewAuthorName,
      })
      .from(conversationPeople)
      .innerJoin(
        channels,
        and(
          eq(channels.id, conversationPeople.channelId),
          eq(channels.workspaceId, conversationPeople.workspaceId),
        ),
      )
      .innerJoin(
        channelMembers,
        and(
          eq(channelMembers.channelId, conversationPeople.channelId),
          eq(channelMembers.workspaceId, conversationPeople.workspaceId),
          eq(channelMembers.userId, conversationPeople.userId),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, conversationPeople.workspaceId),
          eq(workspaceMembers.userId, conversationPeople.userId),
        ),
      )
      // What the workspace keeps, for the last entry's cutoff.
      .innerJoin(workspaces, eq(workspaces.id, conversationPeople.workspaceId))
      // The asker's own star, through its primary key: at most one row.
      .leftJoin(
        channelFavorites,
        and(
          eq(channelFavorites.channelId, conversationPeople.channelId),
          eq(channelFavorites.userId, conversationPeople.userId),
        ),
      )
      .leftJoinLateral(newest, sql`true`)
      .leftJoinLateral(lastEntry, sql`true`)
      .where(
        and(
          eq(conversationPeople.workspaceId, workspaceId),
          eq(conversationPeople.userId, userId),
          eq(channels.kind, "conversation"),
          activeMember,
          filter,
        ),
      )
      .orderBy(
        desc(isNotes),
        desc(sql`coalesce(${newest.createdAt}, ${channels.createdAt})`),
        asc(channels.id),
      )
  );
};

/**
 * The conversations of `userId` in the workspace that match `filter`: the
 * ones they can reach now (a `channel_members` row) while they are an
 * active member, their notes first, then by newest entry (an empty one by
 * when it was created), each with all of its people.
 */
const selectConversations = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
  filter: SQL | undefined,
) =>
  Effect.gen(function* () {
    const rows = yield* conversationRowsQuery(db, workspaceId, userId, filter).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (rows.length === 0) {
      return [];
    }
    const channelIds = rows.map((row) => row.id);
    const people = yield* (
      db
        .select({
          channelId: conversationPeople.channelId,
          userId: conversationPeople.userId,
          name: users.name,
          image: users.image,
          isInWorkspace: personIsInWorkspace,
        })
        .from(conversationPeople)
        .innerJoin(users, eq(users.id, conversationPeople.userId))
        .where(
          and(
            eq(conversationPeople.workspaceId, workspaceId),
            inArray(conversationPeople.channelId, channelIds),
          ),
        )
        // The user id breaks ties between people with the same name.
        .orderBy(asc(users.name), asc(conversationPeople.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
    const slackPeopleChannelIds = rows
      .filter(
        (row) => row.peopleKey !== null && splitPeopleKey(row.peopleKey).slackPersonIds.length > 0,
      )
      .map((row) => row.id);
    const slackParticipants =
      slackPeopleChannelIds.length === 0
        ? []
        : yield* db
            .select({
              channelId: conversationSlackPeople.channelId,
              id: slackPeople.id,
              name: slackPeople.name,
              external: slackPeople.isExternal,
              company: slackPeople.companyName,
              hasPicture: sql<boolean>`${slackPeople.imageUrl} is not null`,
              inactive: sql<boolean>`not ${isMentionableSlackPerson}`,
            })
            .from(conversationSlackPeople)
            .innerJoin(slackPeople, eq(slackPeople.id, conversationSlackPeople.slackPersonId))
            .where(
              and(
                eq(conversationSlackPeople.workspaceId, workspaceId),
                inArray(conversationSlackPeople.channelId, slackPeopleChannelIds),
              ),
            )
            .orderBy(asc(slackPeople.name), asc(slackPeople.id))
            .pipe(Effect.mapError(toDatabaseError));
    const linkedChannelIds = rows.filter((row) => row.hasSlackLink).map((row) => row.id);
    const slackLinkRows =
      linkedChannelIds.length === 0
        ? []
        : yield* db
            .select({
              channelId: slackLinks.channelId,
              kind: slackChannels.kind,
              external: slackChannels.isShared,
              broughtInByUserId: slackLinks.linkedBy,
              broughtInByName: users.name,
              linkedAt: slackLinks.linkedAt,
              history: sql<unknown>`${latestHistoryOf(slackLinks.id)}`,
              outbound: dmOutboundAllowedSql({
                workspaceId: sql`${slackLinks.workspaceId}`,
                channelId: sql`${slackLinks.channelId}`,
                linkId: sql`${slackLinks.id}`,
                slackTeamId: sql`${slackWorkspaces.slackTeamId}`,
              }),
              canStop: sql<boolean>`exists (
                select 1 from ${slackDmSyncLinks} as own_sync_link
                join ${slackDmSyncs} as own_dm_sync
                  on own_dm_sync.workspace_id = own_sync_link.workspace_id
                    and own_dm_sync.user_id = own_sync_link.user_id
                    and own_dm_sync.state = 'active'
                where own_sync_link.workspace_id = ${slackLinks.workspaceId}
                  and own_sync_link.user_id = ${userId}
                  and own_sync_link.link_id = ${slackLinks.id}
                  and own_sync_link.state = 'active'
              )`,
            })
            .from(slackLinks)
            .innerJoin(
              slackWorkspaces,
              and(
                eq(slackWorkspaces.workspaceId, slackLinks.workspaceId),
                eq(slackWorkspaces.status, "connected"),
              ),
            )
            .innerJoin(
              slackChannels,
              and(
                eq(slackChannels.workspaceId, slackLinks.workspaceId),
                eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
                isSlackDmChannel,
              ),
            )
            .leftJoin(users, eq(users.id, slackLinks.linkedBy))
            .where(
              and(
                eq(slackLinks.workspaceId, workspaceId),
                eq(slackLinks.status, "active"),
                inArray(slackLinks.channelId, linkedChannelIds),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const peopleByConversation = new Map<string, Array<ConversationPersonDetails>>();
    for (const person of people) {
      const details = {
        userId: person.userId,
        name: person.name,
        image: person.image,
        isInWorkspace: person.isInWorkspace,
      };
      const ofConversation = peopleByConversation.get(person.channelId);
      if (ofConversation === undefined) {
        peopleByConversation.set(person.channelId, [details]);
      } else {
        ofConversation.push(details);
      }
    }
    const slackPeopleByConversation = new Map<string, Array<ConversationSlackPersonDetails>>();
    for (const person of slackParticipants) {
      const details: ConversationSlackPersonDetails = {
        id: person.id,
        name: person.name,
        external: person.external,
        company: person.company,
        hasPicture: person.hasPicture,
        inactive: person.inactive,
      };
      const ofConversation = slackPeopleByConversation.get(person.channelId);
      if (ofConversation === undefined) {
        slackPeopleByConversation.set(person.channelId, [details]);
      } else {
        ofConversation.push(details);
      }
    }
    const slackByConversation = new Map<string, ConversationSlackDetails>();
    for (const row of slackLinkRows) {
      if (row.kind !== "im" && row.kind !== "mpim") {
        continue;
      }
      slackByConversation.set(row.channelId, {
        kind: row.kind,
        external: row.external,
        broughtInByUserId: row.broughtInByUserId,
        broughtInByName: row.broughtInByName,
        linkedAt: row.linkedAt,
        history: historyStatusOf(row.history),
        outbound: row.outbound,
        canStop: row.canStop,
      });
    }
    return rows.map((row): ConversationOfMember => {
      const conversationPeopleList = peopleByConversation.get(row.id) ?? [];
      const conversationSlackPeopleList = slackPeopleByConversation.get(row.id) ?? [];
      return {
        id: row.id,
        people: conversationPeopleList,
        slackPeople: conversationSlackPeopleList,
        slack: slackByConversation.get(row.id) ?? null,
        slackStopped: row.slackStopped,
        lastEntryAt: row.lastEntryAt,
        isNotes: row.isNotes,
        isFavorite: row.isFavorite,
        isHidden: row.isHidden,
        pinnedCount: row.pinnedCount,
        lastEntryPreview:
          row.previewDeleted === null
            ? null
            : {
                ...conversationPreviewOf({
                  text: row.previewText ?? "",
                  deleted: row.previewDeleted,
                  fileCount: row.previewFileCount ?? 0,
                  // A mention in a conversation names its people (a Slack
                  // one, its Slack person's id); anyone else reads "@unknown".
                  nameOf: (mentioned) =>
                    conversationPeopleList.find((person) => person.userId === mentioned)?.name ??
                    conversationSlackPeopleList.find((person) => person.id === mentioned)?.name,
                }),
                authorName: row.previewAuthorName,
                isSelf: row.previewAuthorUserId === userId,
              },
      };
    });
  });

/** One conversation as `userId` sees it, read inside the write that just opened or made it. */
const readConversation = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  channelId: string,
) =>
  Effect.gen(function* () {
    const [conversation] = yield* selectConversations(
      tx,
      workspaceId,
      userId,
      eq(channels.id, channelId),
    );
    if (conversation === undefined) {
      // The person's member row was locked, and their rows written, in this transaction.
      return yield* Effect.die(new Error("A conversation vanished inside its own transaction."));
    }
    return conversation;
  });

/**
 * The conversations in the member's list (`isListedFor`): their notes
 * first, then by newest entry. Empty for a person whose member row is no
 * longer active. This is a read, so it trusts `member` from this request.
 */
export const listConversationsOf = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ConversationOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      isListedFor(member.userId),
    );
  }).pipe(Effect.withSpan("listConversationsOf"));

/**
 * The DMs list: every conversation the member can reach now that is in
 * their list or in their routing note (`conversationLists.ts`), so a
 * hidden one with an entry is there and an empty one someone else started
 * is not, split by whether their list shows it, each part in the list's
 * order (their notes first, then by newest entry), each with its last
 * entry (`lastEntryPreview`). One read, so a conversation is in exactly
 * one part; its hidden ids are what `listUnlistedConversationIds` would
 * answer beside the listed ones. Empty for a person whose member row is
 * no longer active (an expired guest included). This is a read, so it
 * trusts `member` from this request.
 *
 * `alsoIds` are conversations to answer whether or not they have an entry:
 * the ones a connected agent may read, which the person must always be
 * able to see and close.
 */
export const listConversationDirectory = (
  member: WorkspaceMember,
  alsoIds: ReadonlyArray<string> = [],
): Effect.Effect<ConversationDirectory, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const reachable = yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      or(
        isListedFor(member.userId),
        isRoutedTo,
        alsoIds.length === 0 ? undefined : inArray(channels.id, [...alsoIds]),
      ),
    );
    return {
      listed: reachable.filter((conversation) => !conversation.isHidden),
      hidden: reachable.filter((conversation) => conversation.isHidden),
    };
  }).pipe(Effect.withSpan("listConversationDirectory"));

/**
 * The conversations the member can reach now (a `channel_members` row,
 * while they are an active member) that have at least one entry and are
 * not in `listedIds`: in practice the ones they hid. `GET channels` and
 * `channel-sequences` answer them beside what they list, so the desktop
 * app can tell a conversation that is only out of the list from one the
 * person lost (its unsent messages keep waiting for the first, and are
 * lost with the second).
 *
 * An empty one someone else opened is left out, by the same bound as the
 * routing note (`conversationLists.ts`): anyone may open one naming
 * anyone, so without it this answer would grow without limit. The price:
 * a message queued on another computer for a conversation hidden while
 * still empty is marked not sent there, as if the conversation were gone,
 * and waits in "Messages not sent"; opening the conversation again brings
 * it back to it, with Try again.
 *
 * `listedIds` is what the caller just listed, read before this: reading
 * the reachable ones and taking the listed ones away, rather than asking
 * the list rule again, leaves no moment where a conversation listed in one
 * read and hidden by the next is in neither answer. This is a read, so it
 * trusts `member` from this request.
 */
export const listUnlistedConversationIds = (
  member: WorkspaceMember,
  listedIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        channels,
        and(
          eq(channels.id, channelMembers.channelId),
          eq(channels.workspaceId, channelMembers.workspaceId),
        ),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
          eq(workspaceMembers.userId, channelMembers.userId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, member.workspaceId),
          eq(channelMembers.userId, member.userId),
          eq(channels.kind, "conversation"),
          activeMember,
          hasEntry,
        ),
      )
      .orderBy(asc(channelMembers.channelId))
      .pipe(Effect.mapError(toDatabaseError));
    const listed = new Set(listedIds);
    return rows.map((row) => row.id).filter((id) => !listed.has(id));
  }).pipe(Effect.withSpan("listUnlistedConversationIds"));

/** The `workspace_members` rows of `userIds`, read without a lock, with whether each is active. */
const readMemberRows = (
  db: EffectPgDatabase,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) => {
  // As in `lockMemberRows`: Postgres text cannot hold NUL, and an id with
  // one matches nobody.
  const storableUserIds = userIds.filter((userId) => !userId.includes("\u0000"));
  if (storableUserIds.length === 0) {
    return Effect.succeed([]);
  }
  return db
    .select({
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      isActive: sql<boolean>`${activeMember}`,
    })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.userId, storableUserIds),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));
};

/** The channels (never conversations) each of `userIds` is in, by user id. */
const readChannelIdsOf = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ userId: channelMembers.userId, channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        channels,
        and(
          eq(channels.id, channelMembers.channelId),
          eq(channels.workspaceId, channelMembers.workspaceId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          inArray(channelMembers.userId, [...userIds]),
          eq(channels.kind, "channel"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byUser = new Map<string, Array<string>>();
    for (const row of rows) {
      const ofUser = byUser.get(row.userId);
      if (ofUser === undefined) {
        byUser.set(row.userId, [row.channelId]);
      } else {
        ofUser.push(row.channelId);
      }
    }
    return byUser;
  });

/** A member row as the conversation writes read it: whether it is active, and its role. */
interface PersonRow {
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly isActive: boolean;
}

/** Refuses an actor whose member row, as the caller read it, is gone or not active. */
const requireActiveActor = (memberRows: ReadonlyArray<PersonRow>, actorUserId: string) =>
  memberRows.find((row) => row.userId === actorUserId)?.isActive === true
    ? Effect.void
    : Effect.fail(new NotAWorkspaceMember());

/**
 * The checks a set of people must pass to start a new conversation, with
 * their member rows as the caller read them (locked, for a write), after
 * {@link requireActiveActor}:
 *
 * 1. everyone the actor named is an active member (else
 *    {@link WorkspaceMemberNotFound});
 * 2. everyone else in the set (people already in a conversation that
 *    people are added to) is an active member, and the set passes
 *    `canConverse`, read with the people's channels now (else
 *    {@link ConversationNotAllowed}).
 *
 * Only a new conversation is checked: one that already exists opens for
 * whoever can reach it ({@link findByPeopleKey}).
 *
 * In a write, the channels read here cannot change before it commits:
 * every write that adds someone to a channel or takes them out holds their
 * member row, which the caller locked.
 */
const checkPeople = (
  db: EffectPgDatabase | Transaction,
  input: {
    readonly workspaceId: string;
    readonly peopleIds: ReadonlyArray<string>;
    readonly namedUserIds: ReadonlyArray<string>;
    readonly memberRows: ReadonlyArray<PersonRow>;
  },
) =>
  Effect.gen(function* () {
    const rowOf = (userId: string) => input.memberRows.find((row) => row.userId === userId);
    if (input.namedUserIds.some((userId) => rowOf(userId)?.isActive !== true)) {
      return yield* new WorkspaceMemberNotFound();
    }
    const people: Array<PersonForConversation> = [];
    const channelIds = yield* readChannelIdsOf(db, input.workspaceId, input.peopleIds);
    for (const userId of input.peopleIds) {
      const row = rowOf(userId);
      if (row?.isActive !== true) {
        return yield* new ConversationNotAllowed();
      }
      people.push({ userId, role: row.role, channelIds: channelIds.get(userId) ?? [] });
    }
    return yield* canConverse(people) ? Effect.void : Effect.fail(new ConversationNotAllowed());
  });

/**
 * The conversation of the people `key` names, if there is one, and whether
 * `userId` can reach it now (their `channel_members` row).
 */
const findByPeopleKey = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  key: string,
  userId: string,
) =>
  db
    .select({
      id: channels.id,
      isReachable: sql<boolean>`${channelMembers.userId} is not null`,
    })
    .from(channels)
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.workspaceId, channels.workspaceId),
        eq(channelMembers.userId, userId),
      ),
    )
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.kind, "conversation"),
        eq(channels.peopleKey, key),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row),
    );

/**
 * Gives `userId` back their `channel_members` row of a conversation that
 * names them, as `restoreConversations` in `workspaces.ts` does when they
 * rejoin. An active member of a conversation's people always has it, so
 * this only mends a row lost some other way (or unlocks a pending Slack DM
 * the member explicitly opened), and only after the checks of a new
 * conversation passed. Its read position starts at 0, a conversation's
 * start (`readPositions.ts`), or at the channel's latest sequence when
 * unlocking a `pending_slack_dm` row so synced history does not flood unread.
 */
const restoreReach = (tx: Transaction, workspaceId: string, channelId: string, userId: string) =>
  Effect.gen(function* () {
    const [person] = yield* tx
      .select({ pendingSlackDm: conversationPeople.pendingSlackDm })
      .from(conversationPeople)
      .where(
        and(
          eq(conversationPeople.workspaceId, workspaceId),
          eq(conversationPeople.channelId, channelId),
          eq(conversationPeople.userId, userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .insert(channelMembers)
      .values({
        channelId,
        workspaceId,
        userId,
        ...(person?.pendingSlackDm === true
          ? { lastReadSequence: latestSequenceOf(workspaceId, channelId) }
          : {}),
      })
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Creates the conversation of `peopleIds` (sorted, the actor among them),
 * with every one of them in its people and able to reach it, each read up
 * to `readThrough`: 0 for a new conversation, whose every entry is
 * addressed to them, or the last sequence of a history about to be copied
 * into it, which is not new (`readPositions.ts`). Call it only after
 * locking their member rows and {@link checkPeople}.
 */
const createConversation = (
  tx: Transaction,
  workspaceId: string,
  actorUserId: string,
  peopleIds: ReadonlyArray<string>,
  readThrough: number,
) =>
  Effect.gen(function* () {
    const [created] = yield* tx
      .insert(channels)
      .values({
        workspaceId,
        kind: "conversation",
        visibility: "private",
        peopleKey: peopleKey(peopleIds),
        createdBy: actorUserId,
      })
      .returning({ id: channels.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (created === undefined) {
      // `insert ... returning` gives back the row it wrote.
      return yield* Effect.die(new Error("Creating a conversation returned no row."));
    }
    const rows = peopleIds.map((userId) => ({ channelId: created.id, workspaceId, userId }));
    yield* tx.insert(conversationPeople).values(rows).pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .insert(channelMembers)
      .values(rows.map((row) => ({ ...row, lastReadSequence: readThrough })))
      .pipe(Effect.mapError(toDatabaseError));
    return created.id;
  });

/** Shows the conversation in `userId`'s list from now on, even while it is empty. */
const openFor = (tx: Transaction, workspaceId: string, channelId: string, userId: string) =>
  tx
    .update(conversationPeople)
    .set({ hiddenAfterSequence: -1, pendingSlackDm: false })
    .where(
      and(
        eq(conversationPeople.workspaceId, workspaceId),
        eq(conversationPeople.channelId, channelId),
        eq(conversationPeople.userId, userId),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** `{member} ∪ userIds`, in people key order, refused past `conversationPeopleLimit`. */
const setWithActor = (member: WorkspaceMember, userIds: ReadonlyArray<string>) => {
  const peopleIds = sortedUserIds([member.userId, ...userIds]);
  return peopleIds.length > conversationPeopleLimit
    ? Effect.fail(new ConversationTooLarge())
    : Effect.succeed(peopleIds);
};

/**
 * The conversation of `{member} ∪ userIds`, without writing anything, or
 * `null` when they have none yet. One that exists, and that the member can
 * reach, is answered whatever the rules say now, as {@link startConversation}
 * opens it. Otherwise it runs the checks of a new conversation first, so a
 * set that could not start one is refused before anything is said about
 * it. The member is always in the set, so they learn nothing about anyone
 * else's conversations. No `userIds` means the member's notes.
 */
export const findConversation = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
): Effect.Effect<
  ConversationOfMember | null,
  | NotAWorkspaceMember
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const peopleIds = yield* setWithActor(member, userIds);
    const drizzle = drizzleOf(yield* Database);
    const memberRows = yield* readMemberRows(drizzle, member.workspaceId, peopleIds);
    yield* requireActiveActor(memberRows, member.userId);
    const existing = yield* findByPeopleKey(
      drizzle,
      member.workspaceId,
      peopleKey(peopleIds),
      member.userId,
    );
    if (existing?.isReachable !== true) {
      yield* checkPeople(drizzle, {
        workspaceId: member.workspaceId,
        peopleIds,
        namedUserIds: peopleIds.filter((userId) => userId !== member.userId),
        memberRows,
      });
    }
    if (existing === undefined) {
      return null;
    }
    const [conversation] = yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      eq(channels.id, existing.id),
    );
    return conversation ?? null;
  }).pipe(Effect.withSpan("findConversation"));

/**
 * Starts the conversation of `{member} ∪ userIds`, or opens the one they
 * already have, in one transaction, and shows it in the member's own list
 * from now on. No `userIds` means the member's notes, which always exist.
 *
 * It locks the member rows of every person of the set (the lock order in
 * `workspaces.ts`) and refuses an actor who is no longer an active member
 * ({@link NotAWorkspaceMember}). A conversation of the set that exists and
 * that the actor can reach opens with no other check: it keeps working
 * whatever the rules say now (a guest who no longer shares a channel, a
 * person who left, whose one-to-one still reads). Only a new one is
 * checked ({@link checkPeople}): a person named who is not an active member
 * fails with {@link WorkspaceMemberNotFound}, a set the rule refuses with
 * {@link ConversationNotAllowed}, and more than `conversationPeopleLimit`
 * people with {@link ConversationTooLarge}.
 *
 * Nobody else's list changes: a new one shows in theirs with its first
 * entry.
 */
export const startConversation = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
): Effect.Effect<
  StartedConversation,
  | NotAWorkspaceMember
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const peopleIds = yield* setWithActor(member, userIds);
    const key = peopleKey(peopleIds);
    const drizzle = drizzleOf(yield* Database);
    const write = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const memberRows = yield* lockMemberRows(tx, member.workspaceId, peopleIds);
        yield* requireActiveActor(memberRows, member.userId);
        const existing = yield* findByPeopleKey(tx, member.workspaceId, key, member.userId);
        if (existing?.isReachable !== true) {
          yield* checkPeople(tx, {
            workspaceId: member.workspaceId,
            peopleIds,
            namedUserIds: peopleIds.filter((userId) => userId !== member.userId),
            memberRows,
          });
        }
        let channelId: string;
        if (existing === undefined) {
          channelId = yield* createConversation(
            tx,
            member.workspaceId,
            member.userId,
            peopleIds,
            0,
          );
        } else {
          channelId = existing.id;
          if (!existing.isReachable) {
            yield* restoreReach(tx, member.workspaceId, channelId, member.userId);
          }
        }
        yield* openFor(tx, member.workspaceId, channelId, member.userId);
        return {
          conversation: yield* readConversation(tx, member.workspaceId, member.userId, channelId),
          created: existing === undefined,
        };
      }),
    );
    return yield* retryIfRaced(write);
  }).pipe(Effect.withSpan("startConversation"));

/** A history line's row, for {@link addConversationPeople}. */
const historyLine = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly authorUserId: string;
  readonly event: PeopleAddedEvent;
  /** The next position of Zeke's rows in its channel (`livePositionSql`). */
  readonly position: SQL;
}) => ({
  workspaceId: input.workspaceId,
  channelId: input.channelId,
  sequence: input.sequence,
  position: input.position,
  authorUserId: input.authorUserId,
  // Made here, not by a client: no request can write a history line.
  clientMessageId: crypto.randomUUID(),
  text: "",
  kind: "people-added" as const,
  event: input.event,
});

/**
 * Adds `userIds` to the conversation `access` names, which makes the
 * conversation of the larger set (or opens the one that set already has);
 * the original conversation stays as it is, with its people, and keeps
 * working. In one transaction:
 *
 * 1. `lockChannel` locks the member rows of the whole larger set, in the
 *    lock order in `workspaces.ts`, then the original conversation's row
 *    (the only existing channel row it locks; the new one is its own
 *    insert), and refuses an actor who is no longer in it;
 * 2. if the larger set already has a conversation that the actor can
 *    reach, it is opened for the actor with no other check and nothing
 *    else is written (`created: false`), so a retry of the same call, or
 *    the same call from someone else, copies nothing twice;
 * 3. otherwise the larger set is checked ({@link checkPeople}): someone
 *    named who is not an active member fails with
 *    {@link WorkspaceMemberNotFound}, and someone of the original who left
 *    the workspace makes the set fail with {@link ConversationNotAllowed},
 *    as a guest who shares no channel with someone does;
 * 4. then the conversation is created and, with `history: "shared"`,
 *    the original's entries are copied into it in one statement
 *    ({@link copyHistory}): the same entries, threads included, with new
 *    ids. More than
 *    `conversationHistoryCopyLimit` entries fail with
 *    {@link ConversationHistoryTooLong} before anything is written, never
 *    a silent cut;
 * 5. a history line is added to the new conversation and to the original,
 *    each at its next sequence.
 *
 * The original's people are the ones its people key names
 * ({@link splitPeopleKey}). Not for a channel that is not a conversation
 * ({@link NoChannelAccess}), nor for the actor's notes
 * (`canAddPeopleToConversation`, {@link WorkspaceRoleNotAllowed}).
 */
export const addConversationPeople = (
  access: ChannelAccess,
  userIds: ReadonlyArray<string>,
  history: "shared" | "none",
): Effect.Effect<
  PeopleAddedToConversation,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | WorkspaceMemberNotFound
  | ConversationNotAllowed
  | ConversationTooLarge
  | ConversationHistoryTooLong
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (access.kind !== "conversation") {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    // The people key of a conversation never changes, so it needs no lock.
    const [row] = yield* drizzle
      .select({ peopleKey: channels.peopleKey })
      .from(channels)
      .where(and(eq(channels.workspaceId, access.workspaceId), eq(channels.id, access.channelId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (row?.peopleKey === undefined || row.peopleKey === null) {
      // No operation deletes a channel yet; its workspace's deletion would.
      return yield* new NoChannelAccess();
    }
    if (!canAddPeopleToConversation({ isNotes: row.peopleKey === peopleKey([access.userId]) })) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const { userIds: original, slackPersonIds } = splitPeopleKey(row.peopleKey);
    if (slackPersonIds.length > 0) {
      return yield* new ConversationNotAllowed();
    }
    const namedUserIds = sortedUserIds(userIds).filter((userId) => !original.includes(userId));
    const peopleIds = sortedUserIds([...original, ...namedUserIds]);
    if (peopleIds.length > conversationPeopleLimit) {
      return yield* new ConversationTooLarge();
    }
    const key = peopleKey(peopleIds);
    const write = inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, memberRows } = yield* lockChannel(
          tx,
          access,
          peopleIds.filter((userId) => userId !== access.userId),
        );
        const existing = yield* findByPeopleKey(tx, access.workspaceId, key, actor.userId);
        if (existing?.isReachable !== true) {
          yield* checkPeople(tx, {
            workspaceId: access.workspaceId,
            peopleIds,
            namedUserIds,
            memberRows,
          });
        }
        if (existing !== undefined) {
          if (!existing.isReachable) {
            yield* restoreReach(tx, access.workspaceId, existing.id, actor.userId);
          }
          yield* openFor(tx, access.workspaceId, existing.id, actor.userId);
          return {
            conversation: yield* readConversation(
              tx,
              access.workspaceId,
              actor.userId,
              existing.id,
            ),
            created: false,
            historyLines: null,
          };
        }
        // The number of entries too: sequences have no gaps, and this
        // transaction holds the original's lock.
        const originalLatest = yield* readLatestSequence(tx, access);
        if (history === "shared" && originalLatest > conversationHistoryCopyLimit) {
          return yield* new ConversationHistoryTooLong();
        }
        const channelId = yield* createConversation(
          tx,
          access.workspaceId,
          actor.userId,
          peopleIds,
          history === "shared" ? originalLatest : 0,
        );
        if (history === "shared") {
          yield* copyHistory(tx, access, channelId);
        }
        const event: PeopleAddedEvent = {
          addedUserIds: namedUserIds,
          sharedHistory: history === "shared",
        };
        const lines = {
          original: originalLatest + 1,
          conversation: (history === "shared" ? originalLatest : 0) + 1,
        };
        // Each line reads its own channel's largest position in the insert.
        const originalPosition = yield* livePositionNow(access);
        const conversationPosition = yield* livePositionNow({
          workspaceId: access.workspaceId,
          channelId,
        });
        const written = yield* tx
          .insert(messages)
          .values([
            historyLine({
              workspaceId: access.workspaceId,
              channelId: access.channelId,
              sequence: lines.original,
              authorUserId: actor.userId,
              event,
              position: originalPosition,
            }),
            historyLine({
              workspaceId: access.workspaceId,
              channelId,
              sequence: lines.conversation,
              authorUserId: actor.userId,
              event,
              position: conversationPosition,
            }),
          ])
          .returning({ channelId: messages.channelId, position: messages.position })
          .pipe(Effect.mapError(toDatabaseError));
        const linePositions = new Map<string, number>();
        for (const line of written) {
          linePositions.set(line.channelId, yield* checkedPosition(line.position));
        }
        const positionOf = (lineChannelId: string) => {
          const position = linePositions.get(lineChannelId);
          // `insert ... returning` gives back both rows it wrote.
          return position === undefined
            ? Effect.die(new Error("A history line was lost while saving it."))
            : Effect.succeed(position);
        };
        yield* openFor(tx, access.workspaceId, channelId, actor.userId);
        return {
          conversation: yield* readConversation(tx, access.workspaceId, actor.userId, channelId),
          created: true,
          historyLines: {
            ...lines,
            originalPosition: yield* positionOf(access.channelId),
            conversationPosition: yield* positionOf(channelId),
          },
        };
      }),
    );
    return yield* retryIfRaced(write);
  }).pipe(Effect.withSpan("addConversationPeople"));

/**
 * Hides the conversation from the person's own list until its next entry:
 * their `hidden_after_sequence` becomes its latest sequence, read while
 * holding its lock, so a message sent at the same moment either is older
 * (and hidden) or brings it back. Nobody else's list changes. Not for a
 * channel that is not a conversation ({@link NoChannelAccess}), nor for the
 * person's notes (`canHideConversation`, {@link WorkspaceRoleNotAllowed}).
 */
export const hideConversation = (
  access: ChannelAccess,
): Effect.Effect<
  void,
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (access.kind !== "conversation") {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!canHideConversation({ isNotes: channel.peopleKey === peopleKey([actor.userId]) })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const latest = yield* readLatestSequence(tx, access);
        return yield* tx
          .update(conversationPeople)
          .set({ hiddenAfterSequence: latest })
          .where(
            and(
              eq(conversationPeople.workspaceId, access.workspaceId),
              eq(conversationPeople.channelId, access.channelId),
              eq(conversationPeople.userId, actor.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("hideConversation"));

/**
 * The active members, but the asker, for the people picker, by name:
 * everyone `canConverse` allows as a pair with the asker (a guest gets
 * only the people who share a channel with them; anyone else gets every
 * non-guest and the guests who share a channel with them), and everyone
 * of a conversation the asker can reach that has an entry or that the
 * asker created, of any size. Such a conversation opens whatever the rule
 * says now ({@link startConversation}), so a hidden group with a guest
 * who no longer shares a channel can be found again by naming its people;
 * someone found only that way may be pickable only as part of that set.
 * An empty conversation someone else started adds nobody. Empty for an
 * asker who is no longer an active member. This is a read, so it trusts
 * `member` from this request.
 */
export const listConversationCandidates = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ConversationCandidateDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [asker] = yield* readMemberRows(drizzle, member.workspaceId, [member.userId]);
    if (asker?.isActive !== true) {
      return [];
    }
    const askerChannels =
      (yield* readChannelIdsOf(drizzle, member.workspaceId, [member.userId])).get(member.userId) ??
      [];
    const askerPerson: PersonForConversation = {
      userId: asker.userId,
      role: asker.role,
      channelIds: askerChannels,
    };
    // Only the channels each person shares with the asker: all the pair
    // rule looks at, and only when one of the pair is a guest.
    const sharedRows =
      askerChannels.length === 0
        ? []
        : yield* drizzle
            .select({ userId: channelMembers.userId, channelId: channelMembers.channelId })
            .from(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, member.workspaceId),
                inArray(channelMembers.channelId, askerChannels),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    const sharedByUser = new Map<string, Array<string>>();
    for (const row of sharedRows) {
      const ofUser = sharedByUser.get(row.userId);
      if (ofUser === undefined) {
        sharedByUser.set(row.userId, [row.channelId]);
      } else {
        ofUser.push(row.channelId);
      }
    }
    // Everyone named by a conversation the asker can reach, any size, with
    // an entry or created by the asker: such a conversation opens whatever
    // the rule says now, and so does a larger set built from its people
    // again. One the asker created tells them nothing new. An empty one
    // someone else started is left out: anyone may start one naming
    // anyone, so this read grows only with what has an entry and what the
    // asker started.
    const sharesConversation = new Set(
      (yield* drizzle
        .select({ peopleKey: channels.peopleKey })
        .from(channelMembers)
        .innerJoin(
          channels,
          and(
            eq(channels.id, channelMembers.channelId),
            eq(channels.workspaceId, channelMembers.workspaceId),
          ),
        )
        .where(
          and(
            eq(channelMembers.workspaceId, member.workspaceId),
            eq(channelMembers.userId, member.userId),
            eq(channels.kind, "conversation"),
            or(hasEntry, eq(channels.createdBy, member.userId)),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError))).flatMap((row) =>
        row.peopleKey === null ? [] : splitPeopleKey(row.peopleKey).userIds,
      ),
    );
    const people = yield* (
      drizzle
        .select({
          userId: workspaceMembers.userId,
          name: users.name,
          email: users.email,
          image: users.image,
          role: workspaceMembers.role,
        })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.workspaceId, member.workspaceId), activeMember))
        // The user id breaks ties between people with the same name.
        .orderBy(asc(users.name), asc(workspaceMembers.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
    const mayConverse = (person: (typeof people)[number]) =>
      // With no guest in the pair, the rule needs no channels.
      (asker.role !== "guest" && person.role !== "guest") ||
      canConverse([
        askerPerson,
        {
          userId: person.userId,
          role: person.role,
          channelIds: sharedByUser.get(person.userId) ?? [],
        },
      ]);
    return people
      .filter(
        (person) =>
          person.userId !== member.userId &&
          (mayConverse(person) || sharesConversation.has(person.userId)),
      )
      .map((person) => ({
        ...person,
        canShareWith: canShareDocWithPerson({
          actorRole: asker.role,
          targetRole: person.role,
          shareAChannel: sharedByUser.has(person.userId),
        }),
      }));
  }).pipe(Effect.withSpan("listConversationCandidates"));
