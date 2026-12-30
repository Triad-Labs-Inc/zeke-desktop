import { eq, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { AgentWorkspace } from "./agentConnections.ts";
import { type ChannelAccess, findChannelAccess, NoChannelAccess } from "./channels.ts";
import { type ConversationOfMember, selectConversations } from "./conversations.ts";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { agentConnectionConversations, channelMembers, channels } from "./schema.ts";
import { type SearchCursorDetails, type SearchResultsDetails, searchWithin } from "./search.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";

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

/** A channel or an opened conversation, with what names it. */
export type AgentChannel =
  | { readonly kind: "channel"; readonly access: ChannelAccess; readonly name: string }
  | {
      readonly kind: "conversation";
      readonly access: ChannelAccess;
      readonly conversation: ConversationOfMember;
    };

/** The conversations open to the connection, in the order of the person's list. */
export const listAgentConversations = (
  workspace: AgentWorkspace,
): Effect.Effect<ReadonlyArray<ConversationOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { workspaceId, userId } = workspace.member;
    return yield* selectConversations(
      drizzleOf(yield* Database),
      workspaceId,
      userId,
      isOpenTo(workspace, sql`${channels.id}`),
    );
  }).pipe(Effect.withSpan("listAgentConversations"));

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
    const { member } = workspace;
    if (idOrName.includes("\u0000")) {
      return yield* new NoChannelAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    const named = uuidShape.test(idOrName)
      ? sql`place.id = ${idOrName}::uuid`
      : sql`place.kind = 'channel' and place.name = ${idOrName}`;
    const { rows } = yield* drizzle
      .execute<{ readonly id: string; readonly name: string | null }>(
        sql`select place.id, place.name from ${channels} as place
          join ${channelMembers} as own
            on own.channel_id = place.id and own.user_id = ${member.userId}
              and own.workspace_id = ${member.workspaceId}::uuid
          where place.workspace_id = ${member.workspaceId}::uuid and ${named}
            and ${isReachedBy(workspace)}`,
        "objects",
      )
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.map((result) => ({ rows: [...result] })),
      );
    const [row] = rows;
    if (row === undefined) {
      return yield* new NoChannelAccess();
    }
    const access = yield* findChannelAccess(member, row.id);
    if (!access.isInChannel) {
      return yield* new NoChannelAccess();
    }
    if (access.kind === "channel" && row.name !== null) {
      return { kind: "channel", access, name: row.name } satisfies AgentChannel;
    }
    const [conversation] = yield* selectConversations(
      drizzle,
      member.workspaceId,
      member.userId,
      sql`${eq(channels.id, access.channelId)} and ${isOpenTo(workspace, sql`${channels.id}`)}`,
    );
    return conversation === undefined
      ? yield* new NoChannelAccess()
      : ({ kind: "conversation", access, conversation } satisfies AgentChannel);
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
