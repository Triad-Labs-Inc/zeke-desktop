import type { ChannelAccess, SentMessage, WorkspaceMember } from "@zeke/db";
import { Effect, Option } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * What the routes tell a workspace's room after a write succeeds, so the
 * room can tell the connected apps. Each function here never fails and
 * returns without waiting for the room (`Rooms.tell`): a lost notice heals
 * by itself, since the change is saved and the app catches up at its next
 * notice, reload or check.
 *
 * Where a write changes what someone may hear (their channels or role),
 * their routing note is read again from Postgres here, before the room is
 * told, with the time of that read, so the room can keep the newest note
 * whatever order commands arrive in. If that read fails, the room still
 * tells them to reload, and keeps the older note until their next check,
 * at most `liveCheckDeadlineSeconds`.
 */

/** A message was saved: the channel's latest sequence, and whether the channel is public. */
export const tellMessageSent = (access: ChannelAccess, sent: SentMessage) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelMessage",
      channelId: access.channelId,
      sequence: sent.latestSequence,
      isPublic: access.visibility === "public",
    });
  });

/**
 * The channels or the role of `userIds` changed in the workspace `scope`
 * belongs to: hand the room their notes, read now, and tell them their
 * channel list changed. With `inChannel`, everyone in that channel hears
 * it too (someone joined or left it, so its people list changed). With
 * `membersChanged`, tell everyone the members changed too. Anyone of
 * `userIds` who is no longer an active member has no note: their
 * connections are closed.
 */
export const tellNotesChanged = (
  scope: WorkspaceMember | ChannelAccess,
  userIds: ReadonlyArray<string>,
  options: { readonly membersChanged: boolean; readonly inChannel?: string },
) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    // A failed read is logged by the service; the room still tells them to
    // reload, and keeps the older notes until the next check.
    const read = yield* (yield* RoutingNotes).forUsers(scope, userIds).pipe(Effect.option);
    yield* rooms.tell(scope.workspaceId, {
      kind: "NotesRefreshed",
      notes: Option.isSome(read) ? read.value.notes : [],
      channelsChangedFor: userIds,
      inChannel: options.inChannel ?? null,
      membersChanged: options.membersChanged,
    });
    if (Option.isNone(read)) {
      return;
    }
    const withNote = new Set(read.value.notes.map((note) => note.userId));
    const withoutNote = userIds.filter((userId) => !withNote.has(userId));
    if (withoutNote.length > 0) {
      yield* rooms.tell(scope.workspaceId, {
        kind: "AccessEnded",
        userIds: withoutNote,
        readAt: read.value.readAt,
      });
    }
  });

/** A channel was renamed: everyone in it, and the person who renamed it, reload their channels. */
export const tellChannelRenamed = (access: ChannelAccess) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelsChanged",
      userIds: [access.userId],
      inChannel: access.channelId,
    });
  });

/**
 * Someone left or was removed: their connections close, and everyone else
 * reloads the members. Their note is read once more, which finds none, for
 * the time the room needs to tell this removal from an older or newer note
 * (see `roomRouting.ts`); if that read fails, the room closes their
 * connections all the same.
 */
export const tellAccessEnded = (member: WorkspaceMember, userId: string) =>
  Effect.gen(function* () {
    const read = yield* (yield* RoutingNotes).forUsers(member, [userId]).pipe(Effect.option);
    yield* (yield* Rooms).tell(member.workspaceId, {
      kind: "AccessEnded",
      userIds: [userId],
      readAt: Option.isSome(read) ? read.value.readAt : null,
    });
  });

/**
 * Someone accepted an invite to the workspace `workspaceId` names, an id
 * the accept read from our rows: everyone reloads the members, and the new
 * member's note goes to the room. Their membership is read again first, as
 * every workspace call does, which also proves the id.
 */
export const tellInviteAccepted = (user: SignedInUser, workspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* (yield* Workspaces).memberOf(user, workspaceId).pipe(Effect.option);
    if (Option.isSome(member)) {
      yield* tellNotesChanged(member.value, [user.id], { membersChanged: true });
    }
  });

/**
 * A session signed out: the rooms of the person's workspaces close the
 * connections opened with it. Their workspaces are read from our rows.
 */
export const tellSessionEnded = (user: SignedInUser, sessionId: string) =>
  Effect.gen(function* () {
    const workspaces = yield* (yield* Workspaces).list(user).pipe(Effect.option);
    if (Option.isNone(workspaces)) {
      // Logged by the workspace query. The signed-out session can no longer
      // pass a check, so the rooms close its connections at the check
      // deadline (`liveCheckDeadlineSeconds`).
      return;
    }
    const rooms = yield* Rooms;
    for (const workspace of workspaces.value) {
      yield* rooms.tell(workspace.id, { kind: "SessionEnded", sessionId });
    }
  });
