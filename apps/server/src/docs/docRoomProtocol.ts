import type { DocRolesWithSpace } from "@zeke/db";
import { DocKind, DocRole } from "@zeke/shared/Server";
import type { DocAccessRole } from "@zeke/shared/docRules";
import { Effect, Schema } from "effect";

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
 * `readAtMicros` is when Postgres read that role (its clock, epoch
 * microseconds, `DocAccess.readAtMicros`), so the room can tell a read
 * older than another it already has.
 */
export const DocRoomConnectRequest = Schema.Struct({
  workspaceId: Schema.String,
  docId: Schema.String,
  userId: Schema.String,
  /** The person's name, shown to the others in the doc (presence and cursors). */
  userName: Schema.String,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  role: DocRole,
  formatVersion: Schema.Int,
  readAtMicros: Schema.Int,
  /**
   * The Space the doc is in, read with the role, or `null`: the room
   * tells that Space's members how many people have it open. Missing from
   * a Worker from before Spaces: none, read at `0`, so it never overrides
   * a newer connection's read of the Space.
   */
  spaceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The doc's kind, read with the role. The room stores it at the first
   * connect and refuses any connect of another kind. Missing from a Worker
   * from before kinds: a prose doc.
   */
  kind: Schema.optionalKey(DocKind),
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
  /** The person's name as the Worker read it at connect, for presence. */
  userName: Schema.String,
  /** The id of the session it was opened with: never the token. */
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  role: DocRole,
  formatVersion: Schema.Int,
  connectedAt: Schema.Finite,
  /** When the Worker last checked this person's access for this session. */
  checkedAt: Schema.Finite,
  /** When Postgres read the role it holds (its clock, epoch microseconds). */
  roleReadAtMicros: Schema.Int,
  /**
   * The doc's Space as Postgres read it at `spaceReadAtMicros` (its
   * clock), or `null`: the room's Space is the newest read among its
   * connections (`docRoomSpaceCount.ts`). An attachment from before
   * Spaces has none, read at `0`.
   */
  spaceId: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  spaceReadAtMicros: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
});

export type DocRoomAttachment = typeof DocRoomAttachment.Type;

export const decodeDocRoomAttachment = Schema.decodeUnknownOption(DocRoomAttachment);

/**
 * What the check route hands the room: one person's session, checked
 * again, and their role on the doc now (`null` once they lost it), read
 * at `readAtMicros` (as {@link DocRoomConnectRequest}'s), with the doc's
 * stored format read with it, which the room only ever raises its own to.
 */
export interface DocRoomCheck {
  readonly userId: string;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
  readonly role: DocAccessRole | null;
  readonly readAtMicros: number;
  /** Optional while an older Worker during a rolling deploy calls a newer DocRoom DO. */
  readonly formatVersion?: number;
  /** The doc's Space, read with the role; missing from an older Worker. */
  readonly spaceId?: string | null;
}

/**
 * A write's read of roles on the doc (`accessChanged`), with the doc's
 * Space from the same select, which follows the clock read that gives
 * both their `readAtMicros`; `undefined` when the doc is gone or from an
 * older Worker.
 */
export type DocRoomAccessChange = DocRolesWithSpace;
