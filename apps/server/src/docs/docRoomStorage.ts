import { type DocKind, docKinds } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
import { docKindFormatOf } from "./docKindFormats.ts";

/**
 * A doc's authoritative editing copy, in its room's own SQLite storage (the
 * owner-approved exception to "Postgres is the single source of truth":
 * see `docs/internals/01_architecture.md`). Who may open the doc stays in
 * Postgres; this keeps only the Yjs updates.
 *
 * - `doc_meta`: one row (`id = 1`): which doc this room holds, so a room
 *   can never serve another workspace's doc under the same name, who
 *   made its latest edit (`last_edited_by`, `null` until a person edits;
 *   added to rooms made before it when they wake), and the doc's kind as
 *   Postgres read it at the first connect (`kind`; `null` in a room made
 *   before it, which takes the kind of its next connect).
 * - `doc_projection`: one row (`id = 1`): how many edits the room stored
 *   (`edits`), how many of them a doc projection job already covers
 *   (`enqueued`), and when the oldest uncovered one came, so the readable
 *   copy in Postgres is brought up to date after an edit even across
 *   evictions (`docProjectionSchedule.ts`). `edits` moves in the same
 *   transaction as the edit's row.
 * - `doc_updates`: the updates as they arrived, in order. Compaction
 *   replaces them with one row, in one transaction, once there are many
 *   ({@link compactAfterRows}, {@link compactAfterBytes}) or the doc went
 *   quiet (the room's alarm). It rebuilds the doc with garbage collection
 *   ({@link compactUpdates}), so deleted text stops counting against
 *   `docMaxEncodedBytes`.
 *
 * Everything is synchronous, as Durable Object SQLite is: the room's
 * output gate holds every frame it sends until these writes are durable,
 * so an `Ack` never runs ahead of its row. {@link DocSql} is the thin seam:
 * `DocRoom.ts` passes the room's `ctx.storage.sql`, tests an in-memory
 * `node:sqlite` database.
 */

/** A value SQLite stores or binds. Cloudflare reads a BLOB back as an `ArrayBuffer`. */
export type DocSqlValue = string | number | null | Uint8Array | ArrayBuffer;

/** The SQL the storage needs: one statement at a time, and a synchronous transaction. */
export interface DocSql {
  readonly exec: (
    query: string,
    ...bindings: ReadonlyArray<string | number | null | Uint8Array>
  ) => ReadonlyArray<Record<string, DocSqlValue>>;
  /** Runs `run` in one transaction: every write or none, when it throws. */
  readonly transaction: <T>(run: () => T) => T;
}

/** Compact once this many updates wait. */
export const compactAfterRows = 50;

/** Or once the updates since the last compaction hold this many bytes. */
export const compactAfterBytes = 256 * 1024;

/** Which doc the room holds. Times are epoch milliseconds by the room's clock. */
export interface DocMeta {
  readonly workspaceId: string;
  readonly docId: string;
  readonly formatVersion: number;
  readonly updatedAt: number;
  /** The user id of who made the latest edit, or `null` while none is recorded. */
  readonly lastEditedBy: string | null;
}

/**
 * Whether the doc's readable copy waits for a projection job: `edits`
 * stored edits, of which `enqueued` are covered by a job already sent,
 * the newest at `lastEditAt` and the oldest uncovered at
 * `firstUncoveredAt` (epoch milliseconds, or `null` with none).
 */
export interface DocProjectionState {
  readonly edits: number;
  readonly enqueued: number;
  readonly lastEditAt: number | null;
  readonly firstUncoveredAt: number | null;
}

const noProjection: DocProjectionState = {
  edits: 0,
  enqueued: 0,
  lastEditAt: null,
  firstUncoveredAt: null,
};

/** What {@link DocRoomStorage.append} did with an update. */
export type AppendResult =
  { readonly kind: "stored" } | { readonly kind: "invalid" } | { readonly kind: "too_large" };

/** The encoding of a Yjs update that changes nothing. */
export const emptyYjsUpdate = new Uint8Array([0, 0]);

/**
 * Whether `update` is a Yjs update this room can merge: `null` when it is not,
 * else whether it is empty and the minimum stored format of `kind` it needs.
 */
