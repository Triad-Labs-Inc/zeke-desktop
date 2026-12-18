import type { UnsentDocUpdate } from "@zeke/doc-sync";
import { Doc, DocFolder } from "@zeke/shared";
import { type DocKind, isDocKind } from "@zeke/shared/docRules";
import { Schema } from "effect";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import * as Y from "yjs";
import {
  CacheFileUnusable,
  inTransaction,
  jsonColumn,
  numberOf,
  textOf,
  unusableOnFailure,
} from "./cacheSql.ts";
import { docKindsLayoutVersion } from "./cacheMigrations.ts";

/**
 * The statements on a cache file's doc tables (layout 27, in
 * `cacheMigrations.ts`), apart from `cacheDatabase.ts` so that file stays
 * about messages. Synchronous, and throwing on any problem, like the rest
 * of the file's statements; `Cache.ts` decides what a failure means.
 *
 * - The doc list (`doc_lists`, `doc_list_docs`, `doc_list_folders`): a
 *   copy of what the server last listed for a workspace, replaced whole.
 * - A doc's snapshot (`doc_snapshots`): the merged Yjs state of a doc
 *   opened on this computer, server copy and local edits together.
 * - The unsent edits (`unsent_doc_updates`): Yjs updates the person made
 *   that the doc's room has not stored yet, each with its doc's kind, so a
 *   rescue copy of a doc no longer listed is of the same kind. Only this computer has them,
 *   so every write of them is durable (`durably`), as the send queue's is;
 *   a reduction to the queue keeps them (`queueFiles.ts`), with the
 *   snapshots of their docs: a Yjs update may build on items that only the
 *   snapshot holds, so the edits alone may not rebuild the text.
 *
 * Values go in as bound parameters only; nothing here puts a value in an
 * error, so no doc's text can reach a log.
 */

/** A workspace's docs and the person's folders, as last listed. */
export interface CachedDocList {
  readonly docs: ReadonlyArray<Doc>;
  readonly folders: ReadonlyArray<DocFolder>;
}

/** What the file holds of one doc: its snapshot, if any, and its unsent edits, oldest first. */
export interface CachedDoc {
  readonly snapshot: Uint8Array | undefined;
  readonly unsent: ReadonlyArray<UnsentDocUpdate>;
}

/**
 * An unsent edit as a reduction carries it to another file (`queueFiles.ts`).
 * Its `seq` goes with it: an open doc may have sent it with that number as
 * its `clientSeq`, and takes it out by that number when the room stores it.
 * Its `kind` is carried as the file holds it, even one this app does not
 * know: only `unsentKind` reads it as a `DocKind`.
 */
export interface CarriedDocUpdate {
  readonly seq: number;
  readonly workspaceId: string;
  readonly docId: string;
  readonly update: Uint8Array;
  readonly kind: string;
  readonly createdAt: number;
}

/** The snapshot of a doc with unsent edits, carried with them. */
export interface CarriedDocSnapshot {
  readonly workspaceId: string;
  readonly docId: string;
  readonly snapshot: Uint8Array;
  readonly updatedAt: number;
}

/** What a reduction carries of a file's docs: the unsent edits and their docs' snapshots. */
export interface CarriedDocs {
  readonly updates: ReadonlyArray<CarriedDocUpdate>;
  readonly snapshots: ReadonlyArray<CarriedDocSnapshot>;
}

export const noCarriedDocs: CarriedDocs = { updates: [], snapshots: [] };

/** `a`'s edits and snapshots, then `b`'s. */
export const joinCarriedDocs = (a: CarriedDocs, b: CarriedDocs): CarriedDocs => ({
  updates: [...a.updates, ...b.updates],
  snapshots: [...a.snapshots, ...b.snapshots],
});

const decodeDoc = unusableOnFailure(Schema.decodeUnknownSync(Doc));
const decodeFolder = unusableOnFailure(Schema.decodeUnknownSync(DocFolder));
const encodeDoc = Schema.encodeSync(Doc);

/**
 * A doc saved by an app from before its list carried the owner's name and
 * who it is shared with, or whether it has a public link: the list reads
 * as never saved (the next answer from the server replaces it), not as an
 * unusable file.
 */
const isOlderDocShape = (json: unknown) =>
  typeof json === "object" &&
  json !== null &&
  (!("sharedPeople" in json) || !("hasPublicLink" in json));
