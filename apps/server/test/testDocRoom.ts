import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import {
  decodeDocSyncFrame,
  type DocSyncFrame,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { expect } from "vitest";
import * as Y from "yjs";
import { type DocSocket, makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import type { DocRoomAttachment, DocRoomConnectRequest } from "../src/docs/docRoomProtocol.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { makeSql } from "./testDocRoomSql.ts";

/**
 * A doc room's core over a real in-memory `node:sqlite` database, with
 * fake sockets: what the Durable Object does, without Cloudflare. Shared
 * by `docRoomCore.test.ts` and `docRoomPresence.test.ts`.
 */

export const workspaceId = "11111111-1111-4111-8111-111111111111";
export const docId = "22222222-2222-4222-8222-222222222222";
export const start = 1_800_000_000_000;

export interface FakeSocket extends DocSocket {
  /** The sync frames the room sent, presence apart. */
  readonly frames: Array<DocSyncFrame>;
  /** The `Presence` and `RemoteCursor` frames the room sent. */
  readonly presence: Array<DocSyncFrame>;
  readonly texts: Array<string>;
  closedWith: { readonly code: number; readonly reason: string } | undefined;
  pingedAt: number | null;
  current: () => DocRoomAttachment | undefined;
}

export const makeSocket = (): FakeSocket => {
  let attachment: DocRoomAttachment | undefined;
  const socket: FakeSocket = {
    frames: [],
    presence: [],
    texts: [],
    closedWith: undefined,
    pingedAt: null,
    current: () => attachment,
    send: (frame) => {
      if (socket.closedWith !== undefined) {
        throw new Error("The socket is closed.");
      }
      if (typeof frame === "string") {
        socket.texts.push(frame);
        return;
      }
      const decoded = decodeDocSyncFrame(frame);
      if (decoded === null) {
        throw new Error("The room sent a frame it cannot read back.");
      }
      if (decoded.kind === "Presence" || decoded.kind === "RemoteCursor") {
        socket.presence.push(decoded);
      } else {
        socket.frames.push(decoded);
      }
    },
    close: (code, reason) => {
      socket.closedWith = { code, reason };
    },
    attachment: () => attachment,
    setAttachment: (next) => {
      attachment = next;
    },
    lastPingAt: () => socket.pingedAt,
  };
  return socket;
};

export const makeRoom = (
  ids: {
    readonly docId?: string;
    /** The sockets a room that woke from hibernation already holds. */
    readonly woke?: ReadonlyArray<FakeSocket>;
  } = {},
) => {
  const roomDocId = ids.docId ?? docId;
  const { sql, statements } = makeSql();
  const storage = makeDocRoomStorage(sql);
  const sockets: Array<FakeSocket> = [...(ids.woke ?? [])];
  const core = makeDocRoomCore({
    storage,
    sockets: () => sockets.filter((socket) => socket.closedWith === undefined),
  });
  const connect = (
    role: DocAccessRole,
    options: {
      userId?: string;
      userName?: string;
      sessionId?: string;
      now?: number;
      sessionExpiresAt?: number;
      readAtMicros?: number;
      formatVersion?: number;
      spaceId?: string | null;
      /** The doc's kind the Worker read; none, as from a Worker before kinds, when left out. */
      kind?: DocKind;
    } = {},
  ) => {
    const now = options.now ?? start;
    const request: DocRoomConnectRequest = {
      workspaceId,
      docId: roomDocId,
      userId: options.userId ?? `user-${role}`,
      userName: options.userName ?? `Name ${options.userId ?? role}`,
      sessionId: options.sessionId ?? `session-${role}`,
      sessionExpiresAt: options.sessionExpiresAt ?? start + 24 * 60 * 60_000,
      role,
      formatVersion: options.formatVersion ?? 1,
      readAtMicros: options.readAtMicros ?? now,
      spaceId: options.spaceId ?? null,
      ...(options.kind === undefined ? {} : { kind: options.kind }),
    };
    expect(core.admit(request, now)).toEqual({ kind: "admitted" });
    const socket = makeSocket();
    sockets.push(socket);
    core.open(socket, request, now);
    return socket;
  };
  return { sql, statements, storage, core, connect, sockets };
};

export const frame = (value: DocSyncFrame) => encodeDocSyncFrame(value);

/** Takes the projection job due at `now` and reports it sent, as `DocRoom.ts` does. */
export const sendProjection = (room: ReturnType<typeof makeRoom>, now: number) => {
  const due = room.core.takeProjection(now);
  expect(due).toMatchObject({ workspaceId, docId });
  if (due !== null) {
    room.core.projectionDone(due, true, now);
  }
};

/** A Y.Doc with `text` typed into its "body", and the update that made it. */
export const typed = (text: string, doc = new Y.Doc()) => {
  const before = Y.encodeStateVector(doc);
  doc.getText("body").insert(doc.getText("body").length, text);
  return { doc, update: Y.encodeStateAsUpdate(doc, before) };
};

export const textOf = (update: Uint8Array) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc.getText("body").toJSON();
};

export const kinds = (socket: FakeSocket) => socket.frames.map((sent) => sent.kind);
