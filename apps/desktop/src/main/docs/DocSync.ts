import {
  type DocConnectionEnd,
  type DocSession,
  type DocStep,
  docMaxUpdateBytes,
  docSendDelayMillis,
  docSnapshotDelayMillis,
  docSyncNoticesOf,
  isRescueCopyTooLarge,
  type LocalOutcome,
  makeDocSession,
  mergedDocState,
} from "@zeke/doc-sync";
import type { Doc } from "@zeke/shared";
import { docAgentUndoWaitsMillis } from "@zeke/shared/docAgentRunWords";
import type { DocLocalPlace } from "@zeke/shared/docSyncProtocol";
import { reconnectDelayMillis, stableAfterMillis } from "@zeke/shared/reconnectTimings";
import { Clock, Context, Effect, Fiber, Layer, Queue, Random, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import type { DocOpenAnswer, DocsAnswer, DocSessionEvent, SavedDocCopy } from "../../docsIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { findSession } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { makeCoalesced } from "../coalesced.ts";
import { DocMediaPictures } from "../docMediaPictures/DocMediaPictures.ts";
import { makeFollowers } from "../followers.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { makeDocConnectionRunner } from "./docConnection.ts";
import { docNotices } from "./docNotices.ts";
import { readRoomStateVector, saveRescueCopy, uploadDocState } from "./docRescue.ts";
import { DocSocket, type DocSocketConnection } from "./DocSocket.ts";

/**
 * The open doc's live sync in the main process: one doc at a time (opening
 * another closes it), its Yjs copy (`docSession.ts` in `@zeke/doc-sync`),
 * its connection to the doc's room (`docConnection.ts`), and this
 * computer's copies of it in the cache.
 *
 * - Opening is instant: the cached snapshot and unsent edits make the
 *   first copy, which the window gets before any network answer; the
 *   connection starts behind it.
 * - The window's edits arrive without an answer (`applyLocalUpdate`),
 *   queue in order, are applied here, written durably to the cache
 *   (`unsent_doc_updates`, whose `seq` is the frame's `clientSeq`), and
 *   sent a moment later in one frame when the doc may send. Only the
 *   room's `Ack` takes them out.
 * - The room's edits are applied here and passed to the window as they
 *   are. The merged copy is saved to the cache a moment after a change
 *   (`docSnapshotDelayMillis`), never once per frame, and at a close.
 * - When the person loses the doc (`accessEnded`, a 404 from the check) or
 *   it is deleted, nothing reconnects. Without unsent edits its copies are
 *   forgotten; with some, they are kept, and the window can save them as a
 *   new private doc (`saveUnsentDocCopy`) or discard them. So can a doc
 *   the person may only view now; one they can still edit cannot, since
 *   its edits are still on their way to the room.
 * - It follows the accounts and the workspaces: a doc of an account no
 *   longer signed in, or of a workspace the person left, closes.
 * - Opening, closing, forgetting and the rescue's steps run one at a time
 *   (`lifecycle`), so two quick opens never leave a second connection
 *   running behind the one on screen.
 *
 * Nothing here logs a token, an id or a doc's bytes: fixed sentences, with
 * at most a failure's name.
 */

/** Hears about every open doc's event, to pass it on to the window. */
export class DocSyncListener extends Context.Service<
  DocSyncListener,
  { event(event: DocSessionEvent): Effect.Effect<void> }
>()("@zeke/desktop/DocSyncListener") {}

/**
 * Where an open doc stands here:
 *
 * - `open`: shown, and its copies are written to the cache.
 * - `ended`: still shown, but its copies were forgotten (access ended
 *   without unsent edits, or its rescue is done): nothing is written.
 * - `closed`: closed here; nothing is written.
 */
type OpenDocPhase = "open" | "ended" | "closed";

/** One run of a doc's connection; `connectionEnded` clears `OpenDoc.connection` only while it still names this one. */
interface DocConnection {
  fiber: Fiber.Fiber<void> | undefined;
}

/** One doc open here. */
interface OpenDoc {
  /** Owns the doc's kind too (`session.kind()`): a rescue copy is of it even once the doc has left the list. */
  readonly session: DocSession;
  /** The account's token when the doc opened: the doc closes once the account no longer holds it. */
  readonly token: string;
  /** Serializes the steps of the connection and of the window's edits, so frames leave in order. */
  readonly lock: Semaphore.Semaphore;
  /** The window's edits, oldest first, applied one at a time. */
  readonly local: Queue.Queue<Uint8Array>;
  phase: OpenDocPhase;
  /** The socket of the connection's current try, while it is open. */
  socket: DocSocketConnection | undefined;
  /** The connection, while it runs. */
  connection: DocConnection | undefined;
  /** The fiber that applies the window's edits, from `local`. */
  drain: Fiber.Fiber<void> | undefined;
  /** When the connection's current try opened, while it is open. */
  openedAt: number | undefined;
  /** Connections in a row that ended as `session-ended` without staying up, for the pause. */
  sessionEndedInARow: number;
  /** No new connection starts before this time (`Clock` millis): the pause after `session-ended`. */
  reconnectAt: number;
}

/** How often `flushPending` looks whether the room has the edits. */
const flushCheckMillis = 25;

/** What the log says about a window edit that was dropped. */
const droppedEditLogs = {
  refused: "The window sent a doc edit it may not make; it was dropped.",
  "too-large": "The window sent a doc edit too large for one frame; it was dropped.",
  invalid: "The window sent a doc edit that is not valid; it was dropped.",
} as const satisfies Record<Exclude<LocalOutcome, "applied" | "empty">, string>;

const sameDoc = (open: OpenDoc, accountId: string, workspaceId: string, docId: string) =>
  open.session.accountId === accountId &&
  open.session.workspaceId === workspaceId &&
  open.session.docId === docId;

const makeDocSync = (options: { readonly serverAddress: string | undefined }) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const server = yield* ServerApi;
    const cache = yield* Cache;
    const docSocket = yield* DocSocket;
    const pictures = yield* DocMediaPictures;
    const listener = yield* DocSyncListener;
    const scope = yield* Effect.scope;
    const coalesced = yield* makeCoalesced(scope);
    const { serverAddress } = options;
    /** One lifecycle step at a time: open, close, forget, the rescue's steps, following sign-ins. */
    const lifecycle = yield* Semaphore.make(1);
    /**
     * Steps waiting for or holding `lifecycle`. A close clears `current`
     * before it writes the doc, so a quit waits for these too (`needsSaveAtQuit`).
     */
    let stepsUnderWay = 0;
    const oneAtATime = <A, E, R>(step: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          stepsUnderWay += 1;
        }),
        () => lifecycle.withPermits(1)(step),
        () =>
          Effect.sync(() => {
            stepsUnderWay -= 1;
          }),
      );

    let current: OpenDoc | undefined;
    const unsentFollowers = makeFollowers<{
      readonly accountId: string;
      readonly workspaceId: string;
    }>();
    const tellUnsent = (accountId: string, workspaceId: string) =>
      unsentFollowers.tell({ accountId, workspaceId });

    const tokenOf = (accountId: string) =>
      Effect.map(findSession(accounts, accountId), (lookup) =>
        lookup.found ? lookup.session.token : undefined,
      );

    const emitState = (open: OpenDoc) =>
      listener.event({ kind: "state", state: open.session.state() });

    const saveSnapshot = (open: OpenDoc) =>
      Effect.gen(function* () {
        if (open.phase !== "open") {
          return;
        }
        const { accountId, workspaceId, docId } = open.session;
        yield* cache.saveDocSnapshot(accountId, workspaceId, docId, open.session.encode());
      });

    const saveSnapshotSoon = (open: OpenDoc) =>
      coalesced(
        `doc snapshot ${open.session.sessionId}`,
        Effect.sleep(docSnapshotDelayMillis).pipe(Effect.andThen(saveSnapshot(open))),
      );

    /**
     * A workbook's edits the room refused go (`dropRefused`), and its copy
     * starts again from the room's, asked for again on the same connection.
     * Run inside the step that said so, under the doc's lock: judged again
     * and done in one go, so an access that ended (`endAccess`, under the
     * same lock) keeps its edits for a rescue, and nothing is half dropped.
     */
    const dropRefusedEdits = (open: OpenDoc) =>
      Effect.gen(function* () {
        if (open.phase !== "open" || !open.session.dropsRefusedEdits()) {
          return;
        }
        const { accountId, workspaceId, docId } = open.session;
        const snapshot = open.session.reset();
        yield* cache.forgetDoc(accountId, workspaceId, docId);
        yield* tellUnsent(accountId, workspaceId);
        yield* listener.event({
          kind: "snapshot",
          sessionId: open.session.sessionId,
          update: snapshot,
          state: open.session.state(),
        });
        // Its `SyncStep1` from an empty copy: the room answers with all of its own.
        const socket = open.socket;
        if (socket !== undefined) {
          for (const frame of open.session.opened().frames) {
            yield* socket.sendBinary(frame);
          }
        }
      });

    /** Does what `step` says: frames out, the room's update to the window, the cache. */
    const act = (open: OpenDoc, step: DocStep): Effect.Effect<void> =>
      Effect.gen(function* () {
        const socket = open.socket;
        if (socket !== undefined) {
          for (const frame of step.frames) {
            yield* socket.sendBinary(frame);
          }
        }
        if (step.forward !== undefined) {
          yield* listener.event({
            kind: "update",
            sessionId: open.session.sessionId,
            update: step.forward,
          });
        }
        if (step.presence !== undefined) {
          yield* listener.event({
            kind: "presence",
            sessionId: open.session.sessionId,
            people: step.presence.people,
            cursorConnections: step.presence.cursorConnections,
          });
        }
        if (step.cursor !== undefined) {
          yield* listener.event({
            kind: "cursor",
            sessionId: open.session.sessionId,
            cursor: step.cursor,
          });
        }
        if (step.unreadable) {
          yield* Effect.logWarning("A doc's room sent something this app could not read.");
        }
        const { accountId, workspaceId, docId } = open.session;
        if (step.removed.length > 0) {
          yield* cache.deleteUnsentDocUpdates(accountId, workspaceId, docId, step.removed);
          if (open.session.pending().length === 0) {
            yield* tellUnsent(accountId, workspaceId);
          }
        }
        if (step.snapshotDirty) {
          yield* saveSnapshotSoon(open);
        }
        if (step.stateChanged) {
          yield* emitState(open);
        }
        if (step.dropRefused) {
          yield* dropRefusedEdits(open);
        }
      });

    /** Runs `next` on the session and acts on its step, one at a time per doc. */
    const run = (open: OpenDoc, next: (session: DocSession) => DocStep) =>
      open.lock.withPermits(1)(Effect.suspend(() => act(open, next(open.session))));

    /** Sends the unsent edits not sent yet, a moment from now, as one frame. */
    const sendSoon = (open: OpenDoc) =>
      coalesced(
        `doc send ${open.session.sessionId}`,
        Effect.sleep(docSendDelayMillis).pipe(
          Effect.andThen(run(open, (session) => session.flush())),
        ),
      );

    /**
     * Persists and records `applied` valid local edits, merging contiguous
     * updates whose byte sum fits within `docMaxUpdateBytes` into a single
     * cache row so bursts do not multiply SQLite writes.
     */
    const persistApplied = (open: OpenDoc, applied: ReadonlyArray<Uint8Array>) =>
      Effect.gen(function* () {
        if (applied.length === 0) {
          return false;
        }
        const { accountId, workspaceId, docId } = open.session;
        const groups: Array<Array<Uint8Array>> = [];
        let currentGroup: Array<Uint8Array> = [];
        let groupBytes = 0;
        for (const update of applied) {
          if (currentGroup.length > 0 && groupBytes + update.length > docMaxUpdateBytes) {
            groups.push(currentGroup);
            currentGroup = [];
            groupBytes = 0;
          }
          currentGroup.push(update);
          groupBytes += update.length;
        }
        if (currentGroup.length > 0) {
          groups.push(currentGroup);
        }
        for (const group of groups) {
          const merged = group.length === 1 ? group[0]! : Y.mergeUpdates(group);
          // Merging disjoint Yjs updates can theoretically add a few header bytes;
          // fall back to individual updates (each already <= docMaxUpdateBytes) if so.
          const toPersist = merged.length <= docMaxUpdateBytes ? [merged] : group;
          for (const entry of toPersist) {
            const seq = yield* cache.appendUnsentDocUpdate(
              accountId,
              workspaceId,
              docId,
              entry,
              open.session.kind(),
            );
            if (seq === undefined) {
              yield* Effect.logWarning(
                "The local cache could not keep a doc edit; it is kept in memory until it is sent.",
              );
            }
            const wasEmpty = open.session.pending().length === 0;
            yield* act(open, open.session.addPending(entry, seq));
            if (wasEmpty) {
              yield* tellUnsent(accountId, workspaceId);
            }
          }
        }
        return true;
      });

    /**
     * Applies a batch of window edits in order, coalescing contiguous valid
     * updates into one cache write; answers whether any edit was taken.
     */
    const keepLocalBatch = (open: OpenDoc, updates: ReadonlyArray<Uint8Array>) =>
      updates.length === 0
        ? Effect.succeed(false)
        : open.lock.withPermits(1)(
            Effect.gen(function* () {
              const applied: Array<Uint8Array> = [];
              let keptAny = false;
              for (const update of updates) {
                // Flush any valid prefix before `applyLocal` runs on an oversized
                // update so `addPending` cannot clear `editTooLarge` set by it.
                if (applied.length > 0 && update.length > docMaxUpdateBytes) {
                  keptAny = (yield* persistApplied(open, applied)) || keptAny;
                  applied.length = 0;
                }
                const outcome = open.session.applyLocal(update);
                if (outcome === "empty") {
                  continue;
                }
                if (outcome !== "applied") {
                  // Keep any valid edits already applied to `open.session` before
                  // discarding this edit and anything queued behind it.
                  const keptPrefix = (yield* persistApplied(open, applied)) || keptAny;
                  yield* Effect.logWarning(droppedEditLogs[outcome]);
                  // Edits queued behind it were made on the window's copy that
                  // holds the dropped one: the copy sent below replaces them.
                  yield* Queue.clear(open.local);
                  // The window already shows the edit: it gets this copy back, and `problem` says why.
                  yield* listener.event({
                    kind: "snapshot",
                    sessionId: open.session.sessionId,
                    update: open.session.encode(),
                    state: open.session.state(),
                  });
                  return keptPrefix;
                }
                applied.push(update);
              }
              return (yield* persistApplied(open, applied)) || keptAny;
            }),
          );

    /** A batch of window edits: applied here, written to the cache, then sent soon. */
    const takeLocalBatch = (open: OpenDoc, updates: ReadonlyArray<Uint8Array>) =>
      keepLocalBatch(open, updates).pipe(
        Effect.flatMap((taken) => (taken ? sendSoon(open) : Effect.void)),
      );

    /** Applies the window's edits from `local`, draining bursts in order, until interrupted. */
    const startDrain = (open: OpenDoc) =>
      Effect.gen(function* () {
        open.drain = yield* Effect.forkIn(
          Effect.forever(
            // Uninterruptible, so stopping the drain never loses edits already taken off `local`.
            Queue.takeAll(open.local).pipe(
              Effect.flatMap((updates) => Effect.uninterruptible(takeLocalBatch(open, updates))),
            ),
          ).pipe(Effect.ignoreCause),
          scope,
        );
      });

    /**
     * Stops the drain and writes the edits still queued in `local`, in
     * order, so one the window sent just before a close or a quit is kept.
     */
    const stopDrain = (open: OpenDoc) =>
      Effect.gen(function* () {
        const drain = open.drain;
        open.drain = undefined;
        if (drain !== undefined) {
          yield* Fiber.interrupt(drain);
        }
        yield* keepLocalBatch(open, yield* Queue.clear(open.local));
      });

    /** The person lost the doc, or it was deleted: keep a rescue, or forget it. */
    const endAccess = (open: OpenDoc, kind: "access-ended" | "deleted") =>
      Effect.gen(function* () {
        yield* Effect.logInfo(
          kind === "deleted"
            ? "An open doc was deleted; it no longer syncs."
            : "The person lost an open doc; it no longer syncs.",
        );
        const kept = open.session.end(kind);
        yield* act(open, open.session.leavePresence());
        const { accountId, workspaceId, docId } = open.session;
        if (kept) {
          // Written now, so the rescue survives a restart too.
          yield* saveSnapshot(open);
        } else {
          open.phase = "ended";
          yield* cache.forgetDoc(accountId, workspaceId, docId);
        }
        yield* emitState(open);
        yield* tellUnsent(accountId, workspaceId);
      });

    const connectionEnded = (open: OpenDoc, connection: DocConnection, end: DocConnectionEnd) =>
      open.lock.withPermits(1)(
        Effect.gen(function* () {
          open.socket = undefined;
          // Cleared first, so `followSignIns` can start a new one; never a newer connection.
          if (open.connection === connection) {
            open.connection = undefined;
          }
          if (end === "access-ended" || end === "deleted") {
            yield* endAccess(open, end);
            return;
          }
          // Forked, never awaited: `followSignIns` waits for `lifecycle`,
          // whose holder may be waiting for this fiber to stop.
          if (end === "session-ended") {
            // `Accounts` confirms, and signs the account out if it must;
            // a token it confirms again reconnects, after a pause that
            // grows while the doc's check refuses a token `Accounts` keeps.
            const now = yield* Clock.currentTimeMillis;
            const stable = open.openedAt !== undefined && now - open.openedAt >= stableAfterMillis;
            const attempt = stable ? 0 : open.sessionEndedInARow;
            open.sessionEndedInARow = attempt + 1;
            const pause = reconnectDelayMillis(attempt, yield* Random.next);
            // `followSignIns` also runs when the check changes the account; it waits too.
            open.reconnectAt = now + pause;
            yield* Effect.forkIn(
              accounts.checkAccounts.pipe(
                Effect.andThen(Effect.sleep(pause)),
                Effect.andThen(followSignIns),
              ),
              scope,
            );
            yield* act(
              open,
              open.session.offline(docSyncNoticesOf(open.session.kind()).sessionEnded),
            );
            return;
          }
          const { accountId } = open.session;
          if (yield* accounts.holdsToken({ accountId, token: open.token })) {
            // Not signed out: the account is being checked, or the server
            // was out of reach. `followSignIns` reconnects once it is
            // `signed-in`, perhaps already by now.
            yield* Effect.forkIn(followSignIns, scope);
            yield* act(open, open.session.offline());
            return;
          }
          yield* act(
            open,
            open.session.offline(docSyncNoticesOf(open.session.kind()).sessionEnded),
          );
        }),
      );

    const runner =
      serverAddress === undefined
        ? undefined
        : makeDocConnectionRunner({ server, docSocket, address: serverAddress, tokenOf });

    /** Starts the doc's connection, in the background. */
    const connect = (open: OpenDoc) =>
      Effect.gen(function* () {
        if (runner === undefined) {
          yield* run(open, (session) => session.offline());
          return;
        }
        const { accountId, workspaceId, docId } = open.session;
        const connection: DocConnection = { fiber: undefined };
        // Set before the fork, so a connection that ends at once still clears it.
        open.connection = connection;
        connection.fiber = yield* Effect.forkIn(
          runner(
            { accountId, workspaceId, docId },
            {
              connecting: Effect.sync(() => {
                open.openedAt = undefined;
              }).pipe(Effect.andThen(run(open, (session) => session.connecting()))),
              opened: (socket) =>
                Effect.acquireRelease(
                  Clock.currentTimeMillis.pipe(
                    Effect.map((now) => {
                      open.socket = socket;
                      open.openedAt = now;
                    }),
                  ),
                  () =>
                    Effect.sync(() => {
                      open.socket = undefined;
                    }),
                ).pipe(Effect.andThen(run(open, (session) => session.opened()))),
              // A frame that fails here unexpectedly is skipped: the
              // connection keeps reading.
              heard: (bytes) =>
                run(open, (session) => session.receive(bytes)).pipe(
                  Effect.catchCause(() =>
                    Effect.logWarning("A doc's frame could not be handled; it was skipped."),
                  ),
                ),
              down: run(open, (session) => session.offline()),
            },
          ).pipe(Effect.flatMap((end) => connectionEnded(open, connection, end))),
          scope,
        );
      });

    /** Stops the doc's connection; the socket closes with its scope. */
    const disconnect = (open: OpenDoc) =>
      Effect.gen(function* () {
        const fiber = open.connection?.fiber;
        open.connection = undefined;
        open.socket = undefined;
        if (fiber !== undefined) {
          yield* Fiber.interrupt(fiber);
        }
      });

    /** Closes the doc: its connection and its queue stop; `save` writes its queued edits and its copy first. */
    const closeOpen = (open: OpenDoc, save: boolean) =>
      Effect.gen(function* () {
        if (current === open) {
          current = undefined;
        }
        yield* disconnect(open);
        // `current` no longer names it, so the window's edits stop arriving here.
        if (save) {
          yield* stopDrain(open);
        } else if (open.drain !== undefined) {
          yield* Fiber.interrupt(open.drain);
        }
        yield* Queue.shutdown(open.local);
        // A doc whose copies were forgotten (`ended`) writes nothing.
        if (save) {
          yield* saveSnapshot(open);
        }
        open.phase = "closed";
        open.session.close();
        yield* act(open, open.session.leavePresence());
        yield* emitState(open);
      });

    const openDoc = (
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocOpenAnswer> =>
      oneAtATime(
        Effect.gen(function* () {
          if (current !== undefined) {
            yield* closeOpen(current, true);
          }
          const lookup = yield* findSession(accounts, accountId);
          if (!lookup.found) {
            return { status: "error", message: lookup.notice } as const;
          }
          const cached = yield* cache.cachedDoc(accountId, workspaceId, docId);
          const listed = (yield* cache.docList(accountId, workspaceId))?.docs.find(
            (doc) => doc.id === docId,
          );
          // As listed; for a doc the list no longer has, as its unsent edits
          // say; else a prose doc, as the session reads a doc of no kind,
          // until the list names it (`docsListed`).
          const kind =
            listed?.kind ?? (yield* cache.unsentDocKind(accountId, workspaceId, docId)) ?? "doc";
          const session = makeDocSession({
            sessionId: randomUUID(),
            accountId,
            workspaceId,
            docId,
            snapshot: cached.snapshot,
            unsent: cached.unsent,
            listed:
              listed === undefined
                ? undefined
                : { role: listed.role, formatVersion: listed.formatVersion },
            kind,
          });
          const open: OpenDoc = {
            session,
            token: lookup.session.token,
            lock: yield* Semaphore.make(1),
            local: yield* Queue.unbounded<Uint8Array>(),
            phase: "open",
            socket: undefined,
            connection: undefined,
            drain: undefined,
            openedAt: undefined,
            sessionEndedInARow: 0,
            reconnectAt: 0,
          };
          current = open;
          const snapshot = session.encode();
          const state = session.state();
          yield* listener.event({
            kind: "snapshot",
            sessionId: session.sessionId,
            update: snapshot,
            state,
          });
          yield* startDrain(open);
          yield* connect(open);
          return { status: "opened", sessionId: session.sessionId, snapshot, state } as const;
        }),
      );

    /** The open doc of `sessionId`, if it is still the one open. */
    const openOf = (sessionId: string) =>
      current !== undefined && current.session.sessionId === sessionId ? current : undefined;

    /** The open doc of `accountId` / `workspaceId` / `docId`, if it is the one open. */
    const openDocOf = (accountId: string, workspaceId: string, docId: string) =>
      current !== undefined && sameDoc(current, accountId, workspaceId, docId)
        ? current
        : undefined;

    /** Takes the doc's cached copies away and tells the docs list. */
    const forget = (accountId: string, workspaceId: string, docId: string) =>
      Effect.gen(function* () {
        yield* cache.forgetDoc(accountId, workspaceId, docId);
        yield* tellUnsent(accountId, workspaceId);
      });

    /**
     * After every unsent edit left (discarded, or saved as a copy): an
     * open doc of them starts again from the room's copy alone.
     */
    const startOverAfterRescue = (open: OpenDoc) =>
      Effect.gen(function* () {
        if (open.session.isEnded()) {
          // Nothing reconnects; the doc only stops offering its rescue.
          open.phase = "ended";
          open.session.reset();
          yield* emitState(open);
          return;
        }
        yield* disconnect(open);
        const snapshot = yield* open.lock.withPermits(1)(Effect.sync(() => open.session.reset()));
        yield* listener.event({
          kind: "snapshot",
          sessionId: open.session.sessionId,
          update: snapshot,
          state: open.session.state(),
        });
        yield* connect(open);
      });

    /**
     * What a rescue saves: the merged copy and the `seqs` of the unsent
     * edits in it, taken in one step, so an edit made later is never
     * counted as saved. Refused while the person can still edit the open
     * doc: its edits are still on their way to the room.
     */
    const rescueOf = (accountId: string, workspaceId: string, docId: string) =>
      Effect.gen(function* () {
        const open = openDocOf(accountId, workspaceId, docId);
        if (open !== undefined) {
          return yield* open.lock.withPermits(1)(
            Effect.sync(() => {
              const { session } = open;
              // Edits the room refuses (a conflict) are rescued even while editing.
              if (
                !session.isEnded() &&
                session.canEdit() &&
                session.state().unsentConflict === null
              ) {
                return { status: "error", message: docNotices.stillEditable } as const;
              }
              const seqs = session.pending().map((each) => each.seq);
              return seqs.length === 0
                ? ({ status: "error", message: docNotices.nothingToSave } as const)
                : ({
                    status: "done",
                    value: { seqs, bytes: session.encode(), kind: session.kind() },
                  } as const);
            }),
          );
        }
        const cached = yield* cache.cachedDoc(accountId, workspaceId, docId);
        // Kept with the edits, so known even once the doc has left the list.
        const kind = yield* cache.unsentDocKind(accountId, workspaceId, docId);
        if (cached.unsent.length === 0 || kind === undefined) {
          return { status: "error", message: docNotices.nothingToSave } as const;
        }
        return {
          status: "done",
          value: {
            seqs: cached.unsent.map((each) => each.seq),
            bytes: mergedDocState(cached.snapshot, cached.unsent),
            kind,
          },
        } as const;
      });

    /** The rescue was saved as a copy: only its `seqs` leave; edits made since stay. */
    const rescueSaved = (
      accountId: string,
      workspaceId: string,
      docId: string,
      seqs: ReadonlyArray<number>,
    ) =>
      Effect.gen(function* () {
        const open = openDocOf(accountId, workspaceId, docId);
        if (open === undefined) {
          yield* cache.deleteUnsentDocUpdates(accountId, workspaceId, docId, seqs);
          const left = (yield* cache.cachedDoc(accountId, workspaceId, docId)).unsent;
          // The snapshot holds the saved edits merged in: it goes with the last of them.
          yield* left.length === 0
            ? forget(accountId, workspaceId, docId)
            : tellUnsent(accountId, workspaceId);
          return;
        }
        const removed = yield* open.lock.withPermits(1)(
          Effect.sync(() => open.session.removePending(seqs)),
        );
        yield* cache.deleteUnsentDocUpdates(accountId, workspaceId, docId, removed);
        if (open.session.pending().length > 0) {
          yield* emitState(open);
          yield* tellUnsent(accountId, workspaceId);
          return;
        }
        yield* startOverAfterRescue(open);
        yield* forget(accountId, workspaceId, docId);
      });

    /** Writes the window's queued edits first; the drain then goes on, for edits after them. */
    const writeQueued = (open: OpenDoc) => stopDrain(open).pipe(Effect.andThen(startDrain(open)));

    const flushPending = (
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const open = yield* oneAtATime(
          Effect.gen(function* () {
            const found = openDocOf(accountId, workspaceId, docId);
            if (found !== undefined) yield* writeQueued(found);
            return found;
          }),
        );
        if (open === undefined) {
          return (yield* cache.cachedDoc(accountId, workspaceId, docId)).unsent.length === 0;
        }
        const { session } = open;
        // Only those made so far: someone who goes on writing would keep it waiting.
        const waiting = new Set(session.pending().map(({ seq }) => seq));
        yield* run(open, (each) => each.flush());
        const startedAt = yield* Clock.currentTimeMillis;
        while (session.pending().some(({ seq }) => waiting.has(seq))) {
          const { status } = session.state();
          if (
            open.phase !== "open" ||
            (status !== "live" && status !== "connecting") ||
            (yield* Clock.currentTimeMillis) - startedAt >= docAgentUndoWaitsMillis
          ) {
            return false;
          }
          yield* Effect.sleep(flushCheckMillis);
        }
        return true;
      });

    const saveUnsentDocCopy = (
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
    ): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>> =>
      Effect.gen(function* () {
        if (serverAddress === undefined) {
          return { status: "error", message: docNotices.noServer } as const;
        }
        const lookup = yield* findSession(accounts, accountId);
        if (!lookup.found) {
          return { status: "error", message: lookup.notice } as const;
        }
        const rescue = yield* oneAtATime(rescueOf(accountId, workspaceId, docId));
        if (rescue.status === "error") {
          return rescue;
        }
        // The upload runs outside `lifecycle`: it may take a while, and
        // opening another doc meanwhile must not wait for it.
        const saved = yield* saveRescueCopy({
          server,
          docSocket,
          address: serverAddress,
          token: lookup.session.token,
          workspaceId,
          title,
          bytes: rescue.value.bytes,
          // Of the same kind: a workbook's edits saved as a prose doc would not read.
          kind: rescue.value.kind,
          // Only what this computer holds now: the person may have lost the doc.
          keptImage: (imageId) =>
            Effect.map(
              pictures.keptImage({ accountId, workspaceId, docId, imageId }),
              (picture) => picture?.bytes,
            ),
        });
        if (saved.status === "done") {
          yield* oneAtATime(rescueSaved(accountId, workspaceId, docId, rescue.value.seqs));
        }
        return saved;
      });

    const duplicateWhiteboard = (
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
      bytes: Uint8Array,
    ): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>> =>
      Effect.gen(function* () {
        if (serverAddress === undefined) {
          return { status: "error", message: docNotices.noServer } as const;
        }
        const lookup = yield* findSession(accounts, accountId);
        if (!lookup.found) {
          return { status: "error", message: lookup.notice } as const;
        }
        return yield* saveRescueCopy({
          server,
          docSocket,
          address: serverAddress,
          token: lookup.session.token,
          workspaceId,
          title,
          bytes,
          kind: "whiteboard",
          // Read from the server when not held here: the person has the board open.
          keptImage: (imageId) =>
            Effect.map(
              pictures.serveImage({ accountId, workspaceId, docId, imageId }),
              (picture) => (picture.status === "ok" ? picture.bytes : undefined),
            ),
        });
      });

    const sendUpdate = (
      accountId: string,
      workspaceId: string,
      docId: string,
      update: Uint8Array,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const lookup = yield* findSession(accounts, accountId);
        if (serverAddress === undefined || !lookup.found || isRescueCopyTooLarge(update)) {
          return false;
        }
        const { token } = lookup.session;
        return yield* uploadDocState(
          docSocket,
          serverAddress,
          { token, workspaceId, docId },
          update,
        );
      });

    const readStateVector = (
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<Uint8Array | undefined> =>
      Effect.gen(function* () {
        const lookup = yield* findSession(accounts, accountId);
        if (serverAddress === undefined || !lookup.found) return undefined;
        const { token } = lookup.session;
        return yield* readRoomStateVector(docSocket, serverAddress, { token, workspaceId, docId });
      });

    const discardUnsentDocUpdates = (accountId: string, workspaceId: string, docId: string) =>
      oneAtATime(
        Effect.gen(function* () {
          const open = openDocOf(accountId, workspaceId, docId);
          if (open !== undefined) {
            yield* startOverAfterRescue(open);
          }
          yield* forget(accountId, workspaceId, docId);
        }),
      );

    /**
     * The list names each doc's kind: the open doc takes it under its lock,
     * so later edits are written under the new kind, and so do unsent edits
     * kept under another (a doc opened before it was listed). `oneAtATime`
     * keeps a rescue, open, or close of a doc ordered with the retag.
     */
    const docsListed = (accountId: string, workspaceId: string, docs: ReadonlyArray<Doc>) =>
      oneAtATime(
        Effect.gen(function* () {
          const kinds = new Map(docs.map((doc) => [doc.id, doc.kind]));
          const open =
            current === undefined
              ? undefined
              : openDocOf(accountId, workspaceId, current.session.docId);
          const kind = open === undefined ? undefined : kinds.get(open.session.docId);
          if (open !== undefined && kind !== undefined) {
            yield* run(open, (session) => session.setKind(kind));
          }
          yield* cache.setUnsentDocKinds(accountId, workspaceId, kinds);
        }),
      );

    /**
     * Closes an open doc whose account no longer holds the token it opened
     * with, or whose workspace is gone; reconnects one whose connection
     * stopped while its account was being checked, once it is `signed-in`.
     */
    const followSignIns: Effect.Effect<void> = oneAtATime(
      Effect.gen(function* () {
        const open = current;
        if (open === undefined) {
          return;
        }
        const { accountId, workspaceId } = open.session;
        // `holdsToken`, not `signedInSessions`: a check of every account
        // (after another account's 401) makes this one `checking` for a
        // moment, and its doc must not close then.
        if (!(yield* accounts.holdsToken({ accountId, token: open.token }))) {
          // Signed out, its token dropped or replaced: its cache is going, so nothing is written.
          yield* closeOpen(open, false);
          return;
        }
        const listed = (yield* workspaces.view).accounts.find(
          (account) => account.accountId === accountId,
        );
        if (
          listed?.status === "loaded" &&
          !listed.workspaces.some((workspace) => workspace.id === workspaceId)
        ) {
          yield* closeOpen(open, false);
          return;
        }
        if (
          runner !== undefined &&
          open.phase === "open" &&
          !open.session.isEnded() &&
          open.connection === undefined &&
          (yield* Clock.currentTimeMillis) >= open.reconnectAt &&
          (yield* findSession(accounts, accountId)).found
        ) {
          yield* connect(open);
        }
      }),
    );
    const followChanges = Effect.forkIn(followSignIns, scope).pipe(Effect.asVoid);
    yield* accounts.follow(followChanges);
    yield* workspaces.follow(followChanges);

    // The app's scope closes at a quit only in tests; the open doc's copy is written then.
    yield* Effect.addFinalizer(() => (current === undefined ? Effect.void : saveSnapshot(current)));

    return DocSync.of({
      openDoc,
      closeDoc: (sessionId) =>
        oneAtATime(
          Effect.suspend(() => {
            const open = openOf(sessionId);
            return open === undefined ? Effect.void : closeOpen(open, true);
          }),
        ),
      closeAndForget: (accountId, workspaceId, docId) =>
        oneAtATime(
          Effect.gen(function* () {
            const open = openDocOf(accountId, workspaceId, docId);
            if (open !== undefined) {
              yield* closeOpen(open, false);
            }
            yield* forget(accountId, workspaceId, docId);
          }),
        ),
      applyLocalUpdate: (sessionId, update) =>
        Effect.sync(() => {
          const open = openOf(sessionId);
          if (open !== undefined) {
            Queue.offerUnsafe(open.local, update);
          }
        }),
      sendCursor: (sessionId, place) =>
        Effect.suspend(() => {
          const open = openOf(sessionId);
          return open === undefined ? Effect.void : run(open, (session) => session.cursor(place));
        }),
      flushPending,
      saveUnsentDocCopy,
      duplicateWhiteboard,
      sendUpdate,
      readStateVector,
      discardUnsentDocUpdates,
      docsListed,
      followUnsent: (follower) =>
        unsentFollowers.follow(({ accountId, workspaceId }) => follower(accountId, workspaceId)),
      needsSaveAtQuit: Effect.sync(() => current !== undefined || stepsUnderWay > 0),
      saveNow: oneAtATime(
        Effect.suspend(() => {
          const open = current;
          if (open === undefined) {
            return Effect.void;
          }
          return writeQueued(open).pipe(Effect.andThen(saveSnapshot(open)));
        }),
      ),
    });
  });
