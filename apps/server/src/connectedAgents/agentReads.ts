import {
  type AgentChannel,
  type AgentConnection,
  type AgentDocPlace,
  type AgentMessageSearch,
  type AgentSpaceDoc,
  type AgentWorkspace,
  type ChannelMessage,
  type Database,
  type DocAccess,
  countSpaceDocsForAgent,
  getSpaceDocForAgent,
  hasDocCopy,
  isSearchCursorOf,
  listAgentConversations,
  listChannelsOf,
  listMessagesAfter,
  listMessagesBefore,
  listOpenDocCommentIds,
  listSpaceDocsForAgent,
  listSpaces,
  listThreadReplies,
  listPeopleForAgent,
  listWorkspacesOfAgent,
  readNamesForAgent,
  searchMessagesForAgent,
  type SearchPersonHitDetails,
} from "@zeke/db";
import { personalRow, spaceItemRow, spaceRow } from "@zeke/shared/agentSpaceReading";
import { canCommentWithDocRole } from "@zeke/shared/docRules";
import type { SearchCursor } from "@zeke/shared/Server";
import { Effect } from "effect";
import { toChannel } from "../channelLists.ts";
import type { DocRooms } from "../DocRooms.ts";
import { toMessage } from "../messageWire.ts";
import { toWireMessageHit } from "../searchRoutes.ts";
import { databaseFailures, runOn, workspacesUnavailable } from "../Workspaces.ts";

/**
 * All that a tool may read (`agentTool.ts` hands it over). Each takes what
 * the access layer checked in this very call, never an id. None of them
 * marks anything as read: the person has not seen it.
 */

const toPlacedMessage = (message: ChannelMessage) => ({
  ...toMessage(message, true),
  position: message.position,
});

/** Without its link, which opens only in Zeke's own windows. */
const forOutside = <Row extends { readonly markdownLink?: string | undefined }>({
  markdownLink: _markdownLink,
  ...row
}: Row) => row;

const itemRow = (doc: AgentSpaceDoc, { member }: AgentWorkspace, origin: string) =>
  forOutside(
    spaceItemRow(
      {
        ...doc,
        spaceFolderId: doc.folder?.id ?? null,
        editedAt: { epochMilliseconds: doc.editedAt.getTime() },
      },
      doc.spaceId === null || doc.spaceName === null
        ? []
        : [
            {
              id: doc.spaceId,
              name: doc.spaceName,
              folders: doc.folder === null ? [] : [doc.folder],
            },
          ],
      member.workspaceId,
      origin,
    ),
  );

/** A Yjs document nobody wrote in. */
const nothingWritten = new Uint8Array([0, 0]);

export interface AgentReadsDeps {
  readonly database: Database["Service"];
  /** Of the links to docs. */
  readonly origin: string;
  /** What a doc's room holds. */
  readonly readSnapshot: DocRooms["Service"]["readSnapshot"];
}

/** Checked a moment ago in this call; trying again gives the plain refusal. */
const lost = () => Effect.fail(workspacesUnavailable);

