import { type DocAccessRole, docAccessRoles } from "./docRules.ts";
import {
  isWhiteboardCoordinate,
  isWhiteboardItemId,
  whiteboardMaxCoordinate,
  whiteboardMaxPenWidth,
} from "./whiteboard.ts";

/**
 * The binary protocol of a doc's live connection, between an app and the
 * doc's room (`apps/server/src/docs/`). It imports nothing but
 * `docRules.ts` and `whiteboard.ts`, so the desktop main process, the desktop window, the
 * server and the phone's editor can all use it without bundling Effect.
 *
 * Every frame is a binary WebSocket message: one kind byte, then its body.
 * The Yjs payloads (state vectors and updates) travel as they are; the
 * small control frames (`Hello`, `Error`, and the presence frames) carry
 * UTF-8 JSON. Text messages are only the heartbeat: {@link docPing},
 * answered {@link docPong} by the runtime without waking the room.
 *
 * {@link decodeDocSyncFrame} reads bytes from the network and never throws:
 * a truncated, unknown or malformed frame is `null`.
 */

/** Bumped when a frame changes shape; `Hello` carries it. */
export const docSyncProtocolVersion = 1;

/**
 * The largest a doc may grow, in bytes of its merged Yjs update. Well
 * under Cloudflare's 2 MB row and 8 MB BLOB limits, the room's 128 MB heap
 * while it merges updates, and the size past which local workerd hangs
 * on a Durable Object SQLite value (alchemy#4271).
 */
export const docMaxEncodedBytes = 1_500_000;

/**
 * How the server's refusal of a seed over `docMaxEncodedBytes` starts
 * (`seedTooLarge` in the server's `docSeeding.ts`). A publish from Studio
 * tells that refusal from any other by it, so both read it from here.
 */
export const docSeedTooLargePrefix = "This document is too large";

/** Whether a refusal's sentence is the server's for a seed over `docMaxEncodedBytes`. */
export const isDocSeedTooLargeMessage = (message: string) =>
  message.startsWith(docSeedTooLargePrefix);

/** The largest single frame a client may send. */
export const docMaxFrameBytes = 1_500_000;

/** The heartbeat's text message, and the runtime's answer. */
export const docPing = "ping";
export const docPong = "pong";

/** How often an app sends {@link docPing}. */
export const docHeartbeatSeconds = 30;

/** How often an app asks the check route again while a doc is open. */
export const docCheckIntervalSeconds = 3 * 60;

/**
 * How long after its last check the room keeps a connection open: an app
 * that has not checked by then is closed with `checkAgain`.
 */
export const docCheckDeadlineSeconds = 5 * 60;

/**
 * Close codes the room uses. What an app does on each:
 *
 * - `accessEnded`: the person lost the doc (unshared, removed from the
 *   workspace or a channel) or signed out; close the doc.
 * - `checkAgain`: a check was missed, the session expired, or the
 *   heartbeat went silent; check, then reconnect.
 * - `policyViolation`: a malformed or oversized frame, or too many; do not
 *   reconnect at once.
 * - `docDeleted`: the doc was deleted for good; close it.
 */
export const docSyncCloseCodes = {
  accessEnded: 4001,
  checkAgain: 4002,
  policyViolation: 4003,
  docDeleted: 4004,
} as const;

/** The most people a `Presence` frame lists. */
export const docMaxPresencePeople = 200;

/** The longest name a presence frame carries, in UTF-16 code units. */
export const docMaxPresenceNameLength = 200;

/** The longest user or connection id a presence frame carries. */
export const docMaxPresenceIdLength = 200;

/** The most connections a `Presence` frame lists as showing a cursor. */
export const docMaxCursorConnections = 200;

/** The longest encoded cursor position (base64 of a Yjs `RelativePosition`). */
export const docMaxCursorPositionLength = 1024;

/** The longest typed value a cells cursor carries, in UTF-16 code units: a preview only. */
export const docMaxCursorEditingLength = 500;

/** The largest row or column number a cells cursor names. */
export const docMaxCursorCellIndex = 1_048_576;

