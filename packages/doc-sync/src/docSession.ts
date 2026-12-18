import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import {
  decodeDocSyncFrame,
  type DocCellsCursor,
  type DocPresencePerson,
  type DocRemoteCursor,
  type DocSyncFrame,
  docMaxEncodedBytes,
  docMaxFrameBytes,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
import { docSyncNoticesOf, type DocSyncNotices } from "./docNotices.ts";
import { docMaxUpdateBytes, groupForFrames, isKnownDocFormat } from "./docSyncRules.ts";

/**
 * One open doc: its Yjs copy, the edits the room has not stored yet, and
 * what the room said. Synchronous and free of Effect and of I/O: each step
 * answers what to do next ({@link DocStep}: frames to send, an update to
 * forward to the editor, unsent edits to forget), and the app's sync does
 * it (the desktop's `DocSync.ts`, in its main process). Tests drive it
 * directly.
 *
 * The copy here is the doc as this device has it: the cached snapshot,
 * the unsent edits, every edit of the room since, and every edit of the
 * window. Applying an update twice changes nothing (Yjs), so the unsent
 * edits travel twice after a reconnect (inside `SyncStep2`, and as
 * `Update` frames that ask for an `Ack`), and only the `Ack` takes them out.
 *
 * Frames sent on the current connection are remembered, in the order
 * they left, with the unsent edits they carry, so an `Ack` (or an
 * `Error`) for a `clientSeq` names exactly those: the room answers frames
 * in order, so every frame sent before it has had its answer. Matched by
 * place, never by comparing `clientSeq`s: memory's `seq`s sit far above
 * the cache's, and both may be in flight. A new connection starts that
 * record over and sends every unsent edit again.
 *
 * Presence (who else is here, their cursors, and this window's own
 * cursor) is passed through and kept in memory only: never cached, and
 * cleared whenever the connection is down.
 *
 * "The window" is wherever the person edits the doc: the desktop app's
 * window, or, later, the iPhone app's editor.
 */

/** One unsent edit: its place in the cache's order (`clientSeq` on the wire) and its Yjs bytes. */
export interface UnsentDocUpdate {
  readonly seq: number;
  readonly update: Uint8Array;
}

/**
 * Where an open doc's connection stands:
 *
 * - `connecting`: opening (or reopening) the room's connection; what
 *   shows is this device's copy.
 * - `live`: the room said hello; edits flow both ways.
 * - `offline`: the connection dropped and is retried after a pause (or
 *   the session ended: `problem` says so); edits still save here.
 * - `access-ended` / `deleted`: the person lost the doc, or it was
 *   deleted. Nothing reconnects; with `hasUnsentRescue`, the edits the
 *   room never stored can be saved as a new private doc, or discarded.
 * - `closed`: the doc was closed (by the window, signing out, or leaving
 *   the workspace).
 */
export type DocSessionStatus =
  "connecting" | "live" | "offline" | "access-ended" | "deleted" | "closed";

/**
 * How close the doc is to what the room takes (`maxDocBytes`), for its
 * banners: `near` from {@link docSizeWarningShare} of it, `reached` once
 * an edit could not be saved for its size (until the room takes one again).
 */
export type DocSizeLimit = "under" | "near" | "reached";

/** The share of the size limit past which an open doc warns that it is getting large. */
export const docSizeWarningShare = 0.8;

/** An open doc's state, as the window shows it. */
export interface DocSessionState {
  readonly sessionId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly status: DocSessionStatus;
  /** The person's role as the room (or the doc list) last said; `null` before either did. */
  readonly role: DocAccessRole | null;
  /** Whether the window may send edits: `edit`, a format this app knows, access not ended. */
  readonly canEdit: boolean;
  /** The doc's stored format is newer than this app knows: it opens read-only. */
  readonly unsupportedFormat: boolean;
  /** Whether the room's copy has reached this device since the doc opened. */
  readonly synced: boolean;
  /** How many edits made here the room has not stored yet. */
  readonly unsentCount: number;
  /** The room refuses this device's unsent edits (the person may only view now). */
  readonly unsentConflict: "read-only" | null;
  /** Access ended or the doc was deleted with unsent edits kept: offer to save them as a copy. */
  readonly hasUnsentRescue: boolean;
  /** A plain sentence about a problem (the doc is too large, signed out), or `null`. */
  readonly problem: string | null;
  /** How close the doc is to its size limit. */
  readonly sizeLimit: DocSizeLimit;
}

/** Who is in the doc, and the connections whose cursors may show (the rest are dropped). */
export interface DocPresenceNow {
  readonly people: ReadonlyArray<DocPresencePerson>;
  readonly cursorConnections: ReadonlyArray<string>;
}

const nobody: DocPresenceNow = { people: [], cursorConnections: [] };

/** An edit the room has not stored yet: its `seq` (the cache's, or one of memory's), its bytes. */
interface PendingUpdate {
  readonly seq: number;
  readonly update: Uint8Array;
  /** Whether the cache holds it (`unsent_doc_updates`); one that is not lives for the session. */
  readonly durable: boolean;
}

/** What the caller must do after a step. */
export interface DocStep {
  /** Frames to send now, in order. */
  readonly frames: ReadonlyArray<Uint8Array>;
  /** An update from the room, for the window. */
  readonly forward: Uint8Array | undefined;
  /** The `seq`s of durable unsent edits to take out of the cache. */
  readonly removed: ReadonlyArray<number>;
  /** Whether {@link DocSession.state} changed, so the window should hear it. */
  readonly stateChanged: boolean;
  /** Whether the merged copy changed, so its snapshot should be saved soon. */
  readonly snapshotDirty: boolean;
  /** Whether the room sent something this app could not read (logged, nothing else). */
  readonly unreadable: boolean;
  /** Who is in the doc now, for the window; nobody once the connection is down. */
  readonly presence: DocPresenceNow | undefined;
  /** Someone else's cursor, for the window. */
  readonly cursor: DocRemoteCursor | undefined;
}

const nothing: DocStep = {
  frames: [],
  forward: undefined,
  removed: [],
  stateChanged: false,
  snapshotDirty: false,
  unreadable: false,
  presence: undefined,
  cursor: undefined,
};

const step = (changes: Partial<DocStep>): DocStep => ({ ...nothing, ...changes });

/** How a window's edit was taken. */
export type LocalOutcome =
  /** Applied here; append it to the unsent edits ({@link DocSession.addPending}). */
  | "applied"
  /** No bytes: nothing changed in the window, nothing to do. */
  | "empty"
  /** The person may not edit now (a viewer, a newer format, access ended, the doc past its size limit): dropped. */
  | "refused"
  /** Too large for one frame: dropped, and `problem` says so until the next edit is taken. */
  | "too-large"
  /** Not a Yjs update: dropped. */
  | "invalid";

/** Marks the window's edits on the Yjs copy, so they are never forwarded back to it. */
const fromWindow = "window";
/** Marks the room's edits on the Yjs copy. */
const fromRoom = "room";

/** The update that changes nothing: a viewer's answer to the room's `SyncStep1`. */
const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());