export const makeAgentReads = ({ database, origin, readSnapshot }: AgentReadsDeps) => {
  const run = runOn(database);
  return {
    /** Those the agent may work in now, and whether the person has others. */
    workspaces: (connection: AgentConnection) =>
      run(listWorkspacesOfAgent(connection)).pipe(
        Effect.map((all) => {
          const usable = all.filter(({ allowed, turnedOff }) => allowed && !turnedOff);
          return { usable, hasOthers: usable.length < all.length };
        }),
        Effect.catchTags(databaseFailures),
      ),

    /** The channels the person is in, and the DMs opened to this agent. */
    channels: (workspace: AgentWorkspace) =>
      run(
        Effect.all([listChannelsOf(workspace.member), listAgentConversations(workspace)], {
          concurrency: 2,
        }),
      ).pipe(
        Effect.map(([channels, conversations]) => ({
          channels: channels.map(toChannel),
          conversations,
        })),
        Effect.catchTags(databaseFailures),
      ),

    /** The DMs opened to this agent, by id. */
    conversations: (workspace: AgentWorkspace) =>
      run(listAgentConversations(workspace)).pipe(
        Effect.map((all) => new Map(all.map((each) => [each.id, each]))),
        Effect.catchTags(databaseFailures),
      ),

    /** For a guest's agent, only who shares a channel or an opened DM with them. */
    people: (
      workspace: AgentWorkspace,
      page: { readonly name: string; readonly limit: number; readonly cursor?: SearchCursor },
    ) =>
      run(listPeopleForAgent(workspace, page)).pipe(
        Effect.map(({ hits, nextCursor }) => ({
          people: hits.filter((hit): hit is SearchPersonHitDetails => hit.kind === "person"),
          nextCursor,
        })),
        Effect.catchTags(databaseFailures),
      ),

    /** Whether a cursor an agent gave could be one this search gave. */
    isCursorOf: (tab: "messages" | "people", cursor: SearchCursor) =>
      isSearchCursorOf(tab, "newest", cursor),

    /** The names, by id, of those of `userIds` whom {@link people} would give. */
    names: (workspace: AgentWorkspace, userIds: ReadonlyArray<string>) =>
      run(readNamesForAgent(workspace, userIds)).pipe(Effect.catchTags(databaseFailures)),

    search: (workspace: AgentWorkspace, search: AgentMessageSearch) =>
      run(searchMessagesForAgent(workspace, search)).pipe(
        Effect.map(({ hits, nextCursor }) => ({
          hits: hits.flatMap((hit) => (hit.kind === "message" ? [toWireMessageHit(hit)] : [])),
          nextCursor,
        })),
        Effect.catchTags(databaseFailures),
      ),

    /** The newest messages, or those before a position, without the threads' replies. */
    messagesBefore: (
      { access }: AgentChannel,
      page: { readonly before: number | undefined; readonly limit: number },
    ) =>
      run(listMessagesBefore(access, { ...page, by: "position" })).pipe(
        Effect.map(({ messages, hasMore }) => ({
          messages: messages.map(toPlacedMessage),
          hasMore,
        })),
        Effect.catchTags({ ...databaseFailures, NoChannelAccess: lost }),
      ),

    /** The messages after a position, the threads' replies included. */
    messagesAfter: (
      { access }: AgentChannel,
      page: { readonly after: number; readonly limit: number },
    ) =>
      run(listMessagesAfter(access, { ...page, by: "position" })).pipe(
        Effect.map(({ messages, hasMore }) => ({
          messages: messages.map(toPlacedMessage),
          hasMore,
        })),
        Effect.catchTags({ ...databaseFailures, NoChannelAccess: lost }),
      ),

    /** A message of this channel with a page of its replies; `undefined` for any other id. */
    thread: (
      { access }: AgentChannel,
      page: {
        readonly parentMessageId: string;
        readonly before: number | undefined;
        readonly limit: number;
      },
    ) =>
      run(listThreadReplies(access, { ...page, by: "position" })).pipe(
        Effect.map(({ parent, replies, hasMore }) => ({
          parent: toPlacedMessage(parent),
          replies: replies.map(toPlacedMessage),
          hasMore,
        })),
        Effect.catchTags({
          ...databaseFailures,
          NoChannelAccess: lost,
          ParentMessageNotFound: () => Effect.undefined,
        }),
      ),

    /** Personal, then the Spaces the person is in, by name, each with how many items it holds. */
    spaces: (workspace: AgentWorkspace) =>
      run(
        Effect.all([listSpaces(workspace.member), countSpaceDocsForAgent(workspace)], {
          concurrency: 2,
        }),
      ).pipe(
        Effect.map(([spaces, held]) => [
          personalRow(held.personal),
          ...spaces.map((space) => forOutside(spaceRow(space, held.spaces.get(space.id) ?? 0))),
        ]),
        Effect.catchTags(databaseFailures),
      ),

    /** What is in all of those, or in one of them, the last edited first. */
    spaceItems: (
      workspace: AgentWorkspace,
      page: {
        readonly place: AgentDocPlace | undefined;
        readonly limit: number;
        readonly after: Pick<AgentSpaceDoc, "id" | "editedAt"> | undefined;
      },
    ) =>
      run(listSpaceDocsForAgent(workspace, page)).pipe(
        Effect.map(({ docs, hasMore }) => ({
          items: docs.map((doc) => itemRow(doc, workspace, origin)),
          last: hasMore ? docs.at(-1) : undefined,
        })),
        Effect.catchTags(databaseFailures),
      ),

    /**
     * A doc with all it holds now, from its room. The copy in Postgres lags
     * and can keep words someone deleted, so it never stands in: `update` is
     * `null` when only that one is left. What the person may see of it is by
     * the role read here, not the one `access` was found with.
     */
    spaceDoc: (workspace: AgentWorkspace, access: DocAccess) =>
      Effect.gen(function* () {
        const [doc, room, comments] = yield* Effect.all(
          [
            run(getSpaceDocForAgent(workspace, access)),
            readSnapshot(access.docId),
            access.docKind === "doc" ? run(listOpenDocCommentIds(access)) : Effect.succeed([]),
          ],
          { concurrency: 3 },
        );
        const row = itemRow(doc, workspace, origin);
        const { title, formatVersion } = doc;
        const openComments = new Set(canCommentWithDocRole(doc.role) ? comments : []);
        if (room === null) {
          // Nobody opened it yet, unless something of it was copied to Postgres.
          const update = (yield* run(hasDocCopy(access))) ? null : nothingWritten;
          return { row, title, formatVersion, openComments, update };
        }
        if (
          room.workspaceId !== access.workspaceId ||
          room.docId !== access.docId ||
          room.kind !== access.docKind
        ) {
          yield* Effect.logWarning("A connected agent found another doc in a doc's room.");
          return { row, title, formatVersion, openComments, update: null };
        }
        return {
          row: { ...row, updatedAt: new Date(room.updatedAt).toISOString() },
          title,
          openComments,
          formatVersion: Math.max(formatVersion, room.formatVersion),
          update: room.update,
        };
      }).pipe(Effect.catchTags({ ...databaseFailures, NoDocAccess: lost })),
  };
};

export type AgentReads = ReturnType<typeof makeAgentReads>;