/** The most objects a deck cursor names as selected; a larger selection sends its first ones. */
export const docMaxCursorSlideObjects = 16;

/** The largest character offset a deck cursor's caret names in its text box. */
export const docMaxCursorTextOffset = 1_000_000;

/** The most items a whiteboard cursor names as selected; a larger selection sends its first ones. */
export const docMaxCursorBoardItems = 50;

/** The most points of a stroke still being drawn; a longer one is simplified to fit. */
export const docMaxCursorStrokePoints = 100;

/**
 * Where someone is in a workbook, carried beside (not instead of) a prose
 * cursor's positions: one sheet, a range of cells (1-based, start before
 * end), and what they are typing into the range's first cell (`null` when
 * not typing). A deck's place travels the same way (`DocSlidesCursor`).
 */
export interface DocCellsCursor {
  readonly sheetId: string;
  readonly startRow: number;
  readonly startCol: number;
  readonly endRow: number;
  readonly endCol: number;
  readonly editing: string | null;
}

/**
 * Where someone is in a deck, carried beside a cursor's positions as a
 * workbook's cells are: one slide by id, the objects they selected on it
 * (at most {@link docMaxCursorSlideObjects}), and while they type in a
 * text box, its object and their caret or selection there (`null` when
 * not typing). The caret's `anchor` and `head` are UTF-16 offsets in the
 * box's text with its paragraphs joined by one line break each.
 */
export interface DocSlidesCursor {
  readonly slideId: string;
  readonly objectIds: ReadonlyArray<string>;
  readonly text: DocSlidesCursorText | null;
}

/** A caret (`anchor` equal to `head`) or selection in one text box of a deck. */
export interface DocSlidesCursorText {
  readonly objectId: string;
  readonly anchor: number;
  readonly head: number;
}

/**
 * Where someone is on a whiteboard, carried beside a cursor's positions as
 * a workbook's cells are: their pointer (`null` when it left the board),
 * the items they selected (at most {@link docMaxCursorBoardItems}), how far
 * they have dragged those since picking them up, and the stroke they are
 * drawing. A drag or a stroke is written to the document once, when it
 * ends; until then it is only here. Numbers are board units, sent rounded
 * to a quarter of one.
 */
export interface DocBoardCursor {
  readonly pointer: { readonly x: number; readonly y: number } | null;
  readonly itemIds: ReadonlyArray<string>;
  /** Moves every item of `itemIds`; `null` when not dragging. */
  readonly drag: { readonly dx: number; readonly dy: number } | null;
  readonly stroke: DocBoardCursorStroke | null;
}

/** A pen stroke in progress. */
export interface DocBoardCursorStroke {
  /** `x, y, x, y, …`: 1 to {@link docMaxCursorStrokePoints} points. */
  readonly points: ReadonlyArray<number>;
  /** A colour name (`whiteboardColors`); one a client does not know draws as its default. */
  readonly color: string;
  readonly width: number;
}

/**
 * `board` as someone who may not edit shows it: where they are, without
 * the drag or the stroke, which they could never save.
 */
export const boardCursorWithoutEdits = (board: DocBoardCursor): DocBoardCursor =>
  board.drag === null && board.stroke === null ? board : { ...board, drag: null, stroke: null };

/** One person in a doc right now, as the room names them. */
export interface DocPresencePerson {
  readonly userId: string;
  readonly name: string;
}

/** Someone else's caret or selection, as the room relays it. */
export interface DocRemoteCursor {
  /** Their connection: one person with two windows has two cursors. */
  readonly connectionId: string;
  readonly userId: string;
  readonly name: string;
  /** Base64 Yjs `RelativePosition`s; both `null` when the cursor left the doc. */
  readonly anchor: string | null;
  readonly head: string | null;
  /** Their place in a workbook; absent outside one, and when the cursor left. */
  readonly cells?: DocCellsCursor;
  /** Their place in a deck; absent outside one, and when the cursor left. */
  readonly slides?: DocSlidesCursor;
  /** Their place on a whiteboard; absent outside one, and when the cursor left. */
  readonly board?: DocBoardCursor;
}

