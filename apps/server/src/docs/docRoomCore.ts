import type { DocAccessRole } from "@zeke/shared/docRules";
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
import * as Y from "yjs";
import type { DocRoleNow } from "@zeke/db";
import type { DocRoomAttachment, DocRoomCheck, DocRoomConnectRequest } from "./docRoomProtocol.ts";
import { type DocRoomStorage, readYjsUpdate } from "./docRoomStorage.ts";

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
 * - A connection closes `checkAgain` once its last check is older than
 *   `docCheckDeadlineSeconds`, its session expires, or its heartbeat stops;
 *   `accessEnded` when a check or a write finds the person lost the doc;
 *   `docDeleted` when the doc is deleted.
 * - A connect or a check read from Postgres before a write's notice about
 *   that person reached the room (`accessChanged`) is stale: it could hand
 *   back a role the write took away. A stale check is ignored; a stale
 *   connection closes `checkAgain` at once, so the app reads again.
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

/** Most frames a connection may send in {@link frameWindowMs}: far above fast typing. */
export const maxFramesPerWindow = 120;
export const frameWindowMs = 5_000;

/** A connection whose heartbeat and frames stopped this long ago is closed. */
export const silentAfterMs = docHeartbeatSeconds * 3 * 1000;

/** Updates waiting this long since the last write are compacted by the alarm. */
export const idleCompactionMs = 60_000;

/**
 * How long the room remembers when a write changed someone's role: longer
 * than a connect or a check can take from its Postgres read to the room
 * (`DocRooms.ts` bounds both at ten seconds or less).
 */
export const roleChangeMemoryMs = 60_000;

const checkDeadlineMs = docCheckDeadlineSeconds * 1000;

const errorMessages: Record<DocSyncErrorCode, string> = {
  read_only: "You do not have edit access to this document.",
  doc_too_large: "This document has reached the size limit.",
  invalid_frame: "The room could not read this frame.",
};

interface OpenSocket {
  readonly socket: DocSocket;
  readonly attachment: DocRoomAttachment;
}

interface FrameWindow {
  startedAt: number;
  count: number;
}