const encodeFolder = Schema.encodeSync(DocFolder);

const bytesOf = (value: SQLOutputValue | undefined): Uint8Array => {
  if (!(value instanceof Uint8Array)) {
    throw new CacheFileUnusable("unexpected-value");
  }
  // A copy, so nothing outside holds a view of SQLite's buffer.
  return Uint8Array.from(value);
};

/** An unsent edit's bytes, copied; `undefined` for a value this app never writes there. */
const updateOf = (value: SQLOutputValue | undefined): Uint8Array | undefined =>
  value instanceof Uint8Array && value.length > 0 ? Uint8Array.from(value) : undefined;

/**
 * Every unsent edit of a file of layout `version`, oldest first: for a
 * reduction, which may read any file of layout 27 or later. The edits of a
 * file from before kinds are of prose docs, as `cacheMigrations.ts` says.
 */
export const allUnsentDocUpdatesSqlFor = (version: number) =>
  `SELECT seq, workspace_id, doc_id, update_bytes, created_at, ${
    version >= docKindsLayoutVersion ? "kind" : "'doc' AS kind"
  } FROM unsent_doc_updates ORDER BY seq`;

/**
 * The snapshots of the docs with unsent edits, for a reduction: only
 * those, since a doc without unsent edits is a server copy, which goes.
 */
export const carriedDocSnapshotsSql = `SELECT workspace_id, doc_id, snapshot, updated_at
  FROM doc_snapshots s
  WHERE EXISTS (
    SELECT 1 FROM unsent_doc_updates u
    WHERE u.workspace_id = s.workspace_id AND u.doc_id = s.doc_id
  )`;

/**
 * The rows of {@link allUnsentDocUpdatesSql}, read. A row not as this app
 * writes it is left out, as `toUnsentMessages` leaves out a queue row:
 * what else the file holds may still be read.
 */
export const toCarriedDocUpdates = (
  rows: ReadonlyArray<Record<string, SQLOutputValue>>,
): ReadonlyArray<CarriedDocUpdate> =>
  rows.flatMap((row) => {
    const seq = row["seq"];
    const workspaceId = row["workspace_id"];
    const docId = row["doc_id"];
    const update = updateOf(row["update_bytes"]);
    const kind = row["kind"];
    const createdAt = row["created_at"];
    return typeof seq === "number" &&
      typeof workspaceId === "string" &&
      typeof docId === "string" &&
      update !== undefined &&
      typeof kind === "string" &&
      typeof createdAt === "number"
      ? [{ seq, workspaceId, docId, update, kind, createdAt }]
      : [];
  });

/** The rows of {@link carriedDocSnapshotsSql}, read; a row not as this app writes it is left out. */
export const toCarriedDocSnapshots = (
  rows: ReadonlyArray<Record<string, SQLOutputValue>>,
): ReadonlyArray<CarriedDocSnapshot> =>
  rows.flatMap((row) => {
    const workspaceId = row["workspace_id"];
    const docId = row["doc_id"];
    const snapshot = updateOf(row["snapshot"]);
    const updatedAt = row["updated_at"];
    return typeof workspaceId === "string" &&
      typeof docId === "string" &&
      snapshot !== undefined &&
      typeof updatedAt === "number"
      ? [{ workspaceId, docId, snapshot, updatedAt }]
      : [];
  });

/**
 * Two snapshots of one doc as one: Yjs merges them, so neither loses an
 * item the other's edits build on. One that Yjs cannot read leaves the
 * other.
 */
const mergedSnapshot = (held: Uint8Array, carried: Uint8Array) => {
  try {
    return Y.mergeUpdates([held, carried]);
  } catch {
    return held;
  }
};

/**
 * The doc statements of the open file `database`. `durably` runs a write
 * of unsent edits so it is on the disk when it returns (see `durably` in
 * `cacheDatabase.ts`).
 */