/** Whether a cursor shows anywhere: a prose caret or selection, cells, a slide, or a board. */
export const docCursorHasPlace = (cursor: {
  readonly anchor: string | null;
  readonly head: string | null;
  readonly cells?: DocCellsCursor | undefined;
  readonly slides?: DocSlidesCursor | undefined;
  readonly board?: DocBoardCursor | undefined;
}): boolean =>
  (cursor.anchor !== null && cursor.head !== null) ||
  cursor.cells !== undefined ||
  cursor.slides !== undefined ||
  cursor.board !== undefined;

/** `cursor` gone from the doc: who it was, with no place. */
export const clearedCursorOf = (cursor: DocRemoteCursor): DocRemoteCursor => ({
  connectionId: cursor.connectionId,
  userId: cursor.userId,
  name: cursor.name,
  anchor: null,
  head: null,
});

/**
 * Where this window is in an open doc, as it hands it to its sync: a prose
 * caret or selection (base64 Yjs `RelativePosition`s), a workbook's cells,
 * a deck's slide, a whiteboard's pointer and selection, or `null` when it
 * left the doc. The `Cursor` frame carries it as its
 * `anchor`/`head`/`cells`/`slides`/`board` fields.
 */
export type DocLocalPlace =
  | { readonly kind: "text"; readonly anchor: string; readonly head: string }
  | { readonly kind: "cells"; readonly cells: DocCellsCursor }
  | { readonly kind: "slides"; readonly slides: DocSlidesCursor }
  | { readonly kind: "board"; readonly board: DocBoardCursor }
  | null;

/** Why the room refused a frame without closing the connection. */
export const docSyncErrorCodes = ["read_only", "doc_too_large", "invalid_frame"] as const;

export type DocSyncErrorCode = (typeof docSyncErrorCodes)[number];

/**
 * One frame:
 *
 * - `SyncStep1`: the sender's Yjs state vector; the other side answers
 *   `SyncStep2` with what the sender lacks.
 * - `SyncStep2`: a Yjs update answering a `SyncStep1`.
 * - `Update`: a Yjs update. From a client, `clientSeq` > 0 asks for an
 *   `Ack` once the room stored it; 0 asks for none. From the room it is
 *   always 0.
 * - `Hello`: from the room, on connect and whenever the person's role
 *   changes.
 * - `Error`: from the room: it refused a frame (`clientSeq` names it when
 *   it had one).
 * - `Ack`: from the room: the update with this `clientSeq` is stored.
 *
 * Presence lives in the room's memory only and is never stored:
 *
 * - `Presence`: from the room, on connect and whenever someone joins,
 *   leaves or may no longer show a cursor: everyone in the doc, one entry
 *   per person, and the connections whose cursors may show
 *   (`cursorConnections`). A client drops every cursor not listed, so a
 *   cursor the room forgot (after hibernation) never stays on screen.
 * - `Cursor`: from a client: its own caret or selection (both `null` on
 *   blur), its cells in a workbook (`cells`), its slide in a deck
 *   (`slides`), or its place on a whiteboard (`board`). It names nobody; the room knows who sent it. A reader
 *   ignores a field it does not know, so an older app reads a deck's
 *   cursor as one with no place.
 * - `RemoteCursor`: from the room: someone else's `Cursor`, with who sent
 *   it, stamped by the room from the connection. Two kinds rather than
 *   one with optional fields, so a client can never name someone else.
 */
export type DocSyncFrame =
  | { readonly kind: "SyncStep1"; readonly stateVector: Uint8Array }
  | { readonly kind: "SyncStep2"; readonly update: Uint8Array }
  | { readonly kind: "Update"; readonly clientSeq: number; readonly update: Uint8Array }
  | {
      readonly kind: "Hello";
      readonly protocolVersion: number;
      readonly role: DocAccessRole;
      readonly formatVersion: number;
      readonly maxDocBytes: number;
    }
  | {
      readonly kind: "Error";
      readonly code: DocSyncErrorCode;
      readonly message: string;
      readonly clientSeq?: number;
    }
  | { readonly kind: "Ack"; readonly clientSeq: number }
  | {
      readonly kind: "Presence";
      readonly people: ReadonlyArray<DocPresencePerson>;
      readonly cursorConnections: ReadonlyArray<string>;
    }
  | {
      readonly kind: "Cursor";
      readonly anchor: string | null;
      readonly head: string | null;
      readonly cells?: DocCellsCursor;
      readonly slides?: DocSlidesCursor;
      readonly board?: DocBoardCursor;
    }
  | ({ readonly kind: "RemoteCursor" } & DocRemoteCursor);

