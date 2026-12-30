import {
  type DocConnectionEnd,
  type DocPresenceNow,
  type DocSessionState,
  type DocStep,
  docSendDelayMillis,
  docSnapshotDelayMillis,
  docSyncNoticesOf,
  makeDocSession,
  mergedDocState,
} from "@zeke/doc-sync";
import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";
import type { DocLocalPlace, DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
import { reconnectDelayMillis, stableAfterMillis } from "@zeke/shared/reconnectTimings";
import type { ApiClient } from "../lib/apiClient.ts";
import type { CachedDoc, CacheDb, DocPlace } from "../lib/cacheDb.ts";
import {
  createDocConnection,
  type DocConnection,
  type DocSocketFactory,
} from "../lib/docConnection.ts";
import { saveRescueCopy } from "../lib/docRescue.ts";
import type { DocsAnswer } from "../lib/docs.ts";
import type { AppActivity, SetTimer } from "../lib/liveRoom.ts";
import type { Doc } from "../lib/wire.ts";

/**
 * One open doc's live sync on the phone, as the desktop app's `DocSync.ts`
 * runs it in its main process: its Yjs copy (`docSession.ts` in
 * `@zeke/doc-sync`), its connection to the doc's room
 * (`lib/docConnection.ts`), and the phone's copies of it in the cache.
 *
 * - Opening is instant: the cached snapshot and unsent edits make the
 *   first copy, which the editor gets before any network answer; the
 *   connection starts behind it.
 * - Every step on the doc's copy (an editor edit with its cache write,
 *   a frame from the room, the connection's turns, a rescue, a close) runs
 *   one at a time, in order, as the desktop's `open.lock` makes them: a
 *   room's `Hello` or the end of access never lands between an edit and
 *   its cache write.
 * - The editor's edits queue in order, are applied here, written to the
 *   cache (`unsent_doc_updates`, whose `seq` is the frame's `clientSeq`)
 *   and sent a moment later in one frame when the doc may send. Only the
 *   room's `Ack` takes them out.
 * - The room's edits are applied here and passed to the editor as they
 *   are. The merged copy is saved a moment after a change
 *   (`docSnapshotDelayMillis`), at once when iOS sends the app to the
 *   background, and at a close that keeps the copies.
 * - When the person loses the doc or it is deleted, nothing reconnects.
 *   Without unsent edits its copies are forgotten; with some, they are
 *   kept, and the person can save them as a new private doc
 *   (`saveUnsentCopy`, or `saveClosedDocRescue` from the docs list) or
 *   discard them.
 *
 * Plain TypeScript over injected services, so Vitest drives it end to end
 * with a fake socket and clock and a real `node:sqlite` cache. Nothing
 * here logs a token, an id or a doc's bytes.
 */

/** What the phone shows about an open document's sync, naming it as its kind is called. */
export const phoneDocNoticesOf = (kind: DocKind) =>
  ({
    ...docSyncNoticesOf(kind, "phone"),
    nothingToSave: "There are no unsaved edits to save.",
    stillEditable: `You can still edit this ${docKindNounOf(kind)}, so your edits are saved to it.`,
  }) as const;

/** What the phone shows about an open prose doc's sync. */
export const phoneDocNotices = phoneDocNoticesOf("doc");

export interface DocSyncServices {
  readonly api: Pick<ApiClient, "checkDocLive" | "createDoc" | "deleteDoc">;
  readonly cache: Pick<
    CacheDb,
    | "loadCachedDoc"
    | "loadCachedDocMeta"
    | "saveDocSnapshot"
    | "appendUnsentDocUpdate"
    | "deleteUnsentDocUpdates"
    | "forgetDoc"
  >;
  readonly openSocket: DocSocketFactory;
  readonly appActivity: AppActivity;
  readonly setTimer: SetTimer;
  /** A number in [0, 1), for the jitter of pauses and checks. */
  readonly random: () => number;
  readonly now: () => number;
  /** A fresh random id for an open doc's session. */
  readonly newSessionId: () => string;
}

/** What the editor hears about the open doc. */
export interface DocSyncListener {
  /** Replaces the editor's whole copy with this Yjs update. */
  readonly snapshot: (update: Uint8Array, state: DocSessionState) => void;
  /** One of the room's edits, for the editor to apply. */
  readonly update: (update: Uint8Array) => void;
  readonly state: (state: DocSessionState) => void;
  /** Who is in the doc now; nobody once the connection is down. */
  readonly presence: (presence: DocPresenceNow) => void;
  readonly cursor: (cursor: DocRemoteCursor) => void;
}

export interface OpenDocSyncOptions {
  readonly serverOrigin: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  /**
   * The document's kind, as the screen that opens it knows it; else as the
   * phone last heard (its cached listing); else a prose doc.
   */
  readonly kind?: DocKind;
  /** The account's signed-in token, read again before each try; `undefined` once signed out. */
  readonly tokenOf: () => Promise<string | undefined>;
  readonly services: DocSyncServices;
  readonly listener: DocSyncListener;
  /**
   * The room or the check refused the token, or none was there: check the
   * account before anything else, and `reconnect` once it is confirmed.
   */
  readonly onSessionEnded?: () => void;
  /** The docs of the workspace with unsent edits may have changed, for the docs list. */
  readonly onUnsentChanged?: () => void;
  /**
   * The editor left before the doc opened: aborted before or while the
   * cached copy is read, the doc opens closed, with no connection and
   * nothing told or written.
   */
  readonly signal?: AbortSignal;
}

export interface CloseDocOptions {
  /**
   * `false` when the cache is going (signing out, leaving the workspace):
   * the queued edits are dropped and nothing is written. Default `true`.
   */
  readonly keepCopies?: boolean;
}

/**
 * Where the open doc stands here: `open` writes its copies to the cache;
 * `ended` (access ended without unsent edits, or its rescue is done) and
 * `closed` write nothing.
 */
type Phase = "open" | "ended" | "closed";

/** What a rescue saves: the merged copy and the `seqs` of the unsent edits in it. */
interface Rescue {
  readonly seqs: ReadonlyArray<number>;
  readonly bytes: Uint8Array;
}

/** Runs `work`, swallowing a failure: the cache is a copy, and a failed write is retried by the next. */
const quietly = async (work: () => Promise<unknown>) => {
  try {
    await work();
  } catch {
    // The room has the doc; the next write or open corrects the copy.
  }
};

const ignore = () => undefined;

const placeKey = (place: DocPlace) => `${place.accountId}\0${place.workspaceId}\0${place.docId}`;

/**
 * The closes still writing, by doc: a doc opened again, or rescued from
 * the docs list, reads its copies only once the last close wrote them.
 */
const closingDocs = new Map<string, Promise<void>>();

const closeWritten = (place: DocPlace) => closingDocs.get(placeKey(place)) ?? Promise.resolve();

/**
 * A rescue of `place` was saved as a copy while the doc is not open: its
 * `seqs` leave the cache, and the snapshot, which holds them merged in,
 * goes with the last of them.
 */
const rescueSavedInCache = async (
  cache: Pick<CacheDb, "loadCachedDoc" | "deleteUnsentDocUpdates" | "forgetDoc">,
  place: DocPlace,
  seqs: ReadonlyArray<number>,
) =>
  quietly(async () => {
    await cache.deleteUnsentDocUpdates(place, seqs);
    if ((await cache.loadCachedDoc(place)).unsent.length === 0) {
      await cache.forgetDoc(place);
    }
  });

export interface ClosedDocRescueOptions {
  readonly serverOrigin: string;
  readonly place: DocPlace;
  /** The account's signed-in token; `undefined` once signed out. */
  readonly tokenOf: () => Promise<string | undefined>;
  readonly services: Pick<DocSyncServices, "api" | "cache" | "openSocket" | "setTimer">;
  /** The docs of the workspace with unsent edits may have changed, for the docs list. */
  readonly onUnsentChanged?: () => void;
}

/**
 * Saves the unsent edits of a doc that is not open here (from the docs
 * list), merged with its cached copy, as a new Private doc titled
 * "`title` (copy)", then forgets the edits it saved. An open doc saves
 * through its own `saveUnsentCopy`.
 */
export const saveClosedDocRescue = async (
  options: ClosedDocRescueOptions,
  title: string,
): Promise<DocsAnswer<Doc>> => {
  const { cache } = options.services;
  await closeWritten(options.place);
  let cached: CachedDoc;
  try {
    cached = await cache.loadCachedDoc(options.place);
  } catch {
    return { status: "error", message: phoneDocNotices.copyFailed };
  }
  if (cached.unsent.length === 0) {
    return { status: "error", message: phoneDocNotices.nothingToSave };
  }
  const token = await options.tokenOf().catch(() => undefined);
  if (token === undefined) {
    return { status: "error", message: phoneDocNotices.sessionEnded };
  }
  // A deck's or workbook's edits are saved as a copy of the same kind.
  const kind = (await cache.loadCachedDocMeta(options.place).catch(ignore))?.kind ?? "doc";
  const saved = await saveRescueCopy({
    api: options.services.api,
    openSocket: options.services.openSocket,
    setTimer: options.services.setTimer,
    serverOrigin: options.serverOrigin,
    token,
    workspaceId: options.place.workspaceId,
    title,
    bytes: mergedDocState(cached.snapshot, cached.unsent),
    kind,
    notices: phoneDocNoticesOf(kind),
  });
  if (saved.status === "done") {
    await rescueSavedInCache(
      cache,
      options.place,
      cached.unsent.map((each) => each.seq),
    );
    options.onUnsentChanged?.();
  }
  return saved;
};

/** Forgets the unsent edits and the copy of a doc that is not open here (from the docs list). */
export const discardClosedDocRescue = async (
  options: Pick<ClosedDocRescueOptions, "place" | "onUnsentChanged"> & {
    readonly services: { readonly cache: Pick<CacheDb, "forgetDoc"> };
  },
) => {
  await closeWritten(options.place);
  await quietly(() => options.services.cache.forgetDoc(options.place));
  options.onUnsentChanged?.();
};

/**
 * Opens the doc from the phone's copy at once and starts its connection.
 * Answers the open doc; the editor gets its first copy through
 * `listener.snapshot` before this resolves. A close of the same doc still
 * writing is waited for first.
 */
export const openDocSync = async (options: OpenDocSyncOptions) => {
  const { services, listener, signal } = options;
  const place: DocPlace = {
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    docId: options.docId,
  };
  await closeWritten(place);
  /** Read after every `await`: the editor may leave while the cache is read. */
  const left = () => signal?.aborted === true;
  const nothingCached: CachedDoc = { snapshot: undefined, unsent: [] };
  const cached = left()
    ? nothingCached
    : await services.cache.loadCachedDoc(place).catch(() => nothingCached);
  // The role and format the phone last heard, so an editor edits offline.
  const listed = left() ? undefined : await services.cache.loadCachedDocMeta(place).catch(ignore);
  const docKind: DocKind = options.kind ?? listed?.kind ?? "doc";
  const notices = phoneDocNoticesOf(docKind);
  const session = makeDocSession({
    sessionId: services.newSessionId(),
    ...place,
    snapshot: cached.snapshot,
    unsent: cached.unsent,
    listed:
      listed === undefined ? undefined : { role: listed.role, formatVersion: listed.formatVersion },
    kind: docKind,
    notices,
  });

  let phase: Phase = "open";
  let connection: DocConnection | undefined;
  /** When the connection's current try opened, while it is open. */
  let openedAt: number | undefined;
  /** Connections in a row that ended as `session-ended` without staying up, for the pause. */
  let sessionEndedInARow = 0;
  /** No new connection starts before this time: the pause after `session-ended`. */
  let reconnectAt = 0;
  let cancelReconnect: (() => void) | undefined;
  let cancelSend: (() => void) | undefined;
  let cancelSnapshot: (() => void) | undefined;
  let stopActivity: () => void = ignore;
  /**
   * The editor's copy the queued edits were made on. It moves on when the
   * editor's copy is replaced (an edit given back, a fresh start, a close
   * that drops the copies): edits queued on the old copy are dropped.
   */
  let localEpoch = 0;
  /** The save of a rescue in hand, which a second ask shares. */
  let rescuing: Promise<DocsAnswer<Doc>> | undefined;
  /** Set as `close` is called: from then on nothing connects, queues or schedules. */
  let closing: Promise<void> | undefined;
  /** Look again whether the edits they wait for left, after each step (`flushPending`). */
  const flushWaiters = new Set<() => void>();
  /** Read through a call: `closing` is set while an `await` waits. */
  const closingNow = () => closing;

  /** The tail of the doc's steps: each runs after the one before has finished. */
  let lock: Promise<unknown> = Promise.resolve();

  /** Runs `work` after every step asked before it; a failed step never stops the next. */
  const serially = <A>(work: () => A | Promise<A>): Promise<A> => {
    const next = lock.then(work);
    lock = next.catch(ignore);
    return next;
  };

  /** A step nobody waits for: a failure in it (a listener's throw) is dropped. */
  const later = (work: () => unknown) => {
    serially(work).catch(ignore);
  };

  const tellUnsent = () => options.onUnsentChanged?.();

  /** Writes the doc's merged copy now, while it is `open`. Run as a step. */
  const saveSnapshot = async () => {
    cancelSnapshot?.();
    cancelSnapshot = undefined;
    if (phase !== "open") {
      return;
    }
    await quietly(() => services.cache.saveDocSnapshot(place, session.encode(), services.now()));
  };

  const saveSnapshotSoon = () => {
    if (cancelSnapshot !== undefined || closing !== undefined) {
      return;
    }
    cancelSnapshot = services.setTimer(() => {
      cancelSnapshot = undefined;
      later(saveSnapshot);
    }, docSnapshotDelayMillis);
  };

  /** Does what `step` says: frames out, the room's update to the editor, the cache. */
  const act = (step: DocStep) => {
    for (const frame of step.frames) {
      connection?.send(frame);
    }
    if (step.forward !== undefined) {
      listener.update(step.forward);
    }
    if (step.presence !== undefined) {
      listener.presence(step.presence);
    }
    if (step.cursor !== undefined) {
      listener.cursor(step.cursor);
    }
    if (step.removed.length > 0) {
      const removed = step.removed;
      void quietly(async () => {
        await services.cache.deleteUnsentDocUpdates(place, removed);
        if (session.pending().length === 0) {
          tellUnsent();
        }
      });
    }
    if (step.snapshotDirty) {
      saveSnapshotSoon();
    }
    if (step.stateChanged) {
      listener.state(session.state());
    }
    for (const look of flushWaiters) look();
  };

  /** Sends the unsent edits not sent yet, a moment from now, as one frame. */
  const sendSoon = () => {
    if (cancelSend !== undefined || closing !== undefined) {
      return;
    }
    cancelSend = services.setTimer(() => {
      cancelSend = undefined;
      later(() => act(session.flush()));
    }, docSendDelayMillis);
  };

  /**
   * One editor edit, made on the copy of `epoch`: applied here, written to
   * the cache, and sent soon. Run as a step.
   */
  const keepLocal = async (update: Uint8Array, epoch: number) => {
    if (epoch !== localEpoch || phase === "closed") {
      // Made on a copy since replaced, or closed without keeping copies.
      return;
    }
    const outcome = session.applyLocal(update);
    if (outcome === "empty") {
      return;
    }
    if (outcome !== "applied") {
      // Edits queued behind it were made on the editor's copy that holds
      // the dropped one: the copy sent below replaces them.
      localEpoch += 1;
      // The editor already shows the edit: it gets this copy back, and `problem` says why.
      listener.snapshot(session.encode(), session.state());
      return;
    }
    let seq: number | undefined;
    try {
      seq = await services.cache.appendUnsentDocUpdate(place, update, services.now());
    } catch {
      // Kept in memory until it is sent (`addPending` with no `seq`).
      seq = undefined;
    }
    const wasEmpty = session.pending().length === 0;
    act(session.addPending(update, seq));
    sendSoon();
    if (wasEmpty) {
      tellUnsent();
    }
  };

  /** The person lost the doc, or it was deleted: keep a rescue, or forget it. Run as a step. */
  const endAccess = async (kind: "access-ended" | "deleted") => {
    const kept = session.end(kind);
    act(session.leavePresence());
    if (kept) {
      // Written now, so the rescue survives the app being closed too.
      await saveSnapshot();
    } else {
      if (phase === "open") {
        phase = "ended";
      }
      cancelSnapshot?.();
      cancelSnapshot = undefined;
      await quietly(() => services.cache.forgetDoc(place));
    }
    listener.state(session.state());
    tellUnsent();
  };

  /** The token was refused, or none was there: offline until the account is checked. Run as a step. */
  const sessionEnded = () => {
    // The account is checked first (`onSessionEnded`); a token it
    // confirms reconnects through `reconnect`, after a pause that grows
    // while the doc's check refuses a token the account keeps.
    const now = services.now();
    const stable = openedAt !== undefined && now - openedAt >= stableAfterMillis;
    const attempt = stable ? 0 : sessionEndedInARow;
    sessionEndedInARow = attempt + 1;
    reconnectAt = now + reconnectDelayMillis(attempt, services.random());
    act(session.offline(notices.sessionEnded));
    options.onSessionEnded?.();
  };

  const connectionEnded = (ended: DocConnection, end: DocConnectionEnd) => {
    if (connection === ended) {
      connection = undefined;
    }
    later(() => (end === "access-ended" || end === "deleted" ? endAccess(end) : sessionEnded()));
  };

  /** Starts the doc's connection; nothing starts once the doc is closing. */
  const connect = () => {
    if (closing !== undefined) {
      return;
    }
    // A try that ends before it is `connecting` reads no earlier try's time.
    openedAt = undefined;
    const made = createDocConnection({
      serverOrigin: options.serverOrigin,
      workspaceId: place.workspaceId,
      docId: place.docId,
      tokenOf: options.tokenOf,
      checkDocLive: (token, workspaceId, docId) =>
        services.api.checkDocLive(token, workspaceId, docId),
      services,
      hooks: {
        connecting: () => {
          openedAt = undefined;
          later(() => act(session.connecting()));
        },
        opened: () => {
          openedAt = services.now();
          later(() => act(session.opened()));
        },
        heard: (bytes) => {
          // A frame that fails here unexpectedly is skipped: the connection keeps reading.
          later(() => act(session.receive(bytes)));
        },
        down: () => later(() => act(session.offline())),
        ended: (end) => connectionEnded(made, end),
      },
    });
    connection = made;
    made.start();
  };

  const disconnect = () => {
    cancelReconnect?.();
    cancelReconnect = undefined;
    const stopping = connection;
    connection = undefined;
    stopping?.stop();
  };

  /** Takes the doc's cached copies away and tells the docs list. */
  const forget = async () => {
    await quietly(() => services.cache.forgetDoc(place));
    tellUnsent();
  };

  /**
   * After every unsent edit left (discarded, or saved as a copy): start
   * again from the room's copy. Run as a step, never while closing.
   */
  const startOverAfterRescue = () => {
    if (session.isEnded()) {
      // Nothing reconnects; the doc only stops offering its rescue.
      phase = "ended";
      session.reset();
      listener.state(session.state());
      return;
    }
    disconnect();
    localEpoch += 1;
    const snapshot = session.reset();
    listener.snapshot(snapshot, session.state());
    connect();
  };

  /**
   * The rescue's copy and `seqs`, taken in one step, so an edit made later
   * is never counted as saved. Run as a step.
   */
  const rescueOf = (): DocsAnswer<Rescue> => {
    if (!session.isEnded() && session.canEdit()) {
      return { status: "error", message: notices.stillEditable };
    }
    const seqs = session.pending().map((each) => each.seq);
    return seqs.length === 0
      ? { status: "error", message: notices.nothingToSave }
      : { status: "done", value: { seqs, bytes: session.encode() } };
  };

  /**
   * The rescue was saved as a copy: only its `seqs` leave; edits made
   * since stay. Answers `false` when the doc began closing first, and the
   * cache is to be cleaned once it is closed. Run as a step.
   */
  const rescueSaved = async (seqs: ReadonlyArray<number>) => {
    if (closing !== undefined) {
      return false;
    }
    const removed = session.removePending(seqs);
    await quietly(() => services.cache.deleteUnsentDocUpdates(place, removed));
    if (session.pending().length > 0) {
      listener.state(session.state());
      tellUnsent();
      return true;
    }
    startOverAfterRescue();
    await forget();
    return true;
  };

  const saveUnsentCopy = async (title: string): Promise<DocsAnswer<Doc>> => {
    if (closing !== undefined) {
      return { status: "error", message: notices.copyFailed };
    }
    // After every edit queued before it.
    const rescue = await serially(rescueOf);
    if (rescue.status === "error") {
      return rescue;
    }
    const token = await options.tokenOf().catch(() => undefined);
    if (token === undefined) {
      return { status: "error", message: notices.sessionEnded };
    }
    // The upload runs outside the steps: it may take a while, and the
    // room's frames and the editor's edits go on meanwhile.
    const saved = await saveRescueCopy({
      api: services.api,
      openSocket: services.openSocket,
      setTimer: services.setTimer,
      serverOrigin: options.serverOrigin,
      token,
      workspaceId: place.workspaceId,
      title,
      bytes: rescue.value.bytes,
      kind: docKind,
      notices,
    });
    if (saved.status !== "done") {
      return saved;
    }
    const kept = await serially(() => rescueSaved(rescue.value.seqs)).catch(() => true);
    const closed = closingNow();
    if (!kept && closed !== undefined) {
      // Closed during the upload: the saved edits leave the cache once
      // the close wrote it, and the copy with the last of them.
      await closed;
      await rescueSavedInCache(services.cache, place, rescue.value.seqs);
      tellUnsent();
    }
    return saved;
  };

  /**
   * Closes the doc: its connection stops; with `keepCopies`, after its
   * queued edits and its copy are written.
   */
  const closeNow = async (keepCopies: boolean) => {
    stopActivity();
    disconnect();
    cancelSend?.();
    cancelSend = undefined;
    if (!keepCopies) {
      // The cache is going: nothing more is written to it.
      phase = "closed";
      localEpoch += 1;
      cancelSnapshot?.();
      cancelSnapshot = undefined;
    }
    // With `keepCopies`, after every edit queued before it is written.
    await serially(async () => {
      cancelSend?.();
      cancelSend = undefined;
      // Nothing is sent any more: the queued edits are in the cache for the next open.
      await saveSnapshot();
      phase = "closed";
      session.close();
      act(session.leavePresence());
      listener.state(session.state());
    }).catch(ignore);
  };

  /** Whether a new connection may start: the doc is open, not ended, closing or connected. */
  const mayConnect = () =>
    closing === undefined && phase === "open" && !session.isEnded() && connection === undefined;

  const close = (closeOptions: CloseDocOptions = {}): Promise<void> => {
    if (closing !== undefined) {
      return closing;
    }
    const key = placeKey(place);
    const closed = closeNow(closeOptions.keepCopies ?? true);
    closing = closed;
    closingDocs.set(key, closed);
    void closed.then(() => {
      if (closingDocs.get(key) === closed) {
        closingDocs.delete(key);
      }
    });
    return closed;
  };

  const flushPending = async (withinMillis: number): Promise<boolean> => {
    // After every edit queued before it. Only those made so far: someone who goes on writing
    // would keep it waiting.
    const waiting = await serially(() => {
      act(session.flush());
      return new Set(session.pending().map(({ seq }) => seq));
    });
    return new Promise((resolve) => {
      const finish = (isSent: boolean) => {
        cancelWait();
        flushWaiters.delete(look);
        resolve(isSent);
      };
      const look = () => {
        const { status } = session.state();
        if (!session.pending().some(({ seq }) => waiting.has(seq))) finish(true);
        else if (closing !== undefined || (status !== "live" && status !== "connecting")) {
          finish(false);
        }
      };
      const cancelWait = services.setTimer(() => finish(false), withinMillis);
      flushWaiters.add(look);
      look();
    });
  };

  // Checked again after the cache reads above, before anything connects or is told.
  if (left()) {
    // Left before it opened: closed from the start, nothing connects or is told.
    phase = "closed";
    session.close();
    closing = Promise.resolve();
  } else {
    // Written at once when iOS sends the app away: it may not come back.
    stopActivity = services.appActivity.subscribe((state) => {
      if (state === "background") {
        later(saveSnapshot);
      }
    });
    listener.snapshot(session.encode(), session.state());
    connect();
  }

  return {
    sessionId: session.sessionId,
    state: () => session.state(),

    /**
     * One editor edit, queued as a step at once, so a connection's turn
     * heard later never lands before it; never waits.
     */
    applyLocalUpdate: (update: Uint8Array) => {
      if (closing !== undefined) {
        return;
      }
      const epoch = localEpoch;
      // A failed step (a listener's throw) leaves the next edits to be applied.
      later(() => keepLocal(update, epoch));
    },

    /** The editor's cursor (`null`s: none), for the others; never stored. */
    sendCursor: (anchor: string | null, head: string | null) => {
      if (closing === undefined) {
        later(() =>
          act(
            session.cursor(
              anchor === null || head === null ? null : { kind: "text", anchor, head },
            ),
          ),
        );
      }
    },

    /**
     * This phone's place in a deck (a slide) or a workbook (cells), or
     * `null` for none, for the others; never stored.
     */
    sendPlace: (next: DocLocalPlace) => {
      if (closing === undefined) {
        later(() => act(session.cursor(next)));
      }
    },

    /**
     * Reconnects after the account's session was confirmed again
     * (`onSessionEnded`), once its pause is over. Nothing happens while
     * the doc is connected, ended, closing or closed.
     */
    reconnect: () => {
      later(() => {
        if (!mayConnect()) {
          return;
        }
        cancelReconnect?.();
        cancelReconnect = undefined;
        const wait = reconnectAt - services.now();
        if (wait <= 0) {
          connect();
          return;
        }
        cancelReconnect = services.setTimer(() => {
          cancelReconnect = undefined;
          later(() => {
            if (mayConnect()) {
              connect();
            }
          });
        }, wait);
      });
    },

    /**
     * Saves the doc's unsent edits, merged with the phone's copy, as a new
     * Private doc titled "`title` (copy)", then forgets the edits it
     * saved. Refused while the person can still edit the doc: its edits
     * are still on their way to the room. A second ask while one runs
     * shares its answer.
     */
    saveUnsentCopy: (title: string): Promise<DocsAnswer<Doc>> => {
      rescuing ??= saveUnsentCopy(title).finally(() => {
        rescuing = undefined;
      });
      return rescuing;
    },

    /** Forgets the doc's unsent edits and copy; the doc starts again from the room's. */
    discardUnsent: async () => {
      if (closing !== undefined) {
        return;
      }
      const discarded = await serially(async () => {
        if (closing !== undefined) {
          return false;
        }
        startOverAfterRescue();
        await forget();
        return true;
      }).catch(() => true);
      const closed = closingNow();
      if (!discarded && closed !== undefined) {
        // Closing meanwhile: the copies it writes go once it is closed.
        await closed;
        await forget();
      }
    },

    /**
     * The doc's whole copy now, after every edit queued before the ask,
     * for an editor that loads again (its WebView's process ended).
     */
    currentCopy: (): Promise<{ readonly update: Uint8Array; readonly state: DocSessionState }> =>
      serially(() => ({ update: session.encode(), state: session.state() })),

    /**
     * Sends every edit made in the doc until now, and waits `withinMillis` for the room to have
     * them; whether it has. `false` at once while the doc is offline.
     */
    flushPending,

    /** Writes the queued edits and the doc's copy now. */
    saveNow: async () => {
      await serially(saveSnapshot).catch(ignore);
    },

    /**
     * Closes the doc: its connection stops, after its queued edits and its
     * copy are written, or, with `keepCopies: false`, writing nothing.
     * Asked again, answers the same close.
     */
    close,

    /** Closes the doc writing nothing, and forgets its copies: it was deleted here. */
    closeAndForget: async () => {
      await close({ keepCopies: false });
      await forget();
    },
  };
};

export type DocSync = Awaited<ReturnType<typeof openDocSync>>;