export const readYjsUpdate = (
  update: Uint8Array,
  kind: DocKind = "doc",
): { readonly empty: boolean; readonly requiredFormatVersion: number } | null =>
  docKindFormatOf(kind).inspectUpdate(update);

const isDocKind = (value: string | null): value is DocKind =>
  value !== null && (docKinds as ReadonlyArray<string>).includes(value);

/**
 * The doc `updates` make, in order, encoded as one update with deleted
 * content garbage-collected. `Y.mergeUpdates` keeps every deleted
 * character, so a doc whose text was typed and deleted would only ever
 * grow towards `docMaxEncodedBytes` and lock. Updates still missing what
 * they depend on are kept as they are.
 */
export const compactUpdates = (updates: ReadonlyArray<Uint8Array>): Uint8Array => {
  const ydoc = new Y.Doc({ gc: true });
  try {
    for (const update of updates) {
      Y.applyUpdate(ydoc, update);
    }
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const toBytes = (value: DocSqlValue | undefined): Uint8Array => {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new Error("A doc update row holds no bytes.");
};

const nullableNumber = (value: DocSqlValue | undefined): number | null =>
  typeof value === "number" ? value : null;

const toNumber = (value: DocSqlValue | undefined): number => {
  if (typeof value === "number") {
    return value;
  }
  throw new Error("A doc row holds no number where one belongs.");
};

const nullableText = (value: DocSqlValue | undefined): string | null =>
  typeof value === "string" ? value : null;

const toText = (value: DocSqlValue | undefined): string => {
  if (typeof value === "string") {
    return value;
  }
  throw new Error("A doc row holds no text where text belongs.");
};

/** The size of what is stored, kept in memory between writes. */
interface Totals {
  readonly rows: number;
  readonly bytes: number;
  /** The bytes of the oldest row: the last compaction's result, when there was one. */
  readonly baseBytes: number;
  /** When the newest row was written (epoch milliseconds), or `null` with none. */
  readonly lastWriteAt: number | null;
}

const noRows: Totals = { rows: 0, bytes: 0, baseBytes: 0, lastWriteAt: null };

export type DocRoomStorage = ReturnType<typeof makeDocRoomStorage>;

/** The storage over `sql`, its tables created if missing. */
export const makeDocRoomStorage = (sql: DocSql) => {
  sql.exec(
    `create table if not exists doc_meta (
      id integer primary key check (id = 1),
      workspace_id text not null,
      doc_id text not null,
      format_version integer not null,
      updated_at integer not null,
      last_edited_by text
    )`,
  );
  // A room made before `last_edited_by` existed gains it empty: nobody is
  // named until the next edit.
  if (
    !sql.exec("pragma table_info(doc_meta)").some((column) => column["name"] === "last_edited_by")
  ) {
    sql.exec("alter table doc_meta add column last_edited_by text");
  }
  if (!sql.exec("pragma table_info(doc_meta)").some((column) => column["name"] === "kind")) {
    sql.exec("alter table doc_meta add column kind text");
  }
  sql.exec(
    `create table if not exists doc_updates (
      seq integer primary key autoincrement,
      data blob not null,
      bytes integer not null,
      created_at integer not null
    )`,
  );

  sql.exec(
    `create table if not exists doc_projection (
      id integer primary key check (id = 1),
      edits integer not null,
      enqueued integer not null,
      last_edit_at integer,
      first_uncovered_at integer
    )`,
  );

  // A room that stored edits before `doc_projection` existed has no row:
  // one uncovered edit makes its next wake project the readable copy.
  sql.exec(
    `insert into doc_projection (id, edits, enqueued, last_edit_at, first_uncovered_at)
     select 1, 1, 0, updated_at, updated_at from doc_meta
     where id = 1
       and exists (select 1 from doc_updates)
       and not exists (select 1 from doc_projection)`,
  );

  // Read from SQLite once per wake, then kept up to date by every write.
  let meta: DocMeta | null | undefined;
  let kind: DocKind | null | undefined;
  let totals: Totals | undefined;
  let projection: DocProjectionState | undefined;
  // The compaction of every row, while no write changed them since.
  let snapshot: Uint8Array | undefined;
  // Live in-memory GC'd Y.Doc maintained incrementally across edits so
  // connect handshakes, diffs, snapshots, and compactions do not re-read
  // SQLite and replay every update row from scratch.
  let liveDoc: Y.Doc | undefined;

  const dropLiveDoc = () => {
    liveDoc?.destroy();
    liveDoc = undefined;
  };

  const readTotals = (): Totals => {
    if (totals === undefined) {
      const [sums] = sql.exec(
        `select count(*) as row_count, coalesce(sum(bytes), 0) as byte_count,
           max(created_at) as last_write from doc_updates`,
      );
      const [oldest] = sql.exec("select bytes from doc_updates order by seq limit 1");
      const lastWrite = sums?.["last_write"];
      totals = {
        rows: toNumber(sums?.["row_count"]),
        bytes: toNumber(sums?.["byte_count"]),
        baseBytes: oldest === undefined ? 0 : toNumber(oldest["bytes"]),
        lastWriteAt: typeof lastWrite === "number" ? lastWrite : null,
      };
    }
    return totals;
  };

  const readUpdates = () =>
    sql.exec("select data from doc_updates order by seq").map((row) => toBytes(row["data"]));

  const ensureLiveDoc = (): Y.Doc => {
    if (liveDoc === undefined) {
      const ydoc = new Y.Doc({ gc: true });
      try {
        if (snapshot !== undefined) {
          if (snapshot.length > 0) {
            Y.applyUpdate(ydoc, snapshot);
          }
        } else {
          for (const update of readUpdates()) {
            Y.applyUpdate(ydoc, update);
          }
        }
      } catch (error) {
        ydoc.destroy();
        throw error;
      }
      liveDoc = ydoc;
    }
    return liveDoc;
  };

  const readMeta = (): DocMeta | undefined => {
    if (meta === undefined) {
      const [row] = sql.exec(
        "select workspace_id, doc_id, format_version, updated_at, last_edited_by from doc_meta where id = 1",
      );
      meta =
        row === undefined
          ? null
          : {
              workspaceId: toText(row["workspace_id"]),
              docId: toText(row["doc_id"]),
              formatVersion: toNumber(row["format_version"]),
              updatedAt: toNumber(row["updated_at"]),
              lastEditedBy: nullableText(row["last_edited_by"]),
            };
    }
    return meta ?? undefined;
  };

  /** The doc's kind, or `null` in a room that holds no doc or one from before kinds. */
  const readKind = (): DocKind | null => {
    if (kind === undefined) {
      const [row] = sql.exec("select kind from doc_meta where id = 1");
      const stored = nullableText(row?.["kind"]);
      kind = isDocKind(stored) ? stored : null;
    }
    return kind;
  };

  const insertRow = (data: Uint8Array, now: number) => {
    sql.exec(
      "insert into doc_updates (data, bytes, created_at) values (?, ?, ?)",
      data,
      data.length,
      now,
    );
  };

  const readProjection = (): DocProjectionState => {
    if (projection === undefined) {
      const [row] = sql.exec(
        "select edits, enqueued, last_edit_at, first_uncovered_at from doc_projection where id = 1",
      );
      projection =
        row === undefined
          ? noProjection
          : {
              edits: toNumber(row["edits"]),
              enqueued: toNumber(row["enqueued"]),
              lastEditAt: nullableNumber(row["last_edit_at"]),
              firstUncoveredAt: nullableNumber(row["first_uncovered_at"]),
            };
    }
    return projection;
  };

  /**
   * Marks the doc edited: its `updated_at`, and one more edit for the
   * projection to cover. Called inside the edit's transaction; the cached
   * state is dropped by {@link noteEdited} once it commits. `updated_at`
   * grows strictly with every edit, even when the clock stands still or
   * steps back, so `projectDocBlocks` can tell an older snapshot from a
   * newer one by it alone. `editedBy` names who made the edit; without
   * one (a seeded copy) who made the last one stays as it was.
   */
  const touchMeta = (now: number, editedBy: string | undefined) => {
    sql.exec(
      `update doc_meta set updated_at = max(?, updated_at + 1),
         last_edited_by = coalesce(?, last_edited_by)
       where id = 1`,
      now,
      editedBy ?? null,
    );
    sql.exec(
      `insert into doc_projection (id, edits, enqueued, last_edit_at, first_uncovered_at)
       values (1, 1, 0, ?, ?)
       on conflict (id) do update set
         edits = edits + 1,
         last_edit_at = excluded.last_edit_at,
         first_uncovered_at = case when edits <= enqueued
           then excluded.first_uncovered_at else first_uncovered_at end`,
      now,
      now,
    );
  };

  const noteEdited = () => {
    meta = undefined;
    projection = undefined;
  };

  /**
   * Replaces every row with `compacted`, in one transaction; with `edited`,
   * the doc's `updated_at` moves too (`compacted` holds a new update).
   */
  const replaceRows = (
    compacted: Uint8Array,
    now: number,
    edited: boolean,
    keepLiveDoc: boolean,
    editedBy?: string,
  ) => {
    sql.transaction(() => {
      sql.exec("delete from doc_updates");
      insertRow(compacted, now);
      if (edited) {
        touchMeta(now, editedBy);
      }
    });
    totals = { rows: 1, bytes: compacted.length, baseBytes: compacted.length, lastWriteAt: now };
    snapshot = compacted;
    if (!keepLiveDoc) {
      dropLiveDoc();
    }
    if (edited) {
      noteEdited();
    }
  };

  /**
   * Replaces every row with their compaction, when there is more than one.
   * It always stores the result: the rows it replaces already hold at
   * least that doc, and `append` keeps the compacted doc under
   * `docMaxEncodedBytes`.
   */
  const compact = (now: number): void => {
    if (readTotals().rows <= 1) {
      return;
    }
    const compacted = snapshot ?? Y.encodeStateAsUpdate(ensureLiveDoc());
    replaceRows(compacted, now, false, true);
  };

  return {
    readMeta,

    readKind,

    /**
     * Records which doc this room holds, on its first connection (nobody
     * has edited it here yet), and its kind when given. A kind, once
     * stored, never changes.
     */
    writeMeta: (nextMeta: Omit<DocMeta, "lastEditedBy">, nextKind?: DocKind) => {
      sql.exec(
        `insert into doc_meta (id, workspace_id, doc_id, format_version, updated_at, kind)
         values (1, ?, ?, ?, ?, ?)
         on conflict (id) do update set format_version = excluded.format_version,
           kind = coalesce(doc_meta.kind, excluded.kind)`,
        nextMeta.workspaceId,
        nextMeta.docId,
        nextMeta.formatVersion,
        nextMeta.updatedAt,
        nextKind ?? null,
      );
      kind = undefined;
      if (meta === null) {
        meta = { ...nextMeta, lastEditedBy: null };
      } else if (meta !== undefined) {
        meta = { ...meta, formatVersion: nextMeta.formatVersion };
      }
      // When `meta === undefined` (unloaded or invalidated by `noteEdited`),
      // leave it uncached so `readMeta()` reads SQLite's authoritative row.
    },

    /** How many update rows wait, their bytes, and when the newest was written. */
    totals: readTotals,

    /** The doc's whole state: the compaction of every row (an empty update for none). */
    readSnapshot: (): Uint8Array => {
      if (snapshot === undefined) {
        if (liveDoc !== undefined) {
          snapshot = Y.encodeStateAsUpdate(liveDoc);
        } else {
          const updates = readUpdates();
          if (updates.length === 0) {
            snapshot = emptyYjsUpdate;
          } else if (updates.length === 1 && updates[0] !== undefined) {
            snapshot = updates[0];
          } else {
            const ydoc = new Y.Doc({ gc: true });
            try {
              for (const update of updates) {
                Y.applyUpdate(ydoc, update);
              }
              snapshot = Y.encodeStateAsUpdate(ydoc);
            } catch (error) {
              ydoc.destroy();
              throw error;
            }
            liveDoc = ydoc;
          }
        }
      }
      return snapshot;
    },

    /** The doc's current Yjs state vector, without serializing a full snapshot when warm. */
    readStateVector: (): Uint8Array => {
      if (liveDoc !== undefined) {
        return Y.encodeStateVector(liveDoc);
      }
      if (snapshot !== undefined) {
        return Y.encodeStateVectorFromUpdate(snapshot);
      }
      if (readTotals().rows === 0) {
        return Y.encodeStateVectorFromUpdate(emptyYjsUpdate);
      }
      return Y.encodeStateVector(ensureLiveDoc());
    },

    /** What the doc has that `stateVector` lacks, computed directly from the warm Y.Doc. */
    diffSnapshot: (stateVector: Uint8Array): Uint8Array => {
      if (liveDoc !== undefined) {
        return Y.encodeStateAsUpdate(liveDoc, stateVector);
      }
      if (snapshot !== undefined) {
        return Y.diffUpdate(snapshot, stateVector);
      }
      if (readTotals().rows === 0) {
        return Y.diffUpdate(emptyYjsUpdate, stateVector);
      }
      return Y.encodeStateAsUpdate(ensureLiveDoc(), stateVector);
    },

    /**
     * Stores one update, already read by {@link readYjsUpdate}, unless the
     * doc with it would pass `maxBytes` (`docMaxEncodedBytes` by default)
     * once compacted. The sum of the rows' sizes bounds the compaction
     * from above, so it is computed only near the limit; then the update
     * is stored compacted with the rest. Compacts when enough updates
     * wait. `edit: false` stores an update that changes no block (a
     * comment's mark): the doc's `updated_at` stays and no projection is
     * owed for it. `editedBy` is the user id of who made an edit.
     */
    append: (
      update: Uint8Array,
      now: number,
      options: {
        readonly maxBytes?: number;
        readonly edit?: boolean;
        readonly editedBy?: string;
      } = {},
    ): AppendResult => {
      const maxBytes = options.maxBytes ?? docMaxEncodedBytes;
      const edit = options.edit ?? true;
      const before = readTotals();
      if (before.bytes + update.length > maxBytes) {
        let compacted: Uint8Array;
        try {
          const base =
            liveDoc !== undefined
              ? [Y.encodeStateAsUpdate(liveDoc)]
              : snapshot !== undefined
                ? [snapshot]
                : readUpdates();
          compacted = compactUpdates([...base, update]);
        } catch {
          return { kind: "invalid" };
        }
        if (compacted.length > maxBytes) {
          return { kind: "too_large" };
        }
        replaceRows(compacted, now, edit, false, options.editedBy);
        return { kind: "stored" };
      }
      sql.transaction(() => {
        insertRow(update, now);
        if (edit) {
          touchMeta(now, options.editedBy);
        }
      });
      if (edit) {
        noteEdited();
      }
      if (liveDoc !== undefined) {
        try {
          Y.applyUpdate(liveDoc, update);
        } catch {
          dropLiveDoc();
        }
      }
      const after: Totals = {
        rows: before.rows + 1,
        bytes: before.bytes + update.length,
        baseBytes: before.rows === 0 ? update.length : before.baseBytes,
        lastWriteAt: now,
      };
      totals = after;
      snapshot = undefined;
      if (after.rows >= compactAfterRows || after.bytes - after.baseBytes >= compactAfterBytes) {
        compact(now);
      }
      return { kind: "stored" };
    },

    compact,

    /** Whether the readable copy waits for a projection job (see {@link DocProjectionState}). */
    projection: readProjection,

    /**
     * Records that a projection job sent after `edits` edits covers them.
     * An edit stored while the job was being sent stays uncovered, dated
     * by the newest edit: it came after the job was taken. Never more than
     * the stored edits, so a doc destroyed meanwhile stays at none.
     */
    markEnqueued: (edits: number) => {
      sql.exec(
        `update doc_projection set
           enqueued = min(edits, max(enqueued, ?)),
           first_uncovered_at = case when max(enqueued, ?) >= edits then null else last_edit_at end
         where id = 1`,
        edits,
        edits,
      );
      const before = readProjection();
      const enqueued = Math.min(before.edits, Math.max(before.enqueued, edits));
      projection = {
        ...before,
        enqueued,
        firstUncoveredAt: enqueued >= before.edits ? null : before.lastEditAt,
      };
    },

    /** Forgets the doc: every row of every table. */
    destroy: () => {
      sql.transaction(() => {
        sql.exec("delete from doc_updates");
        sql.exec("delete from doc_meta");
        sql.exec("delete from doc_projection");
      });
      meta = null;
      kind = null;
      totals = noRows;
      snapshot = undefined;
      dropLiveDoc();
      projection = noProjection;
    },
  };
};