const kindBytes = {
  SyncStep1: 0x01,
  SyncStep2: 0x02,
  Update: 0x03,
  Hello: 0x04,
  Error: 0x05,
  Ack: 0x06,
  Presence: 0x07,
  Cursor: 0x08,
  RemoteCursor: 0x09,
} as const;

const maxClientSeq = 0xffff_ffff;

const isClientSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maxClientSeq;

const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= docMaxPresenceNameLength;

/** Whether `value` is a user or connection id a presence frame may carry: short, never empty. */
export const isDocPresenceId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= docMaxPresenceIdLength;

/** Whether `value` is a cursor position a frame may carry: short base64, or `null`. */
export const isDocCursorPosition = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === "string" &&
    value.length <= docMaxCursorPositionLength &&
    base64Pattern.test(value));

const isCellIndex = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= docMaxCursorCellIndex;

/** The cells cursor `value` holds, or `null` when it is not exactly one. */
const readCellsCursor = (value: unknown): DocCellsCursor | null => {
  if (!isJsonObject(value)) {
    return null;
  }
  const { sheetId, startRow, startCol, endRow, endCol, editing } = value;
  if (
    !isDocPresenceId(sheetId) ||
    !isCellIndex(startRow) ||
    !isCellIndex(startCol) ||
    !isCellIndex(endRow) ||
    !isCellIndex(endCol) ||
    startRow > endRow ||
    startCol > endCol ||
    !(
      editing === null ||
      (typeof editing === "string" && editing.length <= docMaxCursorEditingLength)
    )
  ) {
    return null;
  }
  return { sheetId, startRow, startCol, endRow, endCol, editing };
};

/** Whether `value` is exactly one cells cursor (the frame reader's own check). */
export const isDocCellsCursor = (value: unknown): value is DocCellsCursor =>
  readCellsCursor(value) !== null;

const isTextOffset = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= docMaxCursorTextOffset;

/** The deck cursor `value` holds, or `null` when it is not exactly one. */
const readSlidesCursor = (value: unknown): DocSlidesCursor | null => {
  if (!isJsonObject(value)) {
    return null;
  }
  const { slideId, objectIds, text } = value;
  if (
    !isDocPresenceId(slideId) ||
    !Array.isArray(objectIds) ||
    objectIds.length > docMaxCursorSlideObjects ||
    !(objectIds as ReadonlyArray<unknown>).every(isDocPresenceId)
  ) {
    return null;
  }
  if (text === null) {
    return { slideId, objectIds: objectIds as ReadonlyArray<string>, text: null };
  }
  if (
    !isJsonObject(text) ||
    !isDocPresenceId(text["objectId"]) ||
    !isTextOffset(text["anchor"]) ||
    !isTextOffset(text["head"])
  ) {
    return null;
  }
  return {
    slideId,
    objectIds: objectIds as ReadonlyArray<string>,
    text: { objectId: text["objectId"], anchor: text["anchor"], head: text["head"] },
  };
};

/** Whether `value` is exactly one deck cursor (the frame reader's own check). */
export const isDocSlidesCursor = (value: unknown): value is DocSlidesCursor =>
  readSlidesCursor(value) !== null;

/** `slides` as a frame's JSON carries it: only the known fields, and nothing when absent. */
const slidesJson = (slides: DocSlidesCursor | undefined) =>
  slides === undefined
    ? {}
    : {
        slides: {
          slideId: slides.slideId,
          objectIds: [...slides.objectIds],
          text:
            slides.text === null
              ? null
              : {
                  objectId: slides.text.objectId,
                  anchor: slides.text.anchor,
                  head: slides.text.head,
                },
        },
      };

