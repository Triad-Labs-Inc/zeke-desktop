import {
  createRemoteCursorStore,
  type LocalCursor,
  type RemoteCursorStore,
} from "@zeke/doc-editor";
import { sameDocPresencePeople } from "@zeke/shared/docPresence";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import type {
  DocCellsCursor,
  DocPresencePerson,
  DocSessionEvent,
  DocSessionState,
} from "../../docsIpc.ts";
import { type CellsCursorStore, createCellsCursorStore } from "./sheetsPresence.ts";

/**
 * One open doc in the window: its own `Y.Doc`, kept in step with the
 * main process's session (`DocSync.ts`), without React in the way.
 *
 * - The person's edits change the `Y.Doc` (the editor writes to it), and
 *   each update goes straight to main (`sendDocUpdate`, never waiting).
 * - The room's updates are applied to the `Y.Doc` as they come, which
 *   the editor shows by itself.
 * - What React reads (the session's state, the `Y.Doc` itself, an error)
 *   is in a small store; components read only what they show
 *   ({@link useDocSessionValue}), so neither a keystroke nor a remote edit
 *   renders anything, and the state main sends after each edit (its
 *   unsent count) renders only what shows that count.
 *
 * Presence stays in memory: who is here sits in the store (the page bar
 * renders when that list changes, never otherwise), and the others'
 * cursors in a store of their own the editor reads ({@link
 * DocSessionStore.cursors}), so a cursor moving renders nothing. Both
 * clear whenever the doc is not live.
 *
 * A `snapshot` after the first one (once unsent edits were discarded or
 * saved as a copy) replaces the window's copy: a new `Y.Doc`, the one
 * time the editor is built again.
 */

/** The origin of updates from main, so they are never sent back. */
const remoteOrigin = "remote";

/** Shown when the main process does not answer opening a doc. */
const noAnswer = "Zeke could not open this doc. Try again.";

export interface DocSessionSnapshot {
  /** `null` only before the hook's effect ran. */
  readonly ydoc: Y.Doc | null;
  /** The session's state; `null` until the doc opened. */
  readonly state: DocSessionState | null;
  /** Why the doc could not open, plainly, or `null`. */
  readonly error: string | null;
  /** Everyone in the doc right now, this person included; empty while not live. */
  readonly people: ReadonlyArray<DocPresencePerson>;
}

export interface DocSessionStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: () => DocSessionSnapshot;
  /** The others' carets and selections, for the editor alone. */
  readonly cursors: RemoteCursorStore;
  /** Sends this person's caret or selection to main (`null`: none); never waits. */
  readonly sendCursor: (cursor: LocalCursor | null) => void;
  /** The others' cells in a workbook, for the grid alone. */
  readonly cells: CellsCursorStore;
  /** Sends this person's cells in a workbook to main (`null`: none); never waits. */
  readonly sendCells: (cells: DocCellsCursor | null) => void;
}

const noPeople: ReadonlyArray<DocPresencePerson> = [];

const emptySnapshot: DocSessionSnapshot = {
  ydoc: null,
  state: null,
  error: null,
  people: noPeople,
};

/**
 * Whether two values say the same thing, key by key: for flat objects
 * whose fields are plain values (a session's state, a doc's notice).
 */
export function shallowEqual<A>(a: A, b: A): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) => Object.hasOwn(b, key) && Object.is(Reflect.get(a, key), Reflect.get(b, key)),
    )
  );
}