export class DocSync extends Context.Service<
  DocSync,
  {
    /**
     * Opens a doc from this computer's copy at once, closing any other,
     * and starts its connection (see the top of this file).
     */
    openDoc(accountId: string, workspaceId: string, docId: string): Effect.Effect<DocOpenAnswer>;
    /** Closes the doc of `sessionId`, if it is the one open, writing its copy. */
    closeDoc(sessionId: string): Effect.Effect<void>;
    /** The doc was deleted here: closes it if open, and forgets its copies. */
    closeAndForget(accountId: string, workspaceId: string, docId: string): Effect.Effect<void>;
    /** One edit of the window, queued in order; never waits (see the top of this file). */
    applyLocalUpdate(sessionId: string, update: Uint8Array): Effect.Effect<void>;
    /** The window's place in the doc of `sessionId` (`null`: none), for the others; never stored. */
    sendCursor(sessionId: string, place: DocLocalPlace): Effect.Effect<void>;
    /**
     * Sends every edit the window made in the doc until now, and waits a few seconds for the
     * room to have them; whether it has. `false` at once while the doc is offline.
     */
    flushPending(accountId: string, workspaceId: string, docId: string): Effect.Effect<boolean>;
    /**
     * Saves the doc's unsent edits, merged with this computer's copy, as a
     * new Private doc titled "`title` (copy)", then forgets the edits it
     * saved (and the old doc's copies once none is left). Refused while
     * the person can still edit the open doc. Answers the new doc, or a
     * calm sentence.
     */
    saveUnsentDocCopy(
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
    ): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>>;
    /**
     * A new Private whiteboard titled "`title` (copy)" holding `bytes`, one
     * Yjs update, with its own copies of the pictures of board `docId`.
     */
    duplicateWhiteboard(
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
      bytes: Uint8Array,
    ): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>>;
    /**
     * Merges `update` into a doc the person may edit, open here or not, over
     * a connection of its own; whether its room stored it.
     */
    sendUpdate(
      accountId: string,
      workspaceId: string,
      docId: string,
      update: Uint8Array,
    ): Effect.Effect<boolean>;
    /** The Yjs state vector of a doc's room, open here or not; `undefined` when it was not reached. */
    readStateVector(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<Uint8Array | undefined>;
    /** Forgets the doc's unsent edits and copy; an open doc starts again from the room's. */
    discardUnsentDocUpdates(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<void>;
    /** The server listed the workspace's `docs`: unsent edits and the open doc take their kinds. */
    docsListed(
      accountId: string,
      workspaceId: string,
      docs: ReadonlyArray<Doc>,
    ): Effect.Effect<void>;
    /** Runs `follower` whenever a workspace's docs with unsent edits may have changed. */
    followUnsent(
      follower: (accountId: string, workspaceId: string) => Effect.Effect<void>,
    ): Effect.Effect<void>;
    /**
     * Whether a quit should wait for `saveNow`: a doc is open, or a step
     * that may still write one (opening, closing) is under way.
     */
    readonly needsSaveAtQuit: Effect.Effect<boolean>;
    /** Writes the open doc's copy now (before a quit). */
    readonly saveNow: Effect.Effect<void>;
  }
>()("@zeke/desktop/DocSync") {
  static readonly layer = (options: { readonly serverAddress: string | undefined }) =>
    Layer.effect(DocSync, makeDocSync(options));
}
