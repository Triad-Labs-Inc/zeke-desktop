import {
  boardCursorWithoutEdits,
  clearedCursorOf,
  type DocBoardCursor,
  type DocCellsCursor,
  type DocPresencePerson,
  type DocRemoteCursor,
  type DocSlidesCursor,
  type DocSyncFrame,
  docCursorHasPlace,
  docMaxCursorConnections,
  docMaxPresencePeople,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import type { DocAccessRole } from "@zeke/shared/docRules";
import type { DocSocket, OpenSocket } from "./docRoomCore.ts";
import { admitFrame, type FrameWindow } from "./docRoomFrameWindow.ts";
import type { DocRoomAttachment } from "./docRoomProtocol.ts";

/**
 * Who is in a doc and where their cursors are: the room's memory only,
 * never its SQLite storage nor Postgres.
 *
 * - The people and the connections that may show a cursor come from the
 *   open sockets' attachments each time, so they survive hibernation.
 *   Cursors do not, and come back as people move them.
 * - Everyone hears `Presence` again whenever either list changes (someone
 *   joins, leaves, or drops to `view`). A client drops every cursor whose
 *   connection `Presence` does not list, so a cursor this room forgot in
 *   hibernation still leaves the others' screens when its connection goes.
 * - The room stamps who sent a cursor from the connection, relays it to
 *   the others only, and ignores a viewer's and one from a connection
 *   `Presence` does not list. Cursor frames have their own
 *   rate window, because typing moves the cursor as often as it edits.
 * - A workbook cursor (`cells`) may carry what its person is typing, and a
 *   deck cursor (`slides`) the caret in the text box they type in, and a
 *   whiteboard cursor (`board`) the drag or stroke in progress; only an
 *   editor's does, so a change nobody may save never shows to the others.
 *   A connection that loses `edit` loses its cursor at once: the others
 *   never keep a selection, or a typed value, that can no longer be saved.
 *   A commenter's client sends its selection again after the new `Hello`.
 */

/**
 * Most cursor frames a connection may send in a frame window, counted
 * apart from the others: an app sends at most ten a second, and typing
 * moves the cursor as often as it sends an edit.
 */
export const maxCursorFramesPerWindow = 100;

/** Everyone connected, one entry per person, the earliest connection first. */
export const peopleOf = (
  attachments: ReadonlyArray<DocRoomAttachment>,
): ReadonlyArray<DocPresencePerson> => {
  const people = new Map<string, DocPresencePerson>();
  for (const attachment of byConnect(attachments)) {
    if (people.size >= docMaxPresencePeople) {
      break;
    }
    if (!people.has(attachment.userId)) {
      people.set(attachment.userId, { userId: attachment.userId, name: attachment.userName });
    }
  }
  return [...people.values()];
};

/** The connections whose cursors may show, the earliest first. */
export const cursorConnectionsOf = (
  attachments: ReadonlyArray<DocRoomAttachment>,
): ReadonlyArray<string> =>
  byConnect(attachments)
    .filter(showsCursor)
    .slice(0, docMaxCursorConnections)
    .map((attachment) => attachment.connectionId);

const byConnect = (attachments: ReadonlyArray<DocRoomAttachment>) =>
  attachments.toSorted((a, b) => a.connectedAt - b.connectedAt);

/** Whether the connection with `attachment` may show its cursor: a viewer's has none. */
export const showsCursor = (attachment: DocRoomAttachment) => attachment.role !== "view";

/**
 * The cursor a connection sent, stamped with who it is from its attachment
 * alone; what it is typing, dragging or drawing is kept for an editor only.
 */
export const cursorOf = (
  attachment: DocRoomAttachment,
  anchor: string | null,
  head: string | null,
  cells?: DocCellsCursor,
  slides?: DocSlidesCursor,
  board?: DocBoardCursor,
): DocRemoteCursor => {
  const cleared = anchor === null || head === null;
  const place = {
    connectionId: attachment.connectionId,
    userId: attachment.userId,
    name: attachment.userName,
    anchor: cleared ? null : anchor,
    head: cleared ? null : head,
  };
  const edits = attachment.role === "edit";
  return {
    ...place,
    ...(cells === undefined ? {} : { cells: edits ? cells : { ...cells, editing: null } }),
    ...(slides === undefined ? {} : { slides: edits ? slides : { ...slides, text: null } }),
    ...(board === undefined ? {} : { board: edits ? board : boardCursorWithoutEdits(board) }),
  };
};

export type DocRoomPresence = ReturnType<typeof makeDocRoomPresence>;

/**
 * The presence of one room over its open sockets. Memory holds the
 * cursors people sent, their cursor rate windows, and what it last told
 * everyone (`undefined` after a wake, so the first settle tells everyone).
 */
export const makeDocRoomPresence = (input: {
  readonly openSockets: () => ReadonlyArray<OpenSocket>;
  readonly send: (socket: DocSocket, frame: DocSyncFrame) => void;
  readonly sendEncoded: (socket: DocSocket, encoded: Uint8Array) => void;
}) => {
  const { openSockets, send, sendEncoded } = input;
  const cursors = new Map<string, DocRemoteCursor>();
  const cursorWindows = new Map<string, FrameWindow>();
  let toldKey: string | undefined;
  // The connections `Presence` last listed for cursors, `undefined` after a
  // wake until worked out again. Peers clear only cursors this list drops, so
  // the room stores, relays and replays no cursor outside it.
  let listed: ReadonlySet<string> | undefined;

  const listedNow = (): ReadonlySet<string> => {
    listed ??= new Set(cursorConnectionsOf(openSockets().map((each) => each.attachment)));
    return listed;
  };

  /** Sends `cursor` to every open connection but its own, encoding the frame once. */
  const relay = (cursor: DocRemoteCursor) => {
    const encoded = encodeDocSyncFrame({ kind: "RemoteCursor", ...cursor });
    for (const other of openSockets()) {
      if (other.attachment.connectionId !== cursor.connectionId) {
        sendEncoded(other.socket, encoded);
      }
    }
  };

  /** Forgets the cursor of `connectionId`, telling the others when there was one. */
  const drop = (connectionId: string) => {
    const cursor = cursors.get(connectionId);
    if (cursor !== undefined) {
      cursors.delete(connectionId);
      relay(clearedCursorOf(cursor));
    }
  };

  /**
   * After connections came, went or changed role: clears the cursors this
   * room still holds for connections no longer listed, then tells everyone
   * who is here when that changed. Answers the `Presence` frame.
   */
  const settle = (): DocSyncFrame => {
    const open = openSockets();
    const attachments = open.map((each) => each.attachment);
    const cursorConnections = cursorConnectionsOf(attachments);
    listed = new Set(cursorConnections);
    // Deleting the entry being visited is safe while iterating a Map.
    for (const connectionId of cursors.keys()) {
      if (!listed.has(connectionId)) {
        drop(connectionId);
      }
    }
    const frame: DocSyncFrame = {
      kind: "Presence",
      people: peopleOf(attachments),
      cursorConnections,
    };
    const key = JSON.stringify([
      frame.people.map((person) => [person.userId, person.name]),
      frame.cursorConnections,
    ]);
    if (key !== toldKey) {
      toldKey = key;
      const encoded = encodeDocSyncFrame(frame);
      for (const each of open) {
        sendEncoded(each.socket, encoded);
      }
    }
    return frame;
  };

  return {
    settle: (): void => {
      settle();
    },

    /** `open` just connected: everyone settles, and it hears who is here, then the others' cursors. */
    joined: (open: OpenSocket) => {
      const told = toldKey;
      const frame = settle();
      if (told === toldKey) {
        send(open.socket, frame);
      }
      for (const cursor of cursors.values()) {
        if (cursor.connectionId !== open.attachment.connectionId) {
          send(open.socket, { kind: "RemoteCursor", ...cursor });
        }
      }
    },

    /**
     * A cursor from `open`: stamped from its attachment, kept, and relayed;
     * a viewer's, or one from a connection `Presence` does not list, is
     * ignored. Whether it was within its rate window: when not, the caller
     * closes the connection.
     */
    receiveCursor: (
      open: OpenSocket,
      frame: {
        readonly anchor: string | null;
        readonly head: string | null;
        readonly cells?: DocCellsCursor;
        readonly slides?: DocSlidesCursor;
        readonly board?: DocBoardCursor;
      },
      now: number,
    ): boolean => {
      const connectionId = open.attachment.connectionId;
      if (!admitFrame(cursorWindows, maxCursorFramesPerWindow, connectionId, now)) {
        return false;
      }
      if (!showsCursor(open.attachment)) {
        return true;
      }
      if (!listedNow().has(connectionId)) {
        cursors.delete(connectionId);
        return true;
      }
      const cursor = cursorOf(
        open.attachment,
        frame.anchor,
        frame.head,
        frame.cells,
        frame.slides,
        frame.board,
      );
      if (!docCursorHasPlace(cursor)) {
        // Relayed even with nothing kept: after a wake, peers may still show
        // the cursor this room forgot.
        cursors.delete(connectionId);
        relay(cursor);
        return true;
      }
      cursors.set(connectionId, cursor);
      relay(cursor);
      return true;
    },

    /**
     * `open`'s role changed from `previous`: the cursor of a connection that
     * lost `edit` goes at once (a commenter's comes back without a typed
     * value); `settle` tells everyone after. Told from the attachment, even
     * with no cursor held: after a wake, peers may still show the typed
     * value or drag of the cursor this room forgot, and a commenter's
     * connection stays listed.
     */
    roleChanged: (open: OpenSocket, previous: DocAccessRole) => {
      if (previous === "edit" && open.attachment.role !== "edit") {
        cursors.delete(open.attachment.connectionId);
        relay(cursorOf(open.attachment, null, null));
      }
    },

    /** `connectionId` closed: forgets its rate window; `settle` clears its cursor. */
    forget: (connectionId: string) => {
      cursorWindows.delete(connectionId);
    },

    /** The doc was deleted: forgets every cursor without telling anyone. */
    reset: () => {
      cursors.clear();
      cursorWindows.clear();
      listed = undefined;
    },
  };
};
