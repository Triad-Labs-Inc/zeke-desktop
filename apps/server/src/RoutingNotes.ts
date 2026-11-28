import {
  type ChannelAccess,
  type Database,
  findRoutingNote,
  listRoutingNotes,
  type RoutingNote,
  type WorkspaceMember,
} from "@zeke/db";
import type { WorkspaceNotFound, WorkspacesUnavailable } from "@zeke/shared";
import { Context, Effect } from "effect";
import type { RoomMember } from "./live/roomProtocol.ts";
import { databaseFailures, runOn, workspaceNotFound, workspacesUnavailable } from "./Workspaces.ts";

/** A note from `@zeke/db` as the room holds it, with times in epoch milliseconds. */
const toRoomMember = (note: RoutingNote): RoomMember => ({
  userId: note.userId,
  role: note.role,
  accessEndsAt: note.accessEndsAt === null ? null : note.accessEndsAt.getTime(),
  channelIds: note.channelIds,
  readAt: note.readAt.getTime(),
});

/** One read of several people's notes: when it was taken (epoch milliseconds), and the notes found. */
export interface RoomNotesRead {
  readonly readAt: number;
  readonly notes: ReadonlyArray<RoomMember>;
}

/**
 * The routing notes live delivery hands to a workspace's room: each
 * person's role, guest end date and channels, read from Postgres (see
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
     * left out: their access ended before `readAt`.
     */
    readonly forUsers: (
      scope: WorkspaceMember | ChannelAccess,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<RoomNotesRead, WorkspacesUnavailable>;
  }
>()("@zeke/server/RoutingNotes") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = RoutingNotes.of({
    forMember: () => Effect.fail(workspacesUnavailable),
    forUsers: () => Effect.fail(workspacesUnavailable),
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
          Effect.map((read) => ({
            readAt: read.readAt.getTime(),
            notes: read.notes.map(toRoomMember),
          })),
          Effect.catchTags(databaseFailures),
        ),
    });
  };
}