/** `cells` as a frame's JSON carries it: only the known fields, and nothing when absent. */
const cellsJson = (cells: DocCellsCursor | undefined) =>
  cells === undefined
    ? {}
    : {
        cells: {
          sheetId: cells.sheetId,
          startRow: cells.startRow,
          startCol: cells.startCol,
          endRow: cells.endRow,
          endCol: cells.endCol,
          editing: cells.editing,
        },
      };

/** How far a drag can go: from one edge of the board to the other. */
const maxDragDistance = 2 * whiteboardMaxCoordinate;

const isDragDistance = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= maxDragDistance;

const colorNamePattern = /^[a-z][a-z-]{0,31}$/;

const readBoardStroke = (value: unknown): DocBoardCursorStroke | null => {
  if (!isJsonObject(value)) {
    return null;
  }
  const { points, color, width } = value;
  if (
    !Array.isArray(points) ||
    points.length < 2 ||
    points.length % 2 !== 0 ||
    points.length > docMaxCursorStrokePoints * 2 ||
    !(points as ReadonlyArray<unknown>).every(isWhiteboardCoordinate) ||
    typeof color !== "string" ||
    !colorNamePattern.test(color) ||
    typeof width !== "number" ||
    !(width > 0 && width <= whiteboardMaxPenWidth)
  ) {
    return null;
  }
  return { points: points as ReadonlyArray<number>, color, width };
};

/** The whiteboard cursor `value` holds, or `null` when it is not exactly one. */
const readBoardCursor = (value: unknown): DocBoardCursor | null => {
  if (!isJsonObject(value)) {
    return null;
  }
  const { pointer, itemIds, drag, stroke } = value;
  if (
    !Array.isArray(itemIds) ||
    itemIds.length > docMaxCursorBoardItems ||
    !(itemIds as ReadonlyArray<unknown>).every(isWhiteboardItemId)
  ) {
    return null;
  }
  let readPointer: DocBoardCursor["pointer"] = null;
  if (pointer !== null) {
    if (!isJsonObject(pointer)) {
      return null;
    }
    const { x, y } = pointer;
    if (!isWhiteboardCoordinate(x) || !isWhiteboardCoordinate(y)) {
      return null;
    }
    readPointer = { x, y };
  }
  let readDrag: DocBoardCursor["drag"] = null;
  if (drag !== null) {
    if (!isJsonObject(drag)) {
      return null;
    }
    const { dx, dy } = drag;
    if (!isDragDistance(dx) || !isDragDistance(dy)) {
      return null;
    }
    readDrag = { dx, dy };
  }
  const readStroke = stroke === null ? null : readBoardStroke(stroke);
  if (stroke !== null && readStroke === null) {
    return null;
  }
  return {
    pointer: readPointer,
    itemIds: itemIds as ReadonlyArray<string>,
    drag: readDrag,
    stroke: readStroke,
  };
};

/** Whether `value` is exactly one whiteboard cursor (the frame reader's own check). */
export const isDocBoardCursor = (value: unknown): value is DocBoardCursor =>
  readBoardCursor(value) !== null;

/** Keeps the largest cursor within the room's cursor frame limit: long fractions would not fit. */
const quarter = (value: number) => Math.round(value * 4) / 4;

/** `board` as a frame's JSON carries it: only the known fields, and nothing when absent. */
const boardJson = (board: DocBoardCursor | undefined) =>
  board === undefined
    ? {}
    : {
        board: {
          pointer:
            board.pointer === null
              ? null
              : { x: quarter(board.pointer.x), y: quarter(board.pointer.y) },
          itemIds: [...board.itemIds],
          drag:
            board.drag === null ? null : { dx: quarter(board.drag.dx), dy: quarter(board.drag.dy) },
          stroke:
            board.stroke === null
              ? null
              : {
                  points: board.stroke.points.map(quarter),
                  color: board.stroke.color,
                  width: board.stroke.width,
                },
        },
      };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const withKind = (kind: number, body: Uint8Array) => {
  const frame = new Uint8Array(1 + body.length);
  frame[0] = kind;
  frame.set(body, 1);
  return frame;
};