const send = (socket: DocSocket, frame: DocSyncFrame) => {
  try {
    socket.send(encodeDocSyncFrame(frame));
  } catch {
    // A socket closing at this moment throws; it is gone either way.
  }
};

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
 * connection last sent a frame, the connections it closed, when a write
 * last changed each person's role, and when it last tried to compact.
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
  // When a write's notice last changed each person's role, by the room's clock.
  const roleChangedAt = new Map<string, number>();
  // A deleted doc refuses connections until the room is evicted: a
  // connect checked just before the delete can arrive after it.
  let deleted = false;
  // So a compaction that throws is retried after a quiet spell, not at once.
  let compactTriedAt = 0;

  const openSockets = (): Array<OpenSocket> =>
    input.sockets().flatMap((socket) => {
      const attachment = socket.attachment();
      return attachment === undefined || closed.has(attachment.connectionId)
        ? []
        : [{ socket, attachment }];
    });

  /** Drops what memory holds for a connection that is closing or closed. */
  const forget = (connectionId: string) => {
    closed.add(connectionId);
    windows.delete(connectionId);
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

  /** Sets a new role on `open`, telling its app with a fresh `Hello`; `null` closes it. */
  const applyRole = (
    open: OpenSocket,
    role: DocAccessRole | null,
    changes: Partial<DocRoomAttachment>,
  ) => {
    if (role === null) {
      close(open, docSyncCloseCodes.accessEnded, "access ended");
      return;
    }
    const next: DocRoomAttachment = { ...open.attachment, ...changes, role };
    open.socket.setAttachment(next);
    if (role !== open.attachment.role) {
      send(open.socket, hello(next));
    }
  };

  /** Counts one frame of `connectionId`; whether it is within its window. */
  const admitFrame = (connectionId: string, now: number) => {
    const window = windows.get(connectionId);
    if (window === undefined || now - window.startedAt >= frameWindowMs) {
      windows.set(connectionId, { startedAt: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= maxFramesPerWindow;
  };

  const receiveUpdate = (open: OpenSocket, update: Uint8Array, clientSeq: number, now: number) => {
    const read = readYjsUpdate(update);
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
      const stored = storage.append(update, now);
      if (stored.kind !== "stored") {
        refuse(
          open.socket,
          stored.kind === "too_large" ? "doc_too_large" : "invalid_frame",
          clientSeq,
        );
        return;
      }
      const relayed: DocSyncFrame = { kind: "Update", clientSeq: 0, update };
      for (const other of openSockets()) {
        if (other.attachment.connectionId !== open.attachment.connectionId) {
          send(other.socket, relayed);
        }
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

  const compact = (now: number) => {
    compactTriedAt = now;
    storage.compact(now);
  };

  /** Whether a read of `userId`'s access made at `checkedAt` predates a write's notice about them. */
  const isStale = (userId: string, checkedAt: number, now: number) => {
    for (const [changedUserId, changedAt] of roleChangedAt) {
      if (now - changedAt > roleChangeMemoryMs) {
        roleChangedAt.delete(changedUserId);
      }
    }
    const changedAt = roleChangedAt.get(userId);
    return changedAt !== undefined && checkedAt <= changedAt;
  };

  return {
    /**
     * Whether a connection to this doc may open here: the room records
     * which doc it holds on its first connection, and refuses one for any
     * other doc or workspace from then on.
     */
    admit: (request: DocRoomConnectRequest, now: number): DocRoomAdmission => {
      if (deleted) {
        return { kind: "refused" };
      }
      const meta = storage.readMeta();
      if (meta === undefined) {
        storage.writeMeta({
          workspaceId: request.workspaceId,
          docId: request.docId,
          formatVersion: request.formatVersion,
          updatedAt: now,
        });
        return { kind: "admitted" };
      }
      if (meta.workspaceId !== request.workspaceId || meta.docId !== request.docId) {
        return { kind: "refused" };
      }
      if (meta.formatVersion !== request.formatVersion) {
        storage.writeMeta({ ...meta, formatVersion: request.formatVersion });
      }
      return { kind: "admitted" };
    },

    /**
     * A WebSocket accepted for an admitted connection: keeps its attachment
     * and sends `Hello`, then the room's state vector, so the app answers
     * with what the room lacks. The app's own `SyncStep1` gets what it lacks.
     * A stale connect closes `checkAgain` at once instead.
     */
    open: (socket: DocSocket, request: DocRoomConnectRequest, now: number) => {
      const attachment: DocRoomAttachment = {
        connectionId: crypto.randomUUID(),
        workspaceId: request.workspaceId,
        docId: request.docId,
        userId: request.userId,
        sessionId: request.sessionId,
        sessionExpiresAt: request.sessionExpiresAt,
        role: request.role,
        formatVersion: request.formatVersion,
        connectedAt: now,
        checkedAt: now,
      };
      socket.setAttachment(attachment);
      if (isStale(request.userId, request.checkedAt, now)) {
        close({ socket, attachment }, docSyncCloseCodes.checkAgain, "check again");
        return attachment;
      }
      send(socket, hello(attachment));
      send(socket, {
        kind: "SyncStep1",
        stateVector: Y.encodeStateVectorFromUpdate(storage.readSnapshot()),
      });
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
      if (!admitFrame(connectionId, now)) {
        close(open, docSyncCloseCodes.policyViolation, "too many frames");
        return;
      }
      if (typeof message === "string") {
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
      const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
      if (bytes.length > docMaxFrameBytes) {
        refuse(socket, "doc_too_large", 0);
        close(open, docSyncCloseCodes.policyViolation, "frame too large");
        return;
      }
      const frame = decodeDocSyncFrame(bytes);
      if (frame === null) {
        refuse(socket, "invalid_frame", 0);
        return;
      }
      switch (frame.kind) {
        case "SyncStep1": {
          let diff: Uint8Array;
          try {
            diff = Y.diffUpdate(storage.readSnapshot(), frame.stateVector);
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
          // `Hello`, `Error` and `Ack` only ever come from the room.
          refuse(socket, "invalid_frame", 0);
      }
    },

    /** The check route's fresh read of one person's access, for their connections of that session. */
    check: (check: DocRoomCheck, now: number) => {
      if (isStale(check.userId, check.checkedAt, now)) {
        return;
      }
      for (const open of openSockets()) {
        if (
          open.attachment.userId === check.userId &&
          open.attachment.sessionId === check.sessionId
        ) {
          applyRole(open, check.role, { checkedAt: now, sessionExpiresAt: check.sessionExpiresAt });
        }
      }
    },

    /** A write changed who has the doc: each person's role, read after it. */
    accessChanged: (changes: ReadonlyArray<DocRoleNow>, now: number) => {
      const roles = new Map(changes.map((change) => [change.userId, change.role]));
      for (const userId of roles.keys()) {
        roleChangedAt.set(userId, now);
      }
      for (const open of openSockets()) {
        const role = roles.get(open.attachment.userId);
        if (role !== undefined) {
          applyRole(open, role, {});
        }
      }
    },

    /** The doc was deleted: closes every connection and forgets the doc. */
    docDeleted: () => {
      deleted = true;
      for (const open of openSockets()) {
        close(open, docSyncCloseCodes.docDeleted, "doc deleted");
      }
      storage.destroy();
    },

    /** A socket closed by itself. The last one to go compacts what waits. */
    socketClosed: (socket: DocSocket, now: number) => {
      const attachment = socket.attachment();
      if (attachment !== undefined) {
        forget(attachment.connectionId);
      }
      if (openSockets().length === 0 && storage.totals().rows > 1) {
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
      const compactAt = compactionAt();
      if (compactAt !== undefined && (compactAt <= now || openSockets().length === 0)) {
        compact(now);
      }
    },

    /**
     * When the alarm should fire next, or `null` when nothing is due: no
     * open connection and nothing to compact, so the room can stay asleep.
     */
    nextAlarmAt: (): number | null => {
      const due = openSockets().map(closesAt);
      const compactAt = compactionAt();
      if (compactAt !== undefined) {
        due.push(compactAt);
      }
      return due.length === 0 ? null : Math.min(...due);
    },
  };
};
