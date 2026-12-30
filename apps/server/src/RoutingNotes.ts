import {
  type ChannelAccess,
  type Database,
  findRoutingNote,
  listRoutingNotes,
  listRoutingNotesInWorkspace,
  listRoutingNotesOfChannel,
  type RoutingNote,
  type RoutingNotesRead,
  type WorkspaceMember,
} from "@zeke/db";
import type { WorkspaceNotFound, WorkspacesUnavailable } from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import type { RoomMember, RoomNotesRead } from "./live/roomProtocol.ts";
import { databaseFailures, runOn, workspaceNotFound, workspacesUnavailable } from "./Workspaces.ts";

/**
 * A note from `@zeke/db` as the room holds it: a guest's end date in epoch
 * milliseconds, and the read time in epoch microseconds, as Postgres keeps
 * it.
 */
const toRoomMember = (note: RoutingNote): RoomMember => ({
  userId: note.userId,
  role: note.role,
  accessEndsAt: note.accessEndsAt === null ? null : note.accessEndsAt.getTime(),
  channelIds: note.channelIds,
  conversationIds: note.conversationIds,
  spaceIds: note.spaceIds,
  readAtMicros: note.readAtMicros,
});

/** A read of the notes of `userIds` as the room holds it, with who had none. */
const toRead =
  (userIds: ReadonlyArray<string>) =>
  <E>(read: Effect.Effect<RoutingNotesRead, E>) =>
    read.pipe(
      Effect.map((notes): RoomNotesRead => {
        const withNote = new Set(notes.notes.map((note) => note.userId));
        return {
          readAtMicros: notes.readAtMicros,
          notes: notes.notes.map(toRoomMember),
          withoutNote: [...new Set(userIds)].filter((userId) => !withNote.has(userId)),
        };
      }),
    );

/**
 * The routing notes live delivery hands to a workspace's room: each
 * person's role, guest end date, channels and conversations, read from Postgres (see
 * `routingNotes.ts` in `@zeke/db`). The live routes and `tellRooms.ts` use
 * this service; `Server.ts` picks the implementation, and tests provide
 * their own.
 */
export class RoutingNotes extends Context.Service<
  RoutingNotes,
  {
    /**
     * The member's own note, read now. Fails with `WorkspaceNotFound` when
     * they are no longer an active member.
     */
    readonly forMember: (
      member: WorkspaceMember,
    ) => Effect.Effect<RoomMember, WorkspaceNotFound | WorkspacesUnavailable>;

    /**
     * The notes of those of `userIds` who are active members of the
     * workspace `scope` belongs to, and when they were read. Anyone else is
     * named in `withoutNote`: their access had ended by `readAtMicros`.
     */
    readonly forUsers: (
      scope: WorkspaceMember | ChannelAccess,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<RoomNotesRead, WorkspacesUnavailable>;

    /**
     * {@link forUsers} for work that acts for nobody (auto-sync of new
     * Slack channels): the workspace is `workspaceId`, an id read from our
     * rows, never from a request.
     */
    readonly forUsersInWorkspace: (
      workspaceId: string,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<RoomNotesRead, WorkspacesUnavailable>;

    /**
     * The notes of everyone who can reach the channel `access` names and is
     * an active member, read from our rows with who they are, and when
     * they were read. `withoutNote` is empty: nobody was named.
     */
    readonly forChannel: (
      access: ChannelAccess,
    ) => Effect.Effect<RoomNotesRead, WorkspacesUnavailable>;
  }
>()("@zeke/server/RoutingNotes") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = RoutingNotes.of({
    forMember: () => Effect.fail(workspacesUnavailable),
    forUsers: () => Effect.fail(workspacesUnavailable),
    forUsersInWorkspace: () => Effect.fail(workspacesUnavailable),
    forChannel: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return RoutingNotes.of({
      forMember: (member) =>
        run(findRoutingNote(member)).pipe(
          Effect.map(toRoomMember),
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
          }),
        ),

      forUsers: (scope, userIds) =>
        run(listRoutingNotes(scope, userIds)).pipe(
          toRead(userIds),
          Effect.catchTags(databaseFailures),
        ),

      forUsersInWorkspace: (workspaceId, userIds) =>
        run(listRoutingNotesInWorkspace({ workspaceId, userIds })).pipe(
          toRead(userIds),
          Effect.catchTags(databaseFailures),
        ),

      forChannel: (access) =>
        run(listRoutingNotesOfChannel(access)).pipe(
          Effect.map((read): RoomNotesRead => ({
            readAtMicros: read.readAtMicros,
            notes: read.notes.map(toRoomMember),
            withoutNote: [],
          })),
          Effect.catchTags(databaseFailures),
        ),
    });
  };
}
