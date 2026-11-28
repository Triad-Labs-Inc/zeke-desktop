import { WorkspaceRole } from "@zeke/shared";
import { Schema } from "effect";

/**
 * The shapes the Worker and a room exchange besides plain RPC arguments,
 * and what the room keeps on each WebSocket and in its storage: one Schema
 * each, and the types `roomRouting.ts` works with come from them. Both
 * sides are this one Worker's bundle; the room is reachable only through
 * the Worker, which drops anything the client sent under
 * {@link connectionHeader} before forwarding.
 */

/**
 * The header on the upgrade request the Worker forwards to a room: the
 * JSON of a {@link RoomConnectRequest}. Its size grows with the person's
 * channels (about 40 bytes each), far below a request header's limit for
 * any realistic channel list.
 */
export const connectionHeader = "x-zeke-live-connection";

/**
 * What the room knows about one person: their routing note, as the Worker
 * read it from Postgres. Times are epoch milliseconds. Stored in the room
 * under {@link memberKey}.
 */
export const RoomMember = Schema.Struct({
  userId: Schema.String,
  role: WorkspaceRole,
  /** A guest's end date, or `null`. */
  accessEndsAt: Schema.NullOr(Schema.Finite),
  /** The channels they are in. */
  channelIds: Schema.Array(Schema.String),
  /**
   * When the read that made the note was taken, by Postgres' clock: the
   * room keeps the newer of two notes (see `roomRouting.ts`).
   */
  readAt: Schema.Finite,
});

export type RoomMember = typeof RoomMember.Type;

/**
 * One open WebSocket, kept as its attachment (`setAttachment`) so it
 * survives hibernation. Times are epoch milliseconds. Everything about the
 * connection but the person's channels, which can outgrow the attachment's
 * 2,048 bytes and are kept per person ({@link RoomMember}). A few hundred
 * bytes at most.
 */
export const RoomConnection = Schema.Struct({
  /** Made by the room when the connection opens. */
  connectionId: Schema.String,
  userId: Schema.String,
  /** The id of the session it was opened with: never the token. */
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  /** When the Worker last read this person's note for this session (room clock). */
  checkedAt: Schema.Finite,
  /** The channel the app says is on screen. */
  viewing: Schema.NullOr(Schema.String),
  presence: Schema.Literals(["online", "away"]),
});

export type RoomConnection = typeof RoomConnection.Type;

/**
 * Someone whose access ended, remembered for a while (see `roomRouting.ts`):
 * a note read before `readAt` (Postgres' clock) is about access they no
 * longer have. The room forgets it at `forgetAt` (the room's clock).
 * Stored under {@link removalKey}.
 */
export const RoomRemoval = Schema.Struct({
  userId: Schema.String,
  readAt: Schema.Finite,
  forgetAt: Schema.Finite,
});

export type RoomRemoval = typeof RoomRemoval.Type;

/** Where a person's routing note is stored in the room. */
export const memberKey = (userId: string) => `member:${userId}`;
export const memberKeyPrefix = "member:";

/** Where a person's removal is stored in the room. */
export const removalKey = (userId: string) => `removed:${userId}`;
export const removalKeyPrefix = "removed:";

/** Who is connecting: their note, read from Postgres by the Worker, and their session. */
export const RoomConnectRequest = Schema.Struct({
  note: RoomMember,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
});

export type RoomConnectRequest = typeof RoomConnectRequest.Type;

export const decodeConnectRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(RoomConnectRequest),
);

export const encodeConnectRequest = Schema.encodeSync(Schema.fromJsonString(RoomConnectRequest));

export const decodeStoredMember = Schema.decodeUnknownOption(RoomMember);

export const decodeStoredRemoval = Schema.decodeUnknownOption(RoomRemoval);