export const makeDocRows = (database: DatabaseSync, durably: <A>(work: () => A) => A) => {
  const statements = {
    listSaved: database.prepare("SELECT 1 AS found FROM doc_lists WHERE workspace_id = ?"),
    listDocs: database.prepare(
      "SELECT doc FROM doc_list_docs WHERE workspace_id = ? ORDER BY position",
    ),
    listFolders: database.prepare(
      "SELECT folder FROM doc_list_folders WHERE workspace_id = ? ORDER BY position",
    ),
    markListSaved: database.prepare(
      `INSERT INTO doc_lists (workspace_id, saved_at) VALUES (?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET saved_at = excluded.saved_at`,
    ),
    deleteListDocs: database.prepare("DELETE FROM doc_list_docs WHERE workspace_id = ?"),
    deleteListFolders: database.prepare("DELETE FROM doc_list_folders WHERE workspace_id = ?"),
    deleteListMark: database.prepare("DELETE FROM doc_lists WHERE workspace_id = ?"),
    insertListDoc: database.prepare(
      "INSERT INTO doc_list_docs (workspace_id, doc_id, position, doc) VALUES (?, ?, ?, ?)",
    ),
    insertListFolder: database.prepare(
      "INSERT INTO doc_list_folders (workspace_id, folder_id, position, folder) VALUES (?, ?, ?, ?)",
    ),
    snapshot: database.prepare(
      "SELECT snapshot FROM doc_snapshots WHERE workspace_id = ? AND doc_id = ?",
    ),
    saveSnapshot: database.prepare(
      `INSERT INTO doc_snapshots (workspace_id, doc_id, snapshot, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id, doc_id)
       DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at`,
    ),
    deleteSnapshot: database.prepare(
      "DELETE FROM doc_snapshots WHERE workspace_id = ? AND doc_id = ?",
    ),
    deleteSnapshotsOf: database.prepare("DELETE FROM doc_snapshots WHERE workspace_id = ?"),
    // Copies of docs the list no longer has, unless their unsent edits still need them.
    deleteUnlistedSnapshots: database.prepare(
      `DELETE FROM doc_snapshots
       WHERE workspace_id = ?
         AND doc_id NOT IN (SELECT doc_id FROM doc_list_docs WHERE workspace_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM unsent_doc_updates u
           WHERE u.workspace_id = doc_snapshots.workspace_id AND u.doc_id = doc_snapshots.doc_id
         )`,
    ),
    unsent: database.prepare(
      `SELECT seq, update_bytes FROM unsent_doc_updates
       WHERE workspace_id = ? AND doc_id = ? ORDER BY seq`,
    ),
    // Every edit of a doc names its kind; the latest is the one that counts.
    unsentKind: database.prepare(
      `SELECT kind FROM unsent_doc_updates
       WHERE workspace_id = ? AND doc_id = ? ORDER BY seq DESC LIMIT 1`,
    ),
    unsentKinds: database.prepare(
      "SELECT DISTINCT doc_id, kind FROM unsent_doc_updates WHERE workspace_id = ?",
    ),
    setUnsentKind: database.prepare(
      `UPDATE unsent_doc_updates SET kind = ?
       WHERE workspace_id = ? AND doc_id = ? AND kind <> ?`,
    ),
    unsentDocIds: database.prepare(
      "SELECT DISTINCT doc_id FROM unsent_doc_updates WHERE workspace_id = ? ORDER BY doc_id",
    ),
    insertUnsent: database.prepare(
      `INSERT INTO unsent_doc_updates (workspace_id, doc_id, update_bytes, kind, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ),
    insertUnsentAt: database.prepare(
      `INSERT INTO unsent_doc_updates (seq, workspace_id, doc_id, update_bytes, kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (seq) DO NOTHING`,
    ),
    unsentAt: database.prepare(
      "SELECT workspace_id, doc_id, update_bytes FROM unsent_doc_updates WHERE seq = ?",
    ),
    deleteUnsentRow: database.prepare(
      "DELETE FROM unsent_doc_updates WHERE seq = ? AND workspace_id = ? AND doc_id = ?",
    ),
    deleteUnsentOfDoc: database.prepare(
      "DELETE FROM unsent_doc_updates WHERE workspace_id = ? AND doc_id = ?",
    ),
    deleteUnsentOfWorkspace: database.prepare(
      "DELETE FROM unsent_doc_updates WHERE workspace_id = ?",
    ),
    deleteAllUnsent: database.prepare("DELETE FROM unsent_doc_updates"),
    deleteAllSnapshots: database.prepare("DELETE FROM doc_snapshots"),
  };

  /**
   * Adds a carried edit under its own `seq`. When the file has that `seq`
   * already: the same edit (a carry tried again) is not added twice;
   * another edit keeps its number, and this one takes the next free one
   * (past every `seq` of the file), so no number an open doc holds is
   * given to a different edit.
   */
  const insertCarriedUpdate = (each: CarriedDocUpdate) => {
    const inserted = statements.insertUnsentAt.run(
      each.seq,
      each.workspaceId,
      each.docId,
      each.update,
      each.kind,
      each.createdAt,
    );
    if (Number(inserted.changes) > 0) {
      return;
    }
    const held = statements.unsentAt.get(each.seq);
    const heldUpdate = updateOf(held?.["update_bytes"]);
    if (
      held?.["workspace_id"] === each.workspaceId &&
      held["doc_id"] === each.docId &&
      heldUpdate !== undefined &&
      Buffer.from(heldUpdate).equals(each.update)
    ) {
      return;
    }
    statements.insertUnsent.run(
      each.workspaceId,
      each.docId,
      each.update,
      each.kind,
      each.createdAt,
    );
  };

  /** Adds a carried snapshot, merged with the one the file holds of that doc. */
  const insertCarriedSnapshot = (each: CarriedDocSnapshot) => {
    const held = statements.snapshot.get(each.workspaceId, each.docId);
    const snapshot =
      held === undefined ? each.snapshot : mergedSnapshot(bytesOf(held["snapshot"]), each.snapshot);
    statements.saveSnapshot.run(each.workspaceId, each.docId, snapshot, each.updatedAt);
  };

  const insertCarried = (docs: CarriedDocs) => {
    for (const each of docs.updates) {
      insertCarriedUpdate(each);
    }
    for (const each of docs.snapshots) {
      insertCarriedSnapshot(each);
    }
  };

  return {
    /** The workspace's list as last saved, or `undefined` when none was. */
    docList: (workspaceId: string): CachedDocList | undefined => {
      if (statements.listSaved.get(workspaceId) === undefined) {
        return undefined;
      }
      const saved = statements.listDocs.all(workspaceId).map((row) => jsonColumn(row["doc"]));
      if (saved.some(isOlderDocShape)) {
        return undefined;
      }
      return {
        docs: saved.map(decodeDoc),
        folders: statements.listFolders
          .all(workspaceId)
          .map((row) => decodeFolder(jsonColumn(row["folder"]))),
      };
    },

    /**
     * Makes the workspace's list exactly `list`, in its order, in one
     * transaction, and takes away the snapshots of docs not in it (the
     * person lost them, or they were deleted), unless they have unsent
     * edits, which keep theirs for a rescue. Returns whether it took any.
     */
    saveDocList: (workspaceId: string, list: CachedDocList, now: number): boolean =>
      inTransaction(database, () => {
        statements.deleteListDocs.run(workspaceId);
        statements.deleteListFolders.run(workspaceId);
        list.docs.forEach((doc, position) => {
          statements.insertListDoc.run(
            workspaceId,
            doc.id,
            position,
            JSON.stringify(encodeDoc(doc)),
          );
        });
        list.folders.forEach((folder, position) => {
          statements.insertListFolder.run(
            workspaceId,
            folder.id,
            position,
            JSON.stringify(encodeFolder(folder)),
          );
        });
        statements.markListSaved.run(workspaceId, now);
        return Number(statements.deleteUnlistedSnapshots.run(workspaceId, workspaceId).changes) > 0;
      }),

    /** The doc's snapshot and its unsent edits, oldest first. */
    cachedDoc: (workspaceId: string, docId: string): CachedDoc => {
      const row = statements.snapshot.get(workspaceId, docId);
      return {
        snapshot: row === undefined ? undefined : bytesOf(row["snapshot"]),
        // A row not as this app writes it is left out (see `toCarriedDocUpdates`).
        unsent: statements.unsent.all(workspaceId, docId).flatMap((each) => {
          const update = updateOf(each["update_bytes"]);
          return update === undefined ? [] : [{ seq: numberOf(each["seq"]), update }];
        }),
      };
    },

    /** The kind of the doc its unsent edits are of; `undefined` when it has none. */
    unsentKind: (workspaceId: string, docId: string): DocKind | undefined => {
      const kind = statements.unsentKind.get(workspaceId, docId)?.["kind"];
      return typeof kind === "string" && isDocKind(kind) ? kind : undefined;
    },

    /**
     * Names each listed doc's kind (`kinds`, by doc id) on its unsent edits,
     * in one durable write, as they are. None of another kind: nothing is
     * written, so a list load takes no write lock.
     */
    setUnsentKinds: (workspaceId: string, kinds: ReadonlyMap<string, DocKind>) => {
      const stale = new Map<string, DocKind>();
      for (const row of statements.unsentKinds.all(workspaceId)) {
        const docId = textOf(row["doc_id"]);
        const listed = kinds.get(docId);
        if (listed !== undefined && row["kind"] !== listed) {
          stale.set(docId, listed);
        }
      }
      if (stale.size === 0) {
        return;
      }
      durably(() =>
        inTransaction(database, () => {
          for (const [docId, kind] of stale) {
            statements.setUnsentKind.run(kind, workspaceId, docId, kind);
          }
        }),
      );
    },

    /** The docs of the workspace with unsent edits. */
    docIdsWithUnsent: (workspaceId: string): ReadonlyArray<string> =>
      statements.unsentDocIds.all(workspaceId).map((row) => textOf(row["doc_id"])),

    /**
     * Adds an unsent edit at the end; returns its `seq`. Written at `NORMAL`
     * so rapid typing never stalls on per-keystroke `F_FULLFSYNC`; `Cache.ts`
     * schedules a debounced `checkpoint_fullfsync` truncation (`truncateSoon`,
     * flushed at quit) to make the burst durable on disk.
     */
    appendUnsent: (
      workspaceId: string,
      docId: string,
      update: Uint8Array,
      now: number,
      kind: DocKind,
    ) => Number(statements.insertUnsent.run(workspaceId, docId, update, kind, now).lastInsertRowid),

    /**
     * Takes out the doc's unsent edits `seqs` (the room stored them, or
     * refused them as unreadable) in one transaction. Returns whether it took
     * any. Written at `NORMAL`: Yjs updates are idempotent, so a power cut
     * before the debounced checkpoint at worst re-sends an already-stored edit.
     */
    deleteUnsent: (workspaceId: string, docId: string, seqs: ReadonlyArray<number>) =>
      seqs.length === 0
        ? false
        : inTransaction(database, () => {
            let removed = false;
            for (const seq of seqs) {
              if (Number(statements.deleteUnsentRow.run(seq, workspaceId, docId).changes) > 0) {
                removed = true;
              }
            }
            return removed;
          }),

    /** Replaces the doc's snapshot. Not durable: the unsent edits are, and the room has the rest. */
    saveSnapshot: (workspaceId: string, docId: string, snapshot: Uint8Array, now: number) => {
      statements.saveSnapshot.run(workspaceId, docId, snapshot, now);
    },

    /** Takes away the doc's snapshot and unsent edits. Returns whether there were any. */
    forgetDoc: (workspaceId: string, docId: string) =>
      durably(() =>
        inTransaction(database, () => {
          const snapshots = Number(statements.deleteSnapshot.run(workspaceId, docId).changes);
          const unsent = Number(statements.deleteUnsentOfDoc.run(workspaceId, docId).changes);
          return snapshots + unsent > 0;
        }),
      ),

    /**
     * Takes away everything of the workspace's docs: its list, snapshots
     * and unsent edits. Inside the caller's transaction (the workspace is
     * gone for the person: see `deleteWorkspaceRows`).
     */
    deleteWorkspaceDocs: (workspaceId: string) => {
      statements.deleteListDocs.run(workspaceId);
      statements.deleteListFolders.run(workspaceId);
      statements.deleteListMark.run(workspaceId);
      statements.deleteSnapshotsOf.run(workspaceId);
      statements.deleteUnsentOfWorkspace.run(workspaceId);
    },

    /**
     * Makes the file's unsent edits and snapshots exactly `docs`, in one
     * durable transaction: for a file a reduction writes (`writeQueueFile`).
     */
    replaceCarried: (docs: CarriedDocs) =>
      durably(() =>
        inTransaction(database, () => {
          statements.deleteAllUnsent.run();
          statements.deleteAllSnapshots.run();
          insertCarried(docs);
        }),
      ),

    /**
     * Adds `docs` to the file's unsent edits and snapshots, in one durable
     * transaction: the edits of a kept file carried over (`queueKeeper.ts`).
     */
    carryDocs: (docs: CarriedDocs) =>
      docs.updates.length === 0 && docs.snapshots.length === 0
        ? undefined
        : durably(() => inTransaction(database, () => insertCarried(docs))),
  };
};
