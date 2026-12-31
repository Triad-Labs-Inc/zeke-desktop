import {
  type AgentChannel,
  type AgentConnection,
  type AgentMessageSearch,
  type AgentWorkspace,
  type ChannelMessage,
  type Database,
  type DocAccess,
  getDoc,
  isSearchCursorOf,
  listAgentConversations,
  listChannelsOf,
  listDocBlocks,
  listDocs,
  listMessagesAfter,
  listMessagesBefore,
  listSpaceDocs,
  listSpaces,
  listThreadReplies,
  listPeopleForAgent,
  listWorkspacesOfAgent,
  readNamesForAgent,
  searchMessagesForAgent,
  type SearchPersonHitDetails,
} from "@zeke/db";
import { spaceDocsIn, spaceItemRow } from "@zeke/shared/agentSpaceReading";
import { docKinds } from "@zeke/shared/docRules";
import type { SearchCursor } from "@zeke/shared/Server";
import { Effect } from "effect";
import { toChannel } from "../channelLists.ts";
import type { DocRooms } from "../DocRooms.ts";
import { toMessage } from "../messageWire.ts";
import { toWireMessageHit } from "../searchRoutes.ts";
import { toSpaceSummary } from "../spaceRoutes.ts";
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

/** Without its link that opens only in Zeke's own windows. */
const itemRow = (...of: Parameters<typeof spaceItemRow>) => {
  const { markdownLink: _markdownLink, ...row } = spaceItemRow(...of);
  return row;
};

/** A Yjs document nobody wrote in. */
const nothingWritten = new Uint8Array([0, 0]);

export interface AgentReadsDeps {
  readonly database: Database["Service"];
  /** Of the links to docs. */
  readonly origin: string;
  /** What a doc's room holds. */
  readonly readSnapshot: DocRooms["Service"]["readSnapshot"];
}

export const makeAgentReads = ({ database, origin, readSnapshot }: AgentReadsDeps) => {
  const run = runOn(database);
  // Checked a moment ago in this call; trying again gives the plain refusal.
  const lost = () => Effect.fail(workspacesUnavailable);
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

    /** The person's Spaces, and what is in them or in one of them, the last edited first. */
    inSpaces: ({ member }: AgentWorkspace, space?: SpaceAccess) =>
      run(
        Effect.all(
          [
            listSpaces(member),
            space === undefined
              ? Effect.map(listDocs(member, { kinds: docKinds }), ({ docs }) => docs)
              : listSpaceDocs(space, { kinds: docKinds }),
          ],
          { concurrency: 2 },
        ),
      ).pipe(
        Effect.map(([found, docs]) => {
          const spaces = found.map(toSpaceSummary);
          const newest = docs.toSorted((a, b) => b.editedAt.getTime() - a.editedAt.getTime());
          return {
            spaces,
            items: spaceDocsIn(newest.map(toDoc), spaces).map((doc) =>
              itemRow(doc, spaces, member.workspaceId, origin),
            ),
          };
        }),
        Effect.catchTags({ ...databaseFailures, NoSpaceAccess: lost }),
      ),

    /**
     * A doc with all it holds now, from its room. The copy in Postgres lags
     * and can keep words someone deleted, so it never stands in: `update` is
     * `null` when only that one is left.
     */
    spaceDoc: ({ member }: AgentWorkspace, access: DocAccess) =>
      Effect.gen(function* () {
        const [details, found, room] = yield* Effect.all(
          [run(getDoc(access)), run(listSpaces(member)), readSnapshot(access.docId)],
          { concurrency: 3 },
        );
        const spaces = found.map(toSpaceSummary);
        const [doc] = spaceDocsIn([toDoc(details)], spaces);
        if (doc === undefined) {
          return yield* lost();
        }
        const row = itemRow(doc, spaces, member.workspaceId, origin);
        const { title, formatVersion } = doc;
        if (room === null) {
          // Nobody opened it yet, unless something of it was copied to Postgres.
          const isNew = (yield* run(listDocBlocks(access))).length === 0;
          return { row, title, formatVersion, update: isNew ? nothingWritten : null };
        }
        if (
          room.workspaceId !== access.workspaceId ||
          room.docId !== access.docId ||
          room.kind !== access.docKind
        ) {
          yield* Effect.logWarning("A connected agent found another doc in a doc's room.");
          return { row, title, formatVersion, update: null };
        }
        return {
          row: { ...row, updatedAt: new Date(room.updatedAt).toISOString() },
          title,
          formatVersion: Math.max(formatVersion, room.formatVersion),
          update: room.update,
        };
      }).pipe(Effect.catchTags({ ...databaseFailures, NoDocAccess: lost })),
  };
};

export type AgentReads = ReturnType<typeof makeAgentReads>;
