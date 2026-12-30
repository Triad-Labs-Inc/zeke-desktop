import { type DocAccessRole, type DocKind, docStartFormatVersion } from "@zeke/shared/docRules";
import {
  decodeDocSyncFrame,
  type DocSyncErrorCode,
  type DocSyncFrame,
  docCheckDeadlineSeconds,
  docHeartbeatSeconds,
  docMaxEncodedBytes,
  docMaxFrameBytes,
  docPing,
  docPong,
  docSyncCloseCodes,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { decodeYDocFromUpdate } from "@zeke/doc-format";
import { docUpdateClientIds } from "@zeke/doc-format/studioDocAgents";
import * as Y from "yjs";
import type { DocCommentMarkRequest } from "./docCommentAnchors.ts";
import type {
  DocRoomAccessChange,
  DocRoomAttachment,
  DocRoomCheck,
  DocRoomConnectRequest,
} from "./docRoomProtocol.ts";
import { docKindFormatOf } from "./docKindFormats.ts";
import { type DocProjectionDue, makeDocProjectionSchedule } from "./docProjectionSchedule.ts";
import { admitFrame, type FrameWindow } from "./docRoomFrameWindow.ts";
import { makeDocRoomPresence } from "./docRoomPresence.ts";
import { makeDocRoomSpaceCount, type SpaceCountReport } from "./docRoomSpaceCount.ts";
import { type DocSeedRequest, seedEmptyRoom } from "./docRoomSeeding.ts";
import { makeDocRoomAgentRuns } from "./docRoomAgentRuns.ts";
import type { AppendResult, DocRoomStorage } from "./docRoomStorage.ts";

/**
 * What a doc's room does, apart from Cloudflare: `DocRoom.ts` is the thin
 * Durable Object around it, and tests drive it directly. It is synchronous
 * end to end, as the room's SQLite storage and a WebSocket's `send` are.
 *
 * The rules:
 *
 * - The Worker decides who may connect and with which role
 *   (`docRoutes.ts`); the room trusts only that, never a frame.
 * - Anyone connected receives every stored update (`view`, `comment` and
 *   `edit` alike). Only `edit` may change the doc: a non-empty update from
 *   anyone else is refused with `read_only`, never stored, never relayed.
 *   An empty one (a viewer finishing the handshake) is ignored.
 * - An update is stored before it is relayed or acknowledged.
 * - The room holds one kind of document (`docs.kind`), stored from the
 *   Worker's read at the first connect; a connect of another kind is
 *   refused. Every kind syncs as plain Yjs updates; what the room reads in
 *   them (a stored format, comment marks) is its kind's
 *   (`docKindFormats.ts`).
 * - A comment's mark is the one change the room makes itself
 *   (`addCommentMark`), for a commenter the Worker checked: only its
 *   kind's anchor (`commentAnchors.apply`: a prose doc's formatting of the
 *   commented text, a deck's entry of where the comment stands), never a
 *   rewrite of the doc, so the commenter still gets no edit rights.
 * - An agent's operations on a prose doc or a whiteboard, and undoing them,
 *   are the other changes the room makes itself (`docRoomAgentRuns.ts`), for a person the
 *   Worker found may edit it just now. They go the way of any edit.
 * - A connection closes `checkAgain` once its last check is older than
 *   `docCheckDeadlineSeconds`, its session expires, or its heartbeat stops;
 *   `accessEnded` when a check or a write finds the person lost the doc;
 *   `docDeleted` when the doc is deleted.
 * - Presence (who is here, and their cursors) is memory only, never
 *   stored: see `docRoomPresence.ts`. For a doc in a Space, how many people
 *   are here also goes to the workspace's room, for the Space's members
 *   (`docRoomSpaceCount.ts`).
 * - After an edit the room sends a doc projection job (ids only) so the
 *   readable copy in Postgres catches up, when `docProjectionSchedule.ts`
 *   says it is due.
 * - Every role comes with when Postgres read it (`readAtMicros`, its one
 *   clock, so the Worker's and the room's clocks never matter). Connects,
 *   checks and a write's notices (`accessChanged`) reach the room in any
 *   order, and a read no newer than one the room already has is stale: it
 *   could hand back a role a write took away. A role is the person's, so
 *   each read of it goes to all their connections, whatever the session.
 *   A connection holds the read time of its role and takes only newer
 *   ones; the room also remembers
 *   the newest read of each person's role it heard of from a check or a
 *   notice, for a while. A stale check or notice is ignored; a stale
 *   connect closes `checkAgain` at once, so the app reads again.
 *
 * It never logs a doc's content or an id.
 */

/** One open WebSocket, as the core sees it. */
export interface DocSocket {
  readonly send: (frame: Uint8Array | string) => void;
  readonly close: (code: number, reason: string) => void;
  /** The socket's attachment, or `undefined` when it is unreadable. */
  readonly attachment: () => DocRoomAttachment | undefined;
  readonly setAttachment: (attachment: DocRoomAttachment) => void;
  /** When the runtime last answered this socket's ping by itself, if it did. */
  readonly lastPingAt: () => number | null;
}

/** Most frames a connection may send in a frame window (`docRoomFrameWindow.ts`): far above fast typing. */
export const maxFramesPerWindow = 120;

/**
 * The largest frame read as a cursor: two positions, a workbook's cells
 * with a typed value (`docMaxCursorEditingLength`, escaped), a deck's
 * slide with its selected objects (`docMaxCursorSlideObjects`) and caret,
 * or a whiteboard's selection (`docMaxCursorBoardItems`) and stroke
 * (`docMaxCursorStrokePoints`), and their JSON.
 */
export const maxCursorFrameBytes = 8192;

/** A connection whose heartbeat and frames stopped this long ago is closed. */
export const silentAfterMs = docHeartbeatSeconds * 3 * 1000;

/** Updates waiting this long since the last write are compacted by the alarm. */
export const idleCompactionMs = 60_000;

/**
 * How long the room remembers the newest read of someone's role it heard
 * of: longer than a connect can take from its Postgres read to the room
 * (`DocRooms.ts` bounds it at ten seconds or less).
 */
export const roleChangeMemoryMs = 60_000;

const checkDeadlineMs = docCheckDeadlineSeconds * 1000;

/** The room's editing copy as the projection reads it: never written by that read. */
export interface DocRoomSnapshot {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
  /** The doc's whole state as one Yjs update. */
  readonly update: Uint8Array;
  /** When the doc was last edited (epoch milliseconds). */
  readonly updatedAt: number;
  /**
   * The user id of who made that edit, `null` while none is recorded.
   * Missing from a room still on code from before it (a rolling deploy):
   * the projection then leaves `docs.edited_by_user_id` as it was.
   */
  readonly lastEditedBy?: string | null;
  readonly kind: DocKind;
}

const errorMessages: Record<DocSyncErrorCode, string> = {
  read_only: "You do not have edit access to this document.",
  doc_too_large: "This document has reached the size limit.",
  invalid_frame: "The room could not read this frame.",
};

export type { DocCommentMarkRequest } from "./docCommentAnchors.ts";

export type { DocSeedRequest } from "./docRoomSeeding.ts";

/**
 * The Worker raised the doc's stored format (its first image or link
 * preview): connections of an older format take the new one, so an app
 * that cannot read it turns read-only at once.
 */
export interface DocFormatChange {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
}

export interface OpenSocket {
  readonly socket: DocSocket;
  readonly attachment: DocRoomAttachment;
}

/**
 * The size past which the room adds no more comment marks: 85% of
 * `docMaxEncodedBytes`. Anyone who may comment can add marks, so without
 * this headroom they could fill the doc to its limit and lock its editors
 * out with `doc_too_large`.
 */
export const docMaxCommentMarkBytes = Math.floor(docMaxEncodedBytes * 0.85);

const sendEncoded = (socket: DocSocket, encoded: Uint8Array) => {
  try {
    socket.send(encoded);
  } catch {
    // A socket closing at this moment throws; it is gone either way.
  }
};

const send = (socket: DocSocket, frame: DocSyncFrame) =>
  sendEncoded(socket, encodeDocSyncFrame(frame));

const hello = (attachment: DocRoomAttachment): DocSyncFrame => ({
  kind: "Hello",
  protocolVersion: docSyncProtocolVersion,
  role: attachment.role,
  formatVersion: attachment.formatVersion,
  maxDocBytes: docMaxEncodedBytes,
});

const refuse = (socket: DocSocket, code: DocSyncErrorCode, clientSeq: number) =>
  send(
    socket,
    clientSeq > 0
      ? { kind: "Error", code, message: errorMessages[code], clientSeq }
      : { kind: "Error", code, message: errorMessages[code] },
  );

/** Whether a connection may open: `refused` when this room holds another doc, or its doc was deleted. */
export type DocRoomAdmission = { readonly kind: "admitted" } | { readonly kind: "refused" };

export type DocRoomCore = ReturnType<typeof makeDocRoomCore>;

/**
 * The core over `storage` and the open sockets `sockets` lists (after a
 * wake from hibernation, the runtime's list, with their attachments).
 * Memory holds only what may be lost on eviction: rate windows, when each
 * connection last sent a frame, the connections it closed, the newest
 * read of each person's role it heard of, when it last tried to compact,
 * and presence (`docRoomPresence.ts`).
 */
export const makeDocRoomCore = (input: {
  readonly storage: DocRoomStorage;
  readonly sockets: () => ReadonlyArray<DocSocket>;
}) => {
  const { storage } = input;
  const windows = new Map<string, FrameWindow>();
  const lastFrameAt = new Map<string, number>();
  // Closed by this room but maybe still listed by the runtime for a moment.
  const closed = new Set<string>();
  // The newest read of each person's role from a check or a notice, by
  // Postgres' clock, forgotten at `forgetAt` by the room's.
  const roleReads = new Map<string, { readAtMicros: number; forgetAt: number }>();
  // A deleted doc refuses connections until the room is evicted: a
  // connect checked just before the delete can arrive after it.
  let deleted = false;
  // So a compaction that throws is retried after a quiet spell, not at once.
  let compactTriedAt = 0;
  const projection = makeDocProjectionSchedule(storage);

  const openSockets = (): Array<OpenSocket> => {
    const result: Array<OpenSocket> = [];
    for (const socket of input.sockets()) {
      const attachment = socket.attachment();
      if (attachment !== undefined && !closed.has(attachment.connectionId)) {
        result.push({ socket, attachment });
      }
    }
    return result;
  };
  const hasOpenSockets = (): boolean => {
    for (const socket of input.sockets()) {
      const attachment = socket.attachment();
      if (attachment !== undefined && !closed.has(attachment.connectionId)) {
        return true;
      }
    }
    return false;
  };
  const presence = makeDocRoomPresence({ openSockets, send, sendEncoded });
  const spaceCount = makeDocRoomSpaceCount(() => openSockets().map((open) => open.attachment));

  /**
   * The doc's Space as Postgres read it at `readAtMicros`, on every open
   * connection that holds an older read of it.
   */
  const applySpace = (spaceId: string | null, readAtMicros: number) => {
    for (const open of openSockets()) {
      if (open.attachment.spaceReadAtMicros < readAtMicros) {
        open.socket.setAttachment({ ...open.attachment, spaceId, spaceReadAtMicros: readAtMicros });
      }
    }
  };

  /** Drops what memory holds for a connection that is closing or closed. */
  const forget = (connectionId: string) => {
    closed.add(connectionId);
    windows.delete(connectionId);
    presence.forget(connectionId);
    lastFrameAt.delete(connectionId);
  };

  const close = (open: OpenSocket, code: number, reason: string) => {
    forget(open.attachment.connectionId);
    try {
      open.socket.close(code, reason);
    } catch {
      // Already closing.
    }
  };

  /**
   * Sets a role read at `readAtMicros` on `open`, telling its app with a
   * fresh `Hello`; `null` closes it. A read no newer than the one `open`
   * holds changes nothing.
   */
  const applyRole = (
    open: OpenSocket,
    role: DocAccessRole | null,
    readAtMicros: number,
    changes: Partial<DocRoomAttachment>,
  ) => {
    if (readAtMicros <= open.attachment.roleReadAtMicros) {
      return;
    }
    if (role === null) {
      close(open, docSyncCloseCodes.accessEnded, "access ended");
      return;
    }
    const next: DocRoomAttachment = {
      ...open.attachment,
      ...changes,
      role,
      roleReadAtMicros: readAtMicros,
    };
    open.socket.setAttachment(next);
    if (role !== open.attachment.role) {
      send(open.socket, hello(next));
      presence.roleChanged({ socket: open.socket, attachment: next }, open.attachment.role);
    }
  };

  /**
   * Sets a role read at `readAtMicros` on every connection of `userId`: a
   * role is the person's, not one session's, so a read of it holds for
   * all their sessions. `changes` adds what one connection takes along.
   */
  const applyUserRole = (
    userId: string,
    role: DocAccessRole | null,
    readAtMicros: number,
    changes: (open: OpenSocket) => Partial<DocRoomAttachment> = () => ({}),
  ) => {
    for (const open of openSockets()) {
      if (open.attachment.userId === userId) {
        applyRole(open, role, readAtMicros, changes(open));
      }
    }
  };

  /** The kind of doc this room holds: a prose doc in a room from before kinds. */
  const roomKind = (): DocKind => storage.readMeta()?.kind ?? "doc";

  /**
   * Stores an edit `inspectUpdate` read, and sends it to every connection
   * but the one it came from.
   */
  const storeEdit = (
    update: Uint8Array,
    requiredFormatVersion: number,
    now: number,
    options: {
      readonly editedBy: string;
      readonly fromConnection?: string;
      readonly alongside?: () => void;
    },
  ): AppendResult["kind"] => {
    const { fromConnection, ...stored } = options;
    const { kind } = storage.append(update, now, stored);
    if (kind !== "stored") {
      return kind;
    }
    // Raise the room's format and notify EVERY connected peer with a lower
    // attachment format BEFORE relaying an update that introduces newer-format
    // nodes (or when meta was already bumped without notifying older sockets),
    // so older clients turn read-only before receiving it and cannot strip nodes.
    const targetFormat = Math.max(
      storage.readMeta()?.formatVersion ?? docStartFormatVersion,
      requiredFormatVersion,
    );
    if (targetFormat > docStartFormatVersion) {
      raiseFormat(targetFormat);
    }
    const encoded = encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update });
    for (const open of openSockets()) {
      if (open.attachment.connectionId !== fromConnection) {
        sendEncoded(open.socket, encoded);
      }
    }
    return kind;
  };

  const receiveUpdate = (open: OpenSocket, update: Uint8Array, clientSeq: number, now: number) => {
    const read = docKindFormatOf(roomKind()).inspectUpdate(update);
    if (read === null) {
      refuse(open.socket, "invalid_frame", clientSeq);
      return;
    }
    if (open.attachment.role !== "edit") {
      if (!read.empty) {
        refuse(open.socket, "read_only", clientSeq);
      }
      return;
    }
    if (!read.empty) {
      const { userId, connectionId } = open.attachment;
      const stored = storeEdit(update, read.requiredFormatVersion, now, {
        editedBy: userId,
        fromConnection: connectionId,
      });
      if (stored !== "stored") {
        refuse(open.socket, stored === "too_large" ? "doc_too_large" : "invalid_frame", clientSeq);
        return;
      }
      const kind = roomKind();
      if (kind === "doc" || kind === "whiteboard") {
        storage.agentRows.noteClients(docUpdateClientIds(update), userId, now);
      }
    }
    if (clientSeq > 0) {
      send(open.socket, { kind: "Ack", clientSeq });
    }
  };

  /** When `open` is due to close: its check deadline, its session's expiry, or its heartbeat's silence. */
  const closesAt = (open: OpenSocket) => {
    const heard = Math.max(
      open.attachment.connectedAt,
      open.socket.lastPingAt() ?? 0,
      lastFrameAt.get(open.attachment.connectionId) ?? 0,
    );
    return Math.min(
      open.attachment.checkedAt + checkDeadlineMs,
      open.attachment.sessionExpiresAt,
      heard + silentAfterMs,
    );
  };

  /** When the waiting updates are due to be compacted, or `undefined` when none wait. */
  const compactionAt = () => {
    const totals = storage.totals();
    if (totals.rows <= 1) {
      return undefined;
    }
    return Math.max(totals.lastWriteAt ?? 0, compactTriedAt) + idleCompactionMs;
  };

  /** When a projection job is due, or `undefined` when none is (`docProjectionSchedule.ts`). */
  const projectionAt = () => (deleted ? undefined : projection.dueAt(hasOpenSockets()));

  const compact = (now: number) => {
    compactTriedAt = now;
    storage.compact(now);
  };

  /** Whether a read of `userId`'s role made at `readAtMicros` is no newer than one the room heard of. */
  const isStale = (userId: string, readAtMicros: number, now: number) => {
    for (const [readUserId, read] of roleReads) {
      if (read.forgetAt <= now) {
        roleReads.delete(readUserId);
      }
    }
    const newest = roleReads.get(userId);
    return newest !== undefined && readAtMicros <= newest.readAtMicros;
  };

  /**
   * Raises the stored format the room and its connections hold to
   * `formatVersion`, telling each connection that held an older one with a
   * fresh `Hello`. Never lowers it: a doc's format only ever rises
   * (`raiseDocFormatVersion` in `@zeke/db`), so a lower one is a stale read.
   */
  const raiseFormat = (formatVersion: number) => {
    const meta = storage.readMeta();
    if (meta !== undefined && meta.formatVersion < formatVersion) {
      storage.writeMeta({ ...meta, formatVersion });
    }
    for (const open of openSockets()) {
      if (open.attachment.formatVersion < formatVersion) {
        const next: DocRoomAttachment = { ...open.attachment, formatVersion };
        open.socket.setAttachment(next);
        send(open.socket, hello(next));
      }
    }
  };

  /** Remembers a read of `userId`'s role made at `readAtMicros`, if it is the newest. */
  const heardRead = (userId: string, readAtMicros: number, now: number) => {
    if (!isStale(userId, readAtMicros, now)) {
      roleReads.set(userId, { readAtMicros, forgetAt: now + roleChangeMemoryMs });
    }
  };

  /**
   * Whether a connection to this doc may open here: the room records
   * which doc it holds, and its kind, on its first connection, and
   * refuses one for any other doc, workspace or kind from then on. A
   * room from before kinds takes the kind of its next connection.
   */
  const admit = (
    request: Pick<DocRoomConnectRequest, "workspaceId" | "docId" | "formatVersion" | "kind">,
    now: number,
  ): DocRoomAdmission => {
    if (deleted) {
      return { kind: "refused" };
    }
    const requestKind = request.kind ?? "doc";
    const meta = storage.readMeta();
    if (meta === undefined) {
      storage.writeMeta({
        workspaceId: request.workspaceId,
        docId: request.docId,
        formatVersion: request.formatVersion,
        updatedAt: now,
        kind: requestKind,
      });
      return { kind: "admitted" };
    }
    if (meta.workspaceId !== request.workspaceId || meta.docId !== request.docId) {
      return { kind: "refused" };
    }
    if (meta.kind === null) {
      storage.writeMeta({ ...meta, kind: requestKind });
    } else if (meta.kind !== requestKind) {
      return { kind: "refused" };
    }
    // Only ever up: a connect read before a raise the room already heard of is stale.
    if (meta.formatVersion < request.formatVersion) {
      storage.writeMeta({ ...meta, formatVersion: request.formatVersion });
    }
    return { kind: "admitted" };
  };

  const agentRuns = makeDocRoomAgentRuns({
    storage,
    admit: (doc, now) => admit(doc, now).kind === "admitted",
    isStale,
    store: (update, now, options) => {
      const read = docKindFormatOf(roomKind()).inspectUpdate(update);
      return read === null
        ? "invalid"
        : storeEdit(update, read.requiredFormatVersion, now, options);
    },
  });

  return {
    admit: (request: DocRoomConnectRequest, now: number) => admit(request, now),

    /** Agents' changes and undoing them; in the room of a prose doc or a whiteboard only. */
    agentRuns,

    /**
     * A WebSocket accepted for an admitted connection: keeps its attachment
     * and sends `Hello`, then the room's state vector, so the app answers
     * with what the room lacks. The app's own `SyncStep1` gets what it lacks.
     * A stale connect closes `checkAgain` at once instead. Otherwise the
     * newest read among the connect's and the person's other connections'
     * goes to all of them, and the newest Space read among all connections'
     * goes to every connection, so a close never brings back an older Space.
     * A connect is not remembered as the newest role read: that would close
     * a concurrent connect of theirs read a moment earlier, for nothing.
     */
    open: (socket: DocSocket, request: DocRoomConnectRequest, now: number) => {
      let role = request.role;
      let roleReadAtMicros = request.readAtMicros;
      // A connect from a Worker before Spaces reads no Space (`0`), so any real read wins.
      let spaceId = request.spaceId ?? null;
      let spaceReadAtMicros = request.spaceId === undefined ? 0 : request.readAtMicros;
      for (const other of openSockets()) {
        if (
          other.attachment.userId === request.userId &&
          other.attachment.roleReadAtMicros > roleReadAtMicros
        ) {
          role = other.attachment.role;
          roleReadAtMicros = other.attachment.roleReadAtMicros;
        }
        if (other.attachment.spaceReadAtMicros > spaceReadAtMicros) {
          spaceId = other.attachment.spaceId;
          spaceReadAtMicros = other.attachment.spaceReadAtMicros;
        }
      }
      const attachment: DocRoomAttachment = {
        connectionId: crypto.randomUUID(),
        workspaceId: request.workspaceId,
        docId: request.docId,
        userId: request.userId,
        sessionId: request.sessionId,
        sessionExpiresAt: request.sessionExpiresAt,
        role,
        formatVersion: Math.max(
          request.formatVersion,
          storage.readMeta()?.formatVersion ?? request.formatVersion,
        ),
        connectedAt: now,
        checkedAt: now,
        roleReadAtMicros,
        userName: request.userName,
        spaceId,
        spaceReadAtMicros,
      };
      socket.setAttachment(attachment);
      if (isStale(request.userId, request.readAtMicros, now)) {
        close({ socket, attachment }, docSyncCloseCodes.checkAgain, "check again");
        return attachment;
      }
      applyUserRole(request.userId, role, roleReadAtMicros);
      applySpace(spaceId, spaceReadAtMicros);
      send(socket, hello(attachment));
      if (attachment.formatVersion > docStartFormatVersion) {
        raiseFormat(attachment.formatVersion);
      }
      send(socket, {
        kind: "SyncStep1",
        stateVector: storage.readStateVector(),
      });
      // The role may have changed since: read the attachment `applyUserRole` left.
      presence.joined({ socket, attachment: socket.attachment() ?? attachment });
      return attachment;
    },

    /** One message from a client. */
    receive: (socket: DocSocket, message: string | ArrayBuffer | Uint8Array, now: number) => {
      const attachment = socket.attachment();
      if (attachment === undefined || closed.has(attachment.connectionId)) {
        try {
          socket.close(docSyncCloseCodes.checkAgain, "check again");
        } catch {
          // Already closing.
        }
        return;
      }
      const open = { socket, attachment };
      const connectionId = attachment.connectionId;
      lastFrameAt.set(connectionId, now);
      const bytes =
        typeof message === "string"
          ? undefined
          : message instanceof Uint8Array
            ? message
            : new Uint8Array(message);
      // A small frame is read first, so a cursor counts apart from the others.
      const small =
        bytes !== undefined && bytes.length <= maxCursorFrameBytes
          ? decodeDocSyncFrame(bytes)
          : undefined;
      const admitted =
        small?.kind === "Cursor"
          ? presence.receiveCursor(open, small, now)
          : admitFrame(windows, maxFramesPerWindow, connectionId, now);
      if (!admitted) {
        close(open, docSyncCloseCodes.policyViolation, "too many frames");
        presence.settle();
        return;
      }
      if (small?.kind === "Cursor") {
        return;
      }
      if (bytes === undefined) {
        if (message === docPing) {
          try {
            socket.send(docPong);
          } catch {
            // Closing.
          }
        } else {
          refuse(socket, "invalid_frame", 0);
        }
        return;
      }
      if (bytes.length > docMaxFrameBytes) {
        refuse(socket, "doc_too_large", 0);
        close(open, docSyncCloseCodes.policyViolation, "frame too large");
        presence.settle();
        return;
      }
      const frame = small === undefined ? decodeDocSyncFrame(bytes) : small;
      if (frame === null) {
        refuse(socket, "invalid_frame", 0);
        return;
      }
      switch (frame.kind) {
        case "SyncStep1": {
          let diff: Uint8Array;
          try {
            diff = storage.diffSnapshot(frame.stateVector);
          } catch {
            refuse(socket, "invalid_frame", 0);
            return;
          }
          send(socket, { kind: "SyncStep2", update: diff });
          return;
        }
        case "SyncStep2":
          receiveUpdate(open, frame.update, 0, now);
          return;
        case "Update":
          receiveUpdate(open, frame.update, frame.clientSeq, now);
          return;
        default:
          // `Hello`, `Error`, `Ack`, `Presence` and `RemoteCursor` only ever come
          // from the room; a `Cursor` was handled above.
          refuse(socket, "invalid_frame", 0);
      }
    },

    /**
     * The check route's fresh read of one person's access: its role holds
     * for all their connections, its session's expiry and check time for
     * that session's only.
     */
    check: (check: DocRoomCheck, now: number) => {
      if (isStale(check.userId, check.readAtMicros, now)) {
        return;
      }
      heardRead(check.userId, check.readAtMicros, now);
      applyUserRole(check.userId, check.role, check.readAtMicros, (open) =>
        open.attachment.sessionId === check.sessionId
          ? { checkedAt: now, sessionExpiresAt: check.sessionExpiresAt }
          : {},
      );
      if (check.role !== null && check.formatVersion !== undefined && !deleted) {
        raiseFormat(check.formatVersion);
      }
      if (check.role !== null && check.spaceId !== undefined) {
        applySpace(check.spaceId, check.readAtMicros);
      }
      presence.settle();
    },

    /**
     * The doc's stored format rose (`DocFormatChange`): the room's copy and
     * every connection of an older format take the new one, each told with
     * a fresh `Hello`, so an app that cannot read it turns read-only. `false`,
     * changing nothing, for a room that holds no doc or another one, or a
     * deleted doc; a room that holds no doc yet gets the format from its
     * first connect.
     */
    formatVersionChanged: (change: DocFormatChange): boolean => {
      if (deleted) {
        return false;
      }
      const meta = storage.readMeta();
      if (
        meta === undefined ||
        meta.workspaceId !== change.workspaceId ||
        meta.docId !== change.docId
      ) {
        return false;
      }
      raiseFormat(change.formatVersion);
      return true;
    },

    /** A write changed who has the doc: each person's role, read after it. */
    accessChanged: (changes: DocRoomAccessChange, now: number) => {
      const { readAtMicros } = changes;
      for (const change of changes.roles) {
        if (!isStale(change.userId, readAtMicros, now)) {
          heardRead(change.userId, readAtMicros, now);
          applyUserRole(change.userId, change.role, readAtMicros);
        }
      }
      if (changes.spaceId !== undefined) {
        applySpace(changes.spaceId, readAtMicros);
      }
      presence.settle();
    },

    /**
     * Marks the text a new comment is about, as the room's own change: the
     * Worker stored the comment and checked its author may comment. Builds
     * the doc from storage in a local Y.Doc, formats only the commented
     * text, then stores and relays just that update to every connection.
     * `false`, with nothing stored, for a room that holds no doc or
     * another one, a deleted doc, an anchor that marks no text, or a mark
     * that would take the doc past {@link docMaxCommentMarkBytes} (the
     * comment stays in Postgres, unanchored). A mark changes no block, so
     * it owes no projection and leaves the doc's edit time alone. A kind
     * whose format anchors no comments is `false` too; each kind writes
     * its own anchor (`commentAnchors.apply`).
     */
    addCommentMark: (mark: DocCommentMarkRequest, now: number): boolean => {
      const anchors = docKindFormatOf(roomKind()).commentAnchors;
      if (deleted || anchors === null) {
        return false;
      }
      const meta = storage.readMeta();
      if (
        meta === undefined ||
        meta.workspaceId !== mark.workspaceId ||
        meta.docId !== mark.docId
      ) {
        return false;
      }
      let update: Uint8Array | null;
      let ydoc: Y.Doc | undefined;
      try {
        ydoc = decodeYDocFromUpdate(storage.readSnapshot());
        update = anchors.apply(ydoc, mark, mark.commentId);
      } catch {
        return false;
      } finally {
        ydoc?.destroy();
      }
      if (
        update === null ||
        storage.append(update, now, { maxBytes: docMaxCommentMarkBytes, edit: false }).kind !==
          "stored"
      ) {
        return false;
      }
      const encoded = encodeDocSyncFrame({ kind: "Update", clientSeq: 0, update });
      for (const open of openSockets()) {
        sendEncoded(open.socket, encoded);
      }
      return true;
    },

    /**
     * Gives a brand-new doc's empty room its first state, for a copy of a
     * kept version or a seeded create ({@link seedEmptyRoom}); `false`
     * for a deleted doc.
     */
    seedSnapshot: (seed: DocSeedRequest, now: number): boolean =>
      !deleted && seedEmptyRoom(storage, seed, now),

    /** The doc was deleted: closes every connection and forgets the doc. */
    docDeleted: () => {
      deleted = true;
      for (const open of openSockets()) {
        close(open, docSyncCloseCodes.docDeleted, "doc deleted");
      }
      presence.reset();
      storage.destroy();
    },

    /** A socket closed by itself. The last one to go compacts what waits. */
    socketClosed: (socket: DocSocket, now: number) => {
      const attachment = socket.attachment();
      if (attachment !== undefined) {
        forget(attachment.connectionId);
      }
      presence.settle();
      if (!hasOpenSockets() && storage.totals().rows > 1) {
        compact(now);
      }
    },

    /** Closes what is due, and compacts updates that waited long enough or that nobody is editing. */
    alarm: (now: number) => {
      for (const open of openSockets()) {
        if (closesAt(open) <= now) {
          close(open, docSyncCloseCodes.checkAgain, "check again");
        }
      }
      presence.settle();
      const compactAt = compactionAt();
      if (compactAt !== undefined && (compactAt <= now || !hasOpenSockets())) {
        compact(now);
      }
    },

    /**
     * The projection job to send now, or `null` when none is due
     * (`docProjectionSchedule.ts`). The caller sends it, then reports
     * {@link projectionDone}.
     */
    takeProjection: (now: number): DocProjectionDue | null =>
      deleted ? null : projection.take(now, hasOpenSockets()),

    /** The job {@link takeProjection} gave was sent (`ok`) or could not be. */
    projectionDone: (due: DocProjectionDue, ok: boolean, now: number) =>
      projection.done(due, ok, now),

    /**
     * The head count to tell the workspace's room now, or `null` when none
     * is due (`docRoomSpaceCount.ts`); `immediate` skips the wait between
     * changes. The caller sends it, then reports {@link spaceCountDone}.
     */
    takeSpaceCount: (now: number, immediate = false): SpaceCountReport | null =>
      spaceCount.take(now, immediate),

    /** The report {@link takeSpaceCount} gave was told (`ok`) or could not be. */
    spaceCountDone: (report: SpaceCountReport, ok: boolean, now: number) =>
      spaceCount.done(report, ok, now),

    /** The editing copy, read only: `null` before the first connection or after a delete. */
    readSnapshot: (): DocRoomSnapshot | null => {
      if (deleted) {
        return null;
      }
      const meta = storage.readMeta();
      if (meta === undefined) {
        return null;
      }
      return {
        workspaceId: meta.workspaceId,
        docId: meta.docId,
        formatVersion: meta.formatVersion,
        update: storage.readSnapshot(),
        updatedAt: meta.updatedAt,
        lastEditedBy: meta.lastEditedBy,
        kind: roomKind(),
      };
    },

    /**
     * When the alarm should fire next, or `null` when nothing is due: no
     * open connection, nothing to compact, no projection job and no head
     * count waiting,
     * so the room can stay asleep.
     */
    nextAlarmAt: (): number | null => {
      const due = openSockets().map(closesAt);
      const compactAt = compactionAt();
      if (compactAt !== undefined) {
        due.push(compactAt);
      }
      const projectAt = projectionAt();
      if (projectAt !== undefined) {
        due.push(projectAt);
      }
      const countAt = spaceCount.dueAt();
      if (countAt !== undefined) {
        due.push(countAt);
      }
      return due.length === 0 ? null : Math.min(...due);
    },
  };
};