/** `seq`s for edits the cache could not keep: far past any rowid the cache gives. */
const firstMemorySeq = 0x8000_0000;

export interface DocSessionInit {
  readonly sessionId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  /** What this device has of the doc. */
  readonly snapshot: Uint8Array | undefined;
  readonly unsent: ReadonlyArray<UnsentDocUpdate>;
  /** The doc as the workspace's list last said, if it lists it. */
  readonly listed: { readonly role: DocAccessRole; readonly formatVersion: number } | undefined;
  /**
   * The document's kind, whose formats decide whether this app may edit it
   * (`isKnownDocFormat`); a prose doc when left out. A guess for a doc
   * opened unlisted, until the list names it ({@link DocSession.setKind}).
   */
  readonly kind?: DocKind;
  /**
   * The sentences `problem` uses; when left out, this computer's, naming
   * the doc as its kind is called (`docSyncNoticesOf`).
   */
  readonly notices?: DocSyncNotices;
}

/**
 * A fresh Yjs copy of `snapshot` with the `unsent` edits applied; one that
 * is not a Yjs update is skipped.
 */
const docOf = (snapshot: Uint8Array | undefined, unsent: ReadonlyArray<UnsentDocUpdate>) => {
  const ydoc = new Y.Doc({ gc: true });
  const updates = [
    ...(snapshot === undefined ? [] : [snapshot]),
    ...unsent.map((each) => each.update),
  ];
  for (const update of updates) {
    try {
      Y.applyUpdate(ydoc, update, fromRoom);
    } catch {
      // A cache row this app did not write as it reads it: skipped, as a
      // copy the room corrects.
    }
  }
  return ydoc;
};