function createStore() {
  let snapshot = emptySnapshot;
  const listeners = new Set<() => void>();
  const cursors = createRemoteCursorStore();
  const cells = createCellsCursorStore();
  let cursorTarget: string | null = null;
  const store: DocSessionStore & {
    set: (next: DocSessionSnapshot) => void;
    cursors: typeof cursors;
    cells: typeof cells;
    /** The open session cursors go to, or `null` while none is. */
    setCursorTarget: (sessionId: string | null) => void;
  } = {
    cursors,
    sendCursor: (cursor) => {
      if (cursorTarget !== null) {
        window.zeke.sendDocCursor(cursorTarget, cursor?.anchor ?? null, cursor?.head ?? null);
      }
    },
    cells,
    sendCells: (place) => {
      if (cursorTarget !== null) {
        window.zeke.sendDocCursor(cursorTarget, null, null, place ?? undefined);
      }
    },
    setCursorTarget: (sessionId) => {
      cursorTarget = sessionId;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => snapshot,
    set: (next) => {
      if (next === snapshot) {
        return;
      }
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
  return store;
}

/**
 * Opens `docId` while mounted and closes it on unmount (leaving Docs,
 * another doc, another workspace). The store stays the same object.
 */
export function useDocSession(
  accountId: string,
  workspaceId: string,
  docId: string,
): DocSessionStore {
  const [store] = useState(createStore);

  useEffect(() => {
    let active = true;
    let opened = false;
    let sessionId: string | null = null;
    let ydoc = new Y.Doc();
    // Events that came before `openDoc` answered (its own snapshot among them).
    const early: Array<DocSessionEvent> = [];

    const sendLocal = (update: Uint8Array, origin: unknown) => {
      if (origin !== remoteOrigin && sessionId !== null && store.get().state?.canEdit === true) {
        window.zeke.sendDocUpdate(sessionId, update);
      }
    };
    const setPeople = (people: ReadonlyArray<DocPresencePerson>) => {
      const current = store.get();
      if (!sameDocPresencePeople(current.people, people)) {
        store.set({ ...current, people });
      }
    };
    const setState = (state: DocSessionState) => {
      const current = store.get();
      if (!shallowEqual(current.state, state)) {
        store.set({ ...current, state });
      }
      // Main says so too; this keeps stale faces and cursors from outliving the connection.
      if (state.status !== "live") {
        setPeople(noPeople);
        store.cursors.clear();
        store.cells.clear();
      }
    };
    const replaceDoc = (update: Uint8Array) => {
      ydoc.off("update", sendLocal);
      ydoc.destroy();
      ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, update, remoteOrigin);
      ydoc.on("update", sendLocal);
      store.set({ ...store.get(), ydoc });
    };
    // `replaying`: an event that came before `openDoc` answered. A snapshot
    // then is the answer's own, whose update is applied already.
    const handle = (event: DocSessionEvent, replaying = false) => {
      if (event.kind === "update") {
        if (event.sessionId === sessionId) {
          Y.applyUpdate(ydoc, event.update, remoteOrigin);
        }
      } else if (event.kind === "snapshot") {
        if (event.sessionId === sessionId) {
          if (!replaying) {
            replaceDoc(event.update);
          }
          setState(event.state);
        }
      } else if (event.kind === "presence") {
        if (event.sessionId === sessionId && store.get().state?.status === "live") {
          setPeople(event.people);
          // A cursor the room forgot (it hibernated) is cleared here, not by a frame.
          store.cursors.prune(event.cursorConnections);
          store.cells.prune(event.cursorConnections);
        }
      } else if (event.kind === "cursor") {
        if (event.sessionId === sessionId && store.get().state?.status === "live") {
          store.cursors.set(event.cursor);
          store.cells.set(event.cursor);
        }
      } else if (event.state.sessionId === sessionId) {
        setState(event.state);
      }
    };

    ydoc.on("update", sendLocal);
    store.set({ ydoc, state: null, error: null, people: noPeople });
    store.cursors.clear();
    store.cells.clear();
    const stop = window.zeke.onDocSessionEvent((event) => {
      if (!active) {
        return;
      }
      if (opened) {
        handle(event);
      } else {
        early.push(event);
      }
    });
    window.zeke.openDoc(accountId, workspaceId, docId).then(
      (answer) => {
        if (!active) {
          if (answer.status === "opened") {
            closeSession(answer.sessionId);
          }
          return;
        }
        opened = true;
        if (answer.status === "error") {
          store.set({ ...store.get(), error: answer.message });
          return;
        }
        sessionId = answer.sessionId;
        store.setCursorTarget(sessionId);
        Y.applyUpdate(ydoc, answer.snapshot, remoteOrigin);
        setState(answer.state);
        for (const event of early.splice(0)) {
          handle(event, true);
        }
      },
      (error: unknown) => {
        console.error("Could not open a doc", error);
        if (active) {
          opened = true;
          store.set({ ...store.get(), error: noAnswer });
        }
      },
    );
    return () => {
      active = false;
      store.setCursorTarget(null);
      stop();
      if (sessionId !== null) {
        closeSession(sessionId);
      }
      ydoc.off("update", sendLocal);
      ydoc.destroy();
      store.cursors.clear();
      store.cells.clear();
    };
  }, [store, accountId, workspaceId, docId]);

  return store;
}

function closeSession(sessionId: string) {
  window.zeke
    .closeDoc(sessionId)
    .catch((error: unknown) => console.error("Could not close a doc", error));
}

/**
 * One value of the open doc, read so the component renders only when it
 * changes. `select` answers a plain value or an object the store keeps
 * (the `Y.Doc`, the state); one that builds a new object each time needs
 * `isEqual`, so an equal one keeps the last object and renders nothing.
 */
export function useDocSessionValue<A>(
  store: DocSessionStore,
  select: (snapshot: DocSessionSnapshot) => A,
  isEqual: (a: A, b: A) => boolean = Object.is,
): A {
  const last = useRef<{ readonly value: A } | null>(null);
  return useSyncExternalStore(store.subscribe, () => {
    const next = select(store.get());
    const kept = last.current;
    if (kept !== null && isEqual(kept.value, next)) {
      return kept.value;
    }
    last.current = { value: next };
    return next;
  });
}
