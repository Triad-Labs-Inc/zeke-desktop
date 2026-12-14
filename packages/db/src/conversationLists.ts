import { and, type AnyColumn, eq, or, sql } from "drizzle-orm";
import {
  channelMembers,
  channels,
  conversationPeople,
  messages,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, peopleKey, peopleKeyOfOne } from "./workspaces.ts";

/**
 * The one rule for which conversations show in a person's list, shared by
 * `listConversationsOf` in `conversations.ts` and `listChannelSequences` in
 * `messages.ts`, so the desktop app keeps a copy of exactly the
 * conversations it lists; and the rule for which ones the person's routing
 * note names (`routingNotes.ts`).
 *
 * A conversation shows for a person when it is their notes, or when its
 * latest sequence is greater than their `hidden_after_sequence`:
 *
 * - 0, the default: an empty conversation someone else started is not
 *   listed (opening one tells nobody); it appears with its first entry;
 * - -1: the person started or opened it, so they see it even while empty;
 * - the latest sequence when they hid it: the next message brings it back
 *   by itself, with no write in the send path.
 *
 * A routing note names a conversation the person can reach when they
 * opened it themselves (-1) or when it has at least one entry, hidden or
 * not (its next message must reach them). An empty one someone else
 * started is left out: anyone may start one naming anyone, and every name
 * in a note rides in the live upgrade's header. Its first entry makes the
 * send route read everyone's note again (`tellRooms.ts` in the server).
 * The same bound limits the conversations a person can reach but does not
 * list (`listUnlistedConversationIds`): only those with an entry, so in
 * practice the ones they hid.
 *
 * Each is an SQL condition over a query that joins `channels` (and, for
 * the two that read it, the person's own `conversation_people` row).
 */

/**
 * Whether the conversation of the outer query's `channels` row shows in
 * `userId`'s list, with their `conversation_people` row joined (see the
 * top of this file).
 */
export const isListedFor = (userId: string | AnyColumn) =>
  or(
    sql`${channels.peopleKey} = ${typeof userId === "string" ? peopleKey([userId]) : peopleKeyOfOne(userId)}`,
    sql`${conversationPeople.hiddenAfterSequence} < 0`,
    sql`exists (
      select 1 from ${messages}
      where ${messages.workspaceId} = ${channels.workspaceId}
        and ${messages.channelId} = ${channels.id}
        and ${messages.sequence} > ${conversationPeople.hiddenAfterSequence}
    )`,
  );

/*
 * A person's listed memberships: a query from `channel_members` joins
 * `workspace_members` on {@link membershipWorkspaceMember}, `channels` on
 * {@link membershipChannel}, left joins `conversation_people` on
 * {@link membershipConversationPeople} (only a conversation has a row),
 * and keeps the rows of {@link isListedMembershipFor}. These are the rows
 * `listChannelSequences` counts unread in, and the app badge
 * (`badgeCounts.ts`) with them, so the two never disagree.
 */

export const membershipWorkspaceMember = and(
  eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
  eq(workspaceMembers.userId, channelMembers.userId),
);

export const membershipChannel = and(
  eq(channels.id, channelMembers.channelId),
  eq(channels.workspaceId, channelMembers.workspaceId),
);

export const membershipConversationPeople = and(
  eq(conversationPeople.channelId, channelMembers.channelId),
  eq(conversationPeople.workspaceId, channelMembers.workspaceId),
  eq(conversationPeople.userId, channelMembers.userId),
);

/**
 * An active membership (a guest's end date not passed) of any channel, or
 * of a conversation {@link isListedFor} the person.
 */
export const isListedMembershipFor = (userId: string | AnyColumn) =>
  and(
    activeMember,
    or(eq(channels.kind, "channel"), and(eq(channels.kind, "conversation"), isListedFor(userId))),
  );

/**
 * Whether the conversation of the outer query's `channels` row has at
 * least one entry. Reads one row of the `(channel_id, sequence)` index.
 */
export const hasEntry = sql<boolean>`exists (
  select 1 from ${messages}
  where ${messages.workspaceId} = ${channels.workspaceId}
    and ${messages.channelId} = ${channels.id}
)`;

/**
 * Whether the conversation of the outer query's `channels` row is in the
 * routing note of the person whose `conversation_people` row is joined (see
 * the top of this file).
 */
export const isRoutedTo = sql<boolean>`(${conversationPeople.hiddenAfterSequence} = -1 or ${hasEntry})`;