/** The merged Yjs state of `snapshot` and `unsent`, for a rescued copy (`docRescue.ts`). */
export const mergedDocState = (
  snapshot: Uint8Array | undefined,
  unsent: ReadonlyArray<UnsentDocUpdate>,
) => Y.encodeStateAsUpdate(docOf(snapshot, unsent));

export const makeDocSession = (init: DocSessionInit) => {
  const { sessionId, accountId, workspaceId, docId } = init;
  let ydoc = docOf(init.snapshot, init.unsent);
  let pending: Array<PendingUpdate> = init.unsent.map((each) => ({ ...each, durable: true }));
  let memorySeq = firstMemorySeq;
  /** Roughly how large the merged copy is, in bytes; measured exactly once it nears the limit. */
  let approxBytes =
    (init.snapshot?.length ?? 0) + init.unsent.reduce((sum, each) => sum + each.update.length, 0);

  let status: DocSessionStatus = "connecting";
  /** Whether the socket is open and the room said hello. */
  let live = false;
  let roomRole: DocAccessRole | null = null;
  let roomFormat: number | null = null;
  let roomProtocolNewer = false;
  let maxDocBytes = docMaxEncodedBytes;
  let synced = false;
  let unsentConflict: "read-only" | null = null;
  let hasUnsentRescue = false;
  /**
   * The doc has passed what the room takes (its size limit, or a frame's):
   * nothing is sent, and the window's edits are refused, until a new
   * connection finds the copy fits again.
   */
  let tooLarge = false;
  /**
   * An edit could not be saved for the doc's size (it passed the limit
   * here, or the room said so): the banner says so until the room takes
   * an edit again, even once a workbook's refused edits are dropped.
   */
  let limitReached = false;
  /** The copy measured at least {@link docSizeWarningShare} of the limit. */
  let nearLimit = false;
  /** `approxBytes` when the copy was last measured exactly, so a doc near the warning is not measured at every keystroke. */
  let measuredBytes = Number.NEGATIVE_INFINITY;
  let problem: string | null = null;
  /** The window's last edit was dropped as too large for a frame. */
  let editTooLarge = false;
  /** The unsent edits sent on this connection, by `seq`. */
  let sent = new Set<number>();
  /** The frames sent on this connection that asked for an `Ack`, in the order they left. */
  let frames: Array<{ readonly clientSeq: number; readonly seqs: ReadonlyArray<number> }> = [];
  /** Who the room last said is here; nobody while not live. */
  let presence: DocPresenceNow = nobody;
  /** The window's own cursor, sent again on each new connection; `null` when it has none. */
  let localCursor: {
    readonly anchor: string | null;
    readonly head: string | null;
    readonly cells?: DocCellsCursor;
  } | null = null;
  let docKind: DocKind = init.kind ?? "doc";

  const notices = (): DocSyncNotices => init.notices ?? docSyncNoticesOf(docKind);
  const role = (): DocAccessRole | null => roomRole ?? init.listed?.role ?? null;
  const unsupportedFormat = () =>
    roomProtocolNewer || !isKnownDocFormat(roomFormat ?? init.listed?.formatVersion ?? 0, docKind);
  const ended = () => status === "access-ended" || status === "deleted" || status === "closed";
  const canEdit = () => !ended() && !unsupportedFormat() && role() === "edit";
  const canSend = () => live && canEdit() && !tooLarge && unsentConflict === null;
  /** A viewer has no caret to show; the room ignores one anyway. */
  const showsCursor = () => live && !ended() && role() !== null && role() !== "view";

  /**
   * The window's cursor as a frame (`null`s when it has none), when the room
   * should hear it now. What it types into a cell goes only while it may
   * edit: a value it cannot save never shows on the others' screens.
   */
  const cursorFrames = (): ReadonlyArray<Uint8Array> => {
    if (!showsCursor()) {
      return [];
    }
    const cells = localCursor?.cells;
    return [
      encodeDocSyncFrame({
        kind: "Cursor",
        anchor: localCursor?.anchor ?? null,
        head: localCursor?.head ?? null,
        ...(cells === undefined
          ? {}
          : { cells: canEdit() || cells.editing === null ? cells : { ...cells, editing: null } }),
      }),
    ];
  };

  /** Forgets who is here: answers nobody for the window when it had heard of someone. */
  const leavePresence = (): DocPresenceNow | undefined => {
    if (presence.people.length === 0 && presence.cursorConnections.length === 0) {
      return undefined;
    }
    presence = nobody;
    return presence;
  };

  const state = (): DocSessionState => ({
    sessionId,
    accountId,
    workspaceId,
    docId,
    status,
    role: role(),
    canEdit: canEdit() && !tooLarge,
    unsupportedFormat: unsupportedFormat(),
    synced,
    unsentCount: pending.length,
    unsentConflict,
    hasUnsentRescue,
    problem: tooLarge
      ? notices().tooLarge
      : unsentConflict !== null
        ? notices().readOnly
        : (problem ?? (editTooLarge ? notices().editTooLarge : null)),
    sizeLimit: tooLarge || limitReached ? "reached" : nearLimit ? "near" : "under",
  });

  /** The doc passed its size limit: nothing more is sent, and the banner says so. */
  const reachLimit = () => {
    tooLarge = true;
    limitReached = true;
  };

  /** The merged copy as one Yjs update; also measures it. */
  const encode = () => {
    const bytes = Y.encodeStateAsUpdate(ydoc);
    approxBytes = bytes.length;
    return bytes;
  };

  /**
   * Whether the copy just came near its size limit: measured exactly once
   * the rough size passes the warning, and again only after it grew by a
   * hundredth of the limit since.
   */
  const judgeNearLimit = (): boolean => {
    const warnAt = maxDocBytes * docSizeWarningShare;
    if (nearLimit || approxBytes < warnAt || approxBytes - measuredBytes < maxDocBytes / 100) {
      return false;
    }
    measuredBytes = encode().length;
    nearLimit = measuredBytes >= warnAt;
    return nearLimit;
  };

  /** One `Update` frame carrying `group`, recorded as sent. */
  const frameOf = (group: ReadonlyArray<PendingUpdate>, update: Uint8Array) => {
    const seqs = group.map((each) => each.seq);
    const clientSeq = seqs[seqs.length - 1] ?? 0;
    for (const seq of seqs) {
      sent.add(seq);
    }
    frames.push({ clientSeq, seqs });
    return encodeDocSyncFrame({ kind: "Update", clientSeq, update });
  };

  /** Frames carrying every unsent edit not sent on this connection yet, when it may send. */
  const flush = (): ReadonlyArray<Uint8Array> => {
    if (!canSend()) {
      return [];
    }
    const unsentHere = pending.filter((each) => !sent.has(each.seq));
    return groupForFrames(unsentHere).flatMap((group) => {
      if (group.length === 1 && group[0] !== undefined) {
        return [frameOf(group, group[0].update)];
      }
      let merged: Uint8Array;
      try {
        merged = Y.mergeUpdates(group.map((each) => each.update));
      } catch {
        // A cached row this app cannot merge: each goes alone, so the
        // room's `invalid_frame` names (and drops) only the bad one.
        return group.map((each) => frameOf([each], each.update));
      }
      return [frameOf(group, merged)];
    });
  };

  /**
   * Takes the frame answered for `clientSeq` off the record, with every
   * frame sent before it (the room answers in order). Answers them, the
   * answered one last; none when no frame of this connection has it.
   */
  const answered = (clientSeq: number) => {
    const at = frames.findIndex((frame) => frame.clientSeq === clientSeq);
    if (at === -1) {
      return [];
    }
    const done = frames.slice(0, at + 1);
    frames = frames.slice(at + 1);
    return done;
  };

  /** Drops the unsent edits `seqs`; answers the durable ones, for the cache. */
  const dropPending = (seqs: ReadonlySet<number>) => {
    const removed = pending.filter((each) => seqs.has(each.seq) && each.durable);
    pending = pending.filter((each) => !seqs.has(each.seq));
    for (const seq of seqs) {
      sent.delete(seq);
    }
    return removed.map((each) => each.seq);
  };

  const applyFromRoom = (update: Uint8Array): boolean => {
    try {
      Y.applyUpdate(ydoc, update, fromRoom);
      approxBytes += update.length;
      return true;
    } catch {
      return false;
    }
  };

  /** Judges unsent edits again on a live connection, after whether the person may edit could have changed. */
  const rejudgeEditing = (couldEdit: boolean) => {
    if (!canEdit()) {
      // No edit can follow to clear it.
      editTooLarge = false;
      if (pending.length > 0) {
        unsentConflict = "read-only";
      }
      return;
    }
    unsentConflict = null;
    if (!couldEdit) {
      // Edit access came back on this connection: edits the room
      // refused as `read_only` go again.
      sent = new Set();
      frames = [];
    }
  };

  const receiveFrame = (frame: DocSyncFrame): DocStep => {
    switch (frame.kind) {
      case "Hello": {
        const couldEdit = canEdit();
        roomRole = frame.role;
        roomFormat = frame.formatVersion;
        roomProtocolNewer = frame.protocolVersion > docSyncProtocolVersion;
        maxDocBytes = Math.min(frame.maxDocBytes, docMaxEncodedBytes);
        if (!ended()) {
          live = true;
          status = "live";
        }
        rejudgeEditing(couldEdit);
        judgeNearLimit();
        // A fresh connection has no cursor to clear: send only a real one.
        return step({
          frames: localCursor === null ? flush() : [...flush(), ...cursorFrames()],
          stateChanged: true,
        });
      }
      case "SyncStep1": {
        let update = emptyUpdate;
        let becameTooLarge = false;
        if (canEdit() && !tooLarge) {
          try {
            update = Y.encodeStateAsUpdate(ydoc, frame.stateVector);
          } catch {
            return step({ unreadable: true });
          }
          // `SyncStep2` is its kind byte and the update. One the room would
          // refuse closes the connection, again at every reconnect.
          if (1 + update.length > docMaxFrameBytes) {
            update = emptyUpdate;
            reachLimit();
            becameTooLarge = true;
          }
        }
        return step({
          frames: [encodeDocSyncFrame({ kind: "SyncStep2", update })],
          stateChanged: becameTooLarge,
        });
      }
      case "SyncStep2":
      case "Update": {
        if (!applyFromRoom(frame.update)) {
          return step({ unreadable: true });
        }
        const firstSync = frame.kind === "SyncStep2" && !synced;
        if (firstSync) {
          synced = true;
        }
        const nowNear = judgeNearLimit();
        return step({
          forward: frame.update,
          snapshotDirty: true,
          stateChanged: firstSync || nowNear,
        });
      }
      case "Ack": {
        const done = answered(frame.clientSeq);
        if (done.length === 0) {
          return nothing;
        }
        const removed = dropPending(new Set(done.flatMap((each) => each.seqs)));
        // The room took an edit: the doc fits its limit again.
        limitReached = false;
        return step({ removed, stateChanged: true, snapshotDirty: true });
      }
      case "Error": {
        const done = frame.clientSeq === undefined ? [] : answered(frame.clientSeq);
        const exact = done[done.length - 1];
        if (frame.code === "read_only") {
          // Not stored: sent again if edit access comes back on this connection.
          for (const seq of exact?.seqs ?? []) {
            sent.delete(seq);
          }
          if (pending.length > 0) {
            unsentConflict = "read-only";
          }
          return step({ stateChanged: true });
        }
        if (frame.code === "doc_too_large") {
          reachLimit();
          return step({ stateChanged: true });
        }
        // `invalid_frame`: the room could not read it. An edit it names is
        // dropped, or it would be refused again at every reconnect.
        const removed = exact === undefined ? [] : dropPending(new Set(exact.seqs));
        return step({ removed, stateChanged: exact !== undefined, unreadable: true });
      }
      case "Presence":
        if (!live) {
          return nothing;
        }
        presence = { people: frame.people, cursorConnections: frame.cursorConnections };
        return step({ presence });
      case "RemoteCursor": {
        if (!live) {
          return nothing;
        }
        const { kind: _kind, ...cursor } = frame;
        return step({ cursor });
      }
      case "Cursor":
        // Only ever sent to the room.
        return step({ unreadable: true });
    }
    return frame satisfies never;
  };

  // A copy cached near its limit warns as it opens.
  judgeNearLimit();

  return {
    sessionId,
    accountId,
    workspaceId,
    docId,
    state,
    encode,

    /** The doc's unsent edits, oldest first. */
    pending: (): ReadonlyArray<PendingUpdate> => pending,

    /** Whether the doc can no longer reach its room: access ended, deleted, or closed. */
    isEnded: ended,

    /** Whether the person may edit the doc now: `edit`, a format this app knows, access not ended. */
    canEdit,

    /**
     * Whether the room refuses unsent edits of a workbook (its person may
     * no longer edit, or the workbook is at its size limit): they are
     * dropped and the copy starts again from the room's, since a grid has
     * no place to show edits nobody will see. A prose doc keeps them, for
     * a rescue. Never once access ended or the doc was deleted: those
     * edits wait for "Save as a new private sheet" or Discard. Never
     * offline either: the copy would start over with no room to fill it.
     */
    dropsRefusedEdits: (): boolean =>
      docKind === "sheets" &&
      !ended() &&
      pending.length > 0 &&
      (unsentConflict !== null || (live && tooLarge)),

    /** The doc's kind: each unsent edit is kept under it, and a rescue copy is of it. */
    kind: (): DocKind => docKind,

    /**
     * The list named the doc's kind (it opened unlisted, as a guess): its
     * format is judged under it from now on, and edits it may now send go.
     */
    setKind: (listed: DocKind): DocStep => {
      if (listed === docKind) {
        return nothing;
      }
      const couldEdit = canEdit();
      docKind = listed;
      if (live) {
        // As the room's `Hello` would have judged it under this kind.
        rejudgeEditing(couldEdit);
      }
      return step({ frames: flush(), stateChanged: true });
    },

    /**
     * Takes the unsent edits `seqs` out (saved elsewhere, as a copy);
     * answers the durable ones, for the cache. Edits added since stay.
     */
    removePending: (seqs: ReadonlyArray<number>): ReadonlyArray<number> =>
      dropPending(new Set(seqs)),

    /**
     * A new try to connect starts: nothing is sent on it yet. A copy past
     * the size limit tries again when it fits now; the room says again if
     * it does not. Why the last try failed no longer holds.
     */
    connecting: (): DocStep => {
      live = false;
      sent = new Set();
      frames = [];
      const left = leavePresence();
      const wasTooLarge = tooLarge;
      if (tooLarge && encode().length <= maxDocBytes) {
        tooLarge = false;
      }
      const hadProblem = problem !== null;
      problem = null;
      if (ended() || status === "connecting") {
        return wasTooLarge === tooLarge && !hadProblem
          ? step({ presence: left })
          : step({ stateChanged: true, presence: left });
      }
      status = "connecting";
      return step({ stateChanged: true, presence: left });
    },

    /** The socket opened: ask the room for what this copy lacks. */
    opened: (): DocStep =>
      step({
        frames: [encodeDocSyncFrame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(ydoc) })],
      }),

    /** The connection is down and waits for its next try; `notice` says why, when it is not a pause. */
    offline: (notice: string | null = null): DocStep => {
      live = false;
      sent = new Set();
      frames = [];
      const left = leavePresence();
      if (ended()) {
        return step({ presence: left });
      }
      const changed = status !== "offline" || problem !== notice;
      status = "offline";
      problem = notice;
      return step({ stateChanged: changed, presence: left });
    },

    /**
     * The window's cursor moved (or left the doc: `null`s and no `cells`):
     * sent at once when live, never stored, and sent again on the next
     * connection. A workbook's window sends its `cells` instead of positions.
     */
    cursor: (anchor: string | null, head: string | null, cells?: DocCellsCursor): DocStep => {
      const text = anchor !== null && head !== null;
      localCursor =
        !text && cells === undefined
          ? null
          : {
              anchor: text ? anchor : null,
              head: text ? head : null,
              ...(cells === undefined ? {} : { cells }),
            };
      const toSend = cursorFrames();
      return toSend.length === 0 ? nothing : step({ frames: toSend });
    },

    /** Who is here is no longer known (access ended, the doc closed): `[]` for the window. */
    leavePresence: (): DocStep => step({ presence: leavePresence() }),

    /** One binary frame from the room. */
    receive: (bytes: Uint8Array): DocStep => {
      const frame = decodeDocSyncFrame(bytes);
      return frame === null ? step({ unreadable: true }) : receiveFrame(frame);
    },

    /** A window's edit: checked, then applied here (never forwarded back). */
    applyLocal: (update: Uint8Array): LocalOutcome => {
      if (update.length === 0) {
        return "empty";
      }
      if (!canEdit() || tooLarge) {
        return "refused";
      }
      if (update.length > docMaxUpdateBytes) {
        editTooLarge = true;
        return "too-large";
      }
      try {
        Y.applyUpdate(ydoc, update, fromWindow);
      } catch {
        return "invalid";
      }
      approxBytes += update.length;
      return "applied";
    },

    /**
     * Adds an applied window edit to the unsent edits, with the cache's
     * `seq`, or one of memory's when the cache could not keep it. A doc
     * that grows past its limit stops sending (`tooLarge`): the room would
     * refuse it.
     */
    addPending: (update: Uint8Array, seq: number | undefined): DocStep => {
      editTooLarge = false;
      pending.push(
        seq === undefined
          ? { seq: memorySeq++, update, durable: false }
          : { seq, update, durable: true },
      );
      if (!tooLarge && approxBytes > maxDocBytes && encode().length > maxDocBytes) {
        reachLimit();
      }
      judgeNearLimit();
      return step({ stateChanged: true, snapshotDirty: true });
    },

    /** Frames for the unsent edits not sent yet, when the doc may send now. */
    flush: (): DocStep => step({ frames: flush() }),

    /**
     * The room or the check said the person lost the doc, or it was
     * deleted: nothing reconnects. Answers whether unsent edits are kept
     * for a rescue.
     */
    end: (kind: "access-ended" | "deleted"): boolean => {
      live = false;
      status = kind;
      editTooLarge = false;
      hasUnsentRescue = pending.length > 0;
      return hasUnsentRescue;
    },

    /** The doc was closed here. */
    close: () => {
      live = false;
      status = "closed";
    },

    /**
     * The unsent edits were discarded (or saved as a copy): a fresh, empty
     * copy, so the room's state alone fills it again. Answers its
     * snapshot, for the window.
     */
    reset: (): Uint8Array => {
      ydoc = new Y.Doc({ gc: true });
      pending = [];
      sent = new Set();
      frames = [];
      synced = false;
      unsentConflict = null;
      hasUnsentRescue = false;
      tooLarge = false;
      editTooLarge = false;
      // `limitReached` stays: the room's copy is still at its limit. Measured again as it fills.
      nearLimit = false;
      measuredBytes = Number.NEGATIVE_INFINITY;
      return encode();
    },
  };
};

export type DocSession = ReturnType<typeof makeDocSession>;
