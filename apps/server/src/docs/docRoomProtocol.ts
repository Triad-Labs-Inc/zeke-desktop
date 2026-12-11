import { DocRole } from "@zeke/shared";
import type { DocAccessRole } from "@zeke/shared/docRules";
import { Schema } from "effect";

/**
 * What the Worker and a doc's room exchange, and what the room keeps on
 * each WebSocket. As in `live/roomProtocol.ts`: what crosses a header or
 * an attachment has a Schema; the RPC arguments are plain types, since the
 * runtime passes them as they are. The room is reachable only through the
 * Worker, which drops every `x-zeke-*` header the client sent before
 * forwarding (`DocRooms.ts`).
 */

/** The header on the upgrade the Worker forwards to a doc's room: the JSON of a {@link DocRoomConnectRequest}. */
export const docConnectionHeader = "x-zeke-doc-connection";

/**
 * Who is connecting, as the Worker checked it: their session, and their
 * role on the doc and its stored format, read from Postgres just now.
 * `checkedAt` is when the Worker started that read (epoch milliseconds),
 * so the room can tell a read that predates a role change it heard of.
 */
export const DocRoomConnectRequest = Schema.Struct({
  workspaceId: Schema.String,
  docId: Schema.String,
  userId: Schema.String,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  role: DocRole,
  formatVersion: Schema.Int,
  checkedAt: Schema.Finite,
});

export type DocRoomConnectRequest = typeof DocRoomConnectRequest.Type;

export const decodeDocConnectRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(DocRoomConnectRequest),
);

export const encodeDocConnectRequest = Schema.encodeSync(
  Schema.fromJsonString(DocRoomConnectRequest),
);

/**
 * One open WebSocket, kept as its attachment so it survives hibernation:
 * a few hundred bytes, far under the runtime's 16 KB. Times are epoch
 * milliseconds by the room's clock.
 */
export const DocRoomAttachment = Schema.Struct({
  /** Made by the room when the connection opens. */
  connectionId: Schema.String,
  workspaceId: Schema.String,
  docId: Schema.String,
  userId: Schema.String,
  /** The id of the session it was opened with: never the token. */
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  role: DocRole,
  formatVersion: Schema.Int,
  connectedAt: Schema.Finite,
  /** When the Worker last checked this person's access for this session. */
  checkedAt: Schema.Finite,
});

export type DocRoomAttachment = typeof DocRoomAttachment.Type;

export const decodeDocRoomAttachment = Schema.decodeUnknownOption(DocRoomAttachment);

/**
 * What the check route hands the room: one person's session, checked
 * again, and their role on the doc now (`null` once they lost it), read
 * from `checkedAt` on (as {@link DocRoomConnectRequest}'s).
 */
export interface DocRoomCheck {
  readonly userId: string;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
  readonly role: DocAccessRole | null;
  readonly checkedAt: number;
}