const withJson = (kind: number, value: unknown) =>
  withKind(kind, encoder.encode(JSON.stringify(value)));

const withSeq = (kind: number, clientSeq: number, body: Uint8Array) => {
  if (!isClientSeq(clientSeq)) {
    throw new RangeError("A clientSeq must be a whole number from 0 to 4294967295.");
  }
  const frame = new Uint8Array(5 + body.length);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(1, clientSeq, false);
  frame.set(body, 5);
  return frame;
};

/** The bytes of `frame`. Throws only on a `clientSeq` out of range, which is a caller's bug. */
export const encodeDocSyncFrame = (frame: DocSyncFrame): Uint8Array => {
  switch (frame.kind) {
    case "SyncStep1":
      return withKind(kindBytes.SyncStep1, frame.stateVector);
    case "SyncStep2":
      return withKind(kindBytes.SyncStep2, frame.update);
    case "Update":
      return withSeq(kindBytes.Update, frame.clientSeq, frame.update);
    case "Ack":
      return withSeq(kindBytes.Ack, frame.clientSeq, new Uint8Array(0));
    case "Hello":
      return withKind(
        kindBytes.Hello,
        encoder.encode(
          JSON.stringify({
            protocolVersion: frame.protocolVersion,
            role: frame.role,
            formatVersion: frame.formatVersion,
            maxDocBytes: frame.maxDocBytes,
          }),
        ),
      );
    case "Error":
      return withKind(
        kindBytes.Error,
        encoder.encode(
          JSON.stringify(
            frame.clientSeq === undefined
              ? { code: frame.code, message: frame.message }
              : { code: frame.code, message: frame.message, clientSeq: frame.clientSeq },
          ),
        ),
      );
    case "Presence":
      return withJson(kindBytes.Presence, {
        people: frame.people.map(({ userId, name }) => ({ userId, name })),
        cursorConnections: frame.cursorConnections,
      });
    case "Cursor":
      return withJson(kindBytes.Cursor, {
        anchor: frame.anchor,
        head: frame.head,
        ...cellsJson(frame.cells),
        ...slidesJson(frame.slides),
        ...boardJson(frame.board),
      });
    case "RemoteCursor":
      return withJson(kindBytes.RemoteCursor, {
        connectionId: frame.connectionId,
        userId: frame.userId,
        name: frame.name,
        anchor: frame.anchor,
        head: frame.head,
        ...cellsJson(frame.cells),
        ...slidesJson(frame.slides),
        ...boardJson(frame.board),
      });
  }
  return frame satisfies never;
};

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON object a control frame's body holds, or `null`. */
const readJsonObject = (body: Uint8Array): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(decoder.decode(body));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const isWholeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isRole = (value: unknown): value is DocAccessRole =>
  typeof value === "string" && (docAccessRoles as ReadonlyArray<string>).includes(value);

const isErrorCode = (value: unknown): value is DocSyncErrorCode =>
  typeof value === "string" && (docSyncErrorCodes as ReadonlyArray<string>).includes(value);

/**
 * The frame `bytes` hold, or `null` for anything else: empty, an unknown
 * kind, a body too short, or a control frame whose JSON is not exactly
 * the expected shape. The Yjs payloads are not checked here; the room
 * checks updates before storing them. Payloads are copies, never views of
 * `bytes`.
 */
