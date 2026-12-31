import { inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { AgentWorkspace } from "./agentConnections.ts";
import { type ChannelAccess, findChannelAccess, NoChannelAccess } from "./channels.ts";
import type { ConversationPersonDetails, ConversationSlackPersonDetails } from "./conversations.ts";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import {
  agentConnectionConversations,
  channelMembers,
  channels,
  isSlackDmChannel,
  slackChannels,
  slackLinks,
  slackWorkspaces,
  users,
  workspaceMembers,
} from "./schema.ts";
import {
  isPersonShownTo,
  type SearchCursorDetails,
  type SearchResultsDetails,
  searchWithin,
} from "./search.ts";
import { activeMemberCte, placeColumns, placeOf, type PlaceRow } from "./threadRowParts.ts";
import { type NotAWorkspaceMember, peopleKey, uuidShape } from "./workspaces.ts";

/**
 * What a connected agent reaches of its person's channels: those the person
 * is in (a public channel they never joined is not one, though they may read
 * it), and of their conversations only the ones they opened to this
 * connection. Decided inside each statement, so nothing else is ever read,
 * counted or paged over. An agent's own feature that names or finds a channel
 * goes through here; `findChannelAccess` alone says what the person may see,
 * which is more.
 */

/** Whether the conversation `channelId` is open to the connection. */
const isOpenTo = ({ connection, member }: AgentWorkspace, channelId: SQL): SQL => sql`exists (
  select 1 from ${agentConnectionConversations} as opened
  where opened.connection_id = ${connection.id} and opened.channel_id = ${channelId}
    and opened.user_id = ${member.userId} and opened.workspace_id = ${member.workspaceId}::uuid
)`;

/** Over `place` (the channel) and `own` (the person's row in it, if any). */
export const isReachedBy = (workspace: AgentWorkspace): SQL =>
  sql`(own.user_id is not null and (place.kind = 'channel' or ${isOpenTo(workspace, sql`place.id`)}))`;

/** What names a conversation and says who reads it, without its last message or counts. */
export interface AgentConversation {
  readonly id: string;
  readonly people: ReadonlyArray<ConversationPersonDetails>;
  readonly slackPeople: ReadonlyArray<
    Pick<ConversationSlackPersonDetails, "id" | "name" | "external" | "company">
  >;
  /** Whether it is the person's own notes, and not one the others left. */
  readonly isNotes: boolean;
  /** `null` while it is only in Zeke. */
  readonly slack: { readonly external: boolean } | null;
}

/** A channel or an opened conversation, with what names it. */
export type AgentChannel =
  | { readonly kind: "channel"; readonly access: ChannelAccess; readonly name: string }
  | {
      readonly kind: "conversation";
      readonly access: ChannelAccess;
      readonly conversation: AgentConversation;
    };

interface PlaceReachedRow extends PlaceRow {
  readonly is_notes: boolean;
  readonly slack_external: boolean | null;
}

const toAgentConversation = (row: PlaceReachedRow): AgentConversation => {
  const { channelId: id, people, slackPeople } = placeOf(row);
  const slack = row.slack_external === null ? null : { external: row.slack_external };
  return { id, people, slackPeople, isNotes: row.is_notes, slack };
};

/** The channels and opened conversations that match `filter`, over `place`. */
const selectReached = (workspace: AgentWorkspace, filter: SQL) =>
  Effect.gen(function* () {
    const { workspaceId, userId } = workspace.member;
    const rows = yield* drizzleOf(yield* Database)
      .execute<PlaceReachedRow>(
        sql`select ${placeColumns}, coalesce(place.people_key = ${peopleKey([userId])}, false) as is_notes,
            (select bool_or(${slackChannels.isShared}) from ${slackLinks}
              join ${slackWorkspaces} on ${slackWorkspaces.workspaceId} = ${slackLinks.workspaceId}
                and ${slackWorkspaces.status} = 'connected'
              join ${slackChannels} on ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
                and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
                and ${isSlackDmChannel}
              where ${slackLinks.workspaceId} = place.workspace_id
                and ${slackLinks.channelId} = place.id and ${slackLinks.status} = 'active'
            ) as slack_external
          from ${channelMembers} as own
          join ${channels} as place
            on place.id = own.channel_id and place.workspace_id = own.workspace_id
          where own.workspace_id = ${workspaceId}::uuid and own.user_id = ${userId}
            and ${filter} and ${isReachedBy(workspace)}
          order by place.created_at desc, place.id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return [...rows];
  });

/** The conversations open to the connection, the last started first. */
export const listAgentConversations = (
  workspace: AgentWorkspace,
): Effect.Effect<ReadonlyArray<AgentConversation>, DatabaseError, Database> =>
  selectReached(workspace, sql`place.kind = 'conversation'`).pipe(
    Effect.map((rows) => rows.map(toAgentConversation)),
    Effect.withSpan("listAgentConversations"),
  );

/**
 * The channel check for an agent: the channel or opened conversation of that
 * id, or the channel of that name. Everything else is the one
 * {@link NoChannelAccess}, a conversation that is not open included.
 */
export const findAgentChannel = (
  workspace: AgentWorkspace,
  idOrName: string,
): Effect.Effect<AgentChannel, NotAWorkspaceMember | NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (idOrName.includes("\u0000")) {
      return yield* new NoChannelAccess();
    }
    const [row] = yield* selectReached(
      workspace,
      uuidShape.test(idOrName)
        ? sql`place.id = ${idOrName}::uuid`
        : sql`place.kind = 'channel' and place.name = ${idOrName}`,
    );
    if (row === undefined) {
      return yield* new NoChannelAccess();
    }
    const access = yield* findChannelAccess(workspace.member, row.channel_id);
    if (!access.isInChannel) {
      return yield* new NoChannelAccess();
    }
    const found: AgentChannel =
      row.channel_kind === "channel"
        ? { kind: "channel", access, name: row.channel_name ?? "" }
        : { kind: "conversation", access, conversation: toAgentConversation(row) };
    return found;
  }).pipe(Effect.withSpan("findAgentChannel"));

export interface AgentMessageSearch {
  readonly text: string;
  /** Only in this one, from {@link findAgentChannel}. */
  readonly channel?: AgentChannel | undefined;
  readonly authorUserId?: string | undefined;
  readonly limit: number;
  readonly cursor?: SearchCursorDetails | undefined;
}

/** `searchWorkspace`'s newest messages, of the channels and conversations the connection reaches. */
export const searchMessagesForAgent = (
  workspace: AgentWorkspace,
  { channel, ...search }: AgentMessageSearch,
): Effect.Effect<SearchResultsDetails, DatabaseError, Database> =>
  searchWithin(
    workspace.member,
    {
      ...search,
      tab: "messages",
      sort: "newest",
      channelId: channel?.access.channelId,
      hasFile: false,
      hasLink: false,
      fileType: "all",
    },
    isReachedBy(workspace),
  ).pipe(Effect.withSpan("searchMessagesForAgent"));

/**
 * The workspace's people by name, page by page, as `searchWorkspace` finds
 * them. For a guest's agent, those who share a channel with the guest or a
 * conversation open to it: a closed one is not to be told by its people.
 */
export const listPeopleForAgent = (
  workspace: AgentWorkspace,
  page: {
    readonly name: string;
    readonly limit: number;
    readonly cursor?: SearchCursorDetails | undefined;
  },
): Effect.Effect<SearchResultsDetails, DatabaseError, Database> =>
  searchWithin(
    workspace.member,
    {
      tab: "people",
      text: page.name,
      limit: page.limit,
      cursor: page.cursor,
      sort: "newest",
      hasFile: false,
      hasLink: false,
      fileType: "all",
    },
    isReachedBy(workspace),
  ).pipe(Effect.withSpan("listPeopleForAgent"));

/** The names, by id, of those of `userIds` whom {@link listPeopleForAgent} would list. */
export const readNamesForAgent = (
  workspace: AgentWorkspace,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const asked = userIds.filter((id) => !id.includes("\u0000"));
    if (asked.length === 0) {
      return new Map<string, string>();
    }
    const rows = yield* drizzleOf(yield* Database)
      .execute<{ readonly user_id: string; readonly name: string }>(
        sql`with ${activeMemberCte(workspace.member)}
          select ${users.id} as user_id, ${users.name} as name
          from me
          cross join ${workspaceMembers}
          join ${users} on ${users.id} = ${workspaceMembers.userId}
          where ${inArray(workspaceMembers.userId, asked)}
            and ${isPersonShownTo(workspace.member, isReachedBy(workspace))}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return new Map([...rows].map(({ user_id: userId, name }) => [userId, name]));
  }).pipe(Effect.withSpan("readNamesForAgent"));
