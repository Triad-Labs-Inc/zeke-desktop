import { WorkspaceRole } from "@zeke/shared";
import { Schema } from "effect";

/**
 * What the Worker and a room exchange besides RPC arguments, and what the
 * room keeps on each WebSocket. Both sides are this one Worker's bundle; the
 * room is reachable only through the Worker, which drops anything the
 * client sent under {@link connectionHeader} before forwarding.
 */

/**
 * The header on the upgrade request the Worker forwards to a room: the
 * JSON of a {@link RoomConnectRequest}. Its size grows with the person's
 * channels (about 40 bytes each), far below a request header's limit for
 * any realistic channel list.
 */
export const connectionHeader = "x-zeke-live-connection";

/** A routing note as it crosses to the room and is stored there. Times are epoch milliseconds. */
export const RoomMemberSchema = Schema.Struct({
  userId: Schema.String,
  role: WorkspaceRole,
  accessEndsAt: Schema.NullOr(Schema.Finite),
  channelIds: Schema.Array(Schema.String),
});

/** Who is connecting: their note, read from Postgres by the Worker, and their session. */
export const RoomConnectRequest = Schema.Struct({
  note: RoomMemberSchema,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
});

export type RoomConnectRequest = typeof RoomConnectRequest.Type;

export const decodeConnectRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(RoomConnectRequest),
);

export const encodeConnectRequest = Schema.encodeSync(Schema.fromJsonString(RoomConnectRequest));

/**
 * What the room keeps on each WebSocket (`setAttachment`), so it survives
 * hibernation: everything about the connection but the person's channels,
 * which can outgrow the attachment's 2,048 bytes and are stored per person
 * in the room's storage (`Room.ts`). A few hundred bytes at most.
 */
export const ConnectionAttachment = Schema.Struct({
  connectionId: Schema.String,
  userId: Schema.String,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  checkedAt: Schema.Finite,
  viewing: Schema.NullOr(Schema.String),
  presence: Schema.Literals(["online", "away"]),
});