export const decodeDocSyncFrame = (bytes: Uint8Array): DocSyncFrame | null => {
  if (bytes.length === 0) {
    return null;
  }
  const kind = bytes[0];
  const body = bytes.slice(1);
  switch (kind) {
    case kindBytes.SyncStep1:
      return body.length === 0 ? null : { kind: "SyncStep1", stateVector: body };
    case kindBytes.SyncStep2:
      return body.length === 0 ? null : { kind: "SyncStep2", update: body };
    case kindBytes.Update: {
      if (body.length < 5) {
        return null;
      }
      const clientSeq = new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false);
      return { kind: "Update", clientSeq, update: body.slice(4) };
    }
    case kindBytes.Ack: {
      if (body.length !== 4) {
        return null;
      }
      return {
        kind: "Ack",
        clientSeq: new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false),
      };
    }
    case kindBytes.Hello: {
      const json = readJsonObject(body);
      if (
        json === null ||
        !isWholeNumber(json["protocolVersion"]) ||
        !isRole(json["role"]) ||
        !isWholeNumber(json["formatVersion"]) ||
        !isWholeNumber(json["maxDocBytes"])
      ) {
        return null;
      }
      return {
        kind: "Hello",
        protocolVersion: json["protocolVersion"],
        role: json["role"],
        formatVersion: json["formatVersion"],
        maxDocBytes: json["maxDocBytes"],
      };
    }
    case kindBytes.Error: {
      const json = readJsonObject(body);
      if (json === null || !isErrorCode(json["code"]) || typeof json["message"] !== "string") {
        return null;
      }
      const clientSeq = json["clientSeq"];
      if (clientSeq === undefined) {
        return { kind: "Error", code: json["code"], message: json["message"] };
      }
      return isClientSeq(clientSeq)
        ? { kind: "Error", code: json["code"], message: json["message"], clientSeq }
        : null;
    }
    case kindBytes.Presence: {
      const json = readJsonObject(body);
      const people = json?.["people"];
      const cursorConnections = json?.["cursorConnections"];
      if (
        !Array.isArray(people) ||
        people.length > docMaxPresencePeople ||
        !Array.isArray(cursorConnections) ||
        cursorConnections.length > docMaxCursorConnections ||
        !(cursorConnections as ReadonlyArray<unknown>).every(isDocPresenceId)
      ) {
        return null;
      }
      const read: Array<DocPresencePerson> = [];
      for (const person of people as ReadonlyArray<unknown>) {
        if (
          !isJsonObject(person) ||
          !isDocPresenceId(person["userId"]) ||
          !isName(person["name"])
        ) {
          return null;
        }
        read.push({ userId: person["userId"], name: person["name"] });
      }
      return {
        kind: "Presence",
        people: read,
        cursorConnections: cursorConnections as ReadonlyArray<string>,
      };
    }
    case kindBytes.Cursor: {
      const json = readJsonObject(body);
      if (
        json === null ||
        !isDocCursorPosition(json["anchor"]) ||
        !isDocCursorPosition(json["head"])
      ) {
        return null;
      }
      const cells = json["cells"] === undefined ? undefined : readCellsCursor(json["cells"]);
      const slides = json["slides"] === undefined ? undefined : readSlidesCursor(json["slides"]);
      const board = json["board"] === undefined ? undefined : readBoardCursor(json["board"]);
      if (cells === null || slides === null || board === null) {
        return null;
      }
      return {
        kind: "Cursor",
        anchor: json["anchor"],
        head: json["head"],
        ...(cells === undefined ? {} : { cells }),
        ...(slides === undefined ? {} : { slides }),
        ...(board === undefined ? {} : { board }),
      };
    }
    case kindBytes.RemoteCursor: {
      const json = readJsonObject(body);
      if (
        json === null ||
        !isDocPresenceId(json["connectionId"]) ||
        !isDocPresenceId(json["userId"]) ||
        !isName(json["name"]) ||
        !isDocCursorPosition(json["anchor"]) ||
        !isDocCursorPosition(json["head"])
      ) {
        return null;
      }
      const cells = json["cells"] === undefined ? undefined : readCellsCursor(json["cells"]);
      const slides = json["slides"] === undefined ? undefined : readSlidesCursor(json["slides"]);
      const board = json["board"] === undefined ? undefined : readBoardCursor(json["board"]);
      if (cells === null || slides === null || board === null) {
        return null;
      }
      return {
        kind: "RemoteCursor",
        connectionId: json["connectionId"],
        userId: json["userId"],
        name: json["name"],
        anchor: json["anchor"],
        head: json["head"],
        ...(cells === undefined ? {} : { cells }),
        ...(slides === undefined ? {} : { slides }),
        ...(board === undefined ? {} : { board }),
      };
    }
    default:
      return null;
  }
};
