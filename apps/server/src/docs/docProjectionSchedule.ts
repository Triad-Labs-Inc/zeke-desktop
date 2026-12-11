import type { DocRoomStorage } from "./docRoomStorage.ts";

/**
 * When a doc room sends a doc projection job (`docProjectionQueue.ts`), so
 * the readable copy in Postgres catches up with the editing copy:
 *
 * - {@link projectionDebounceMs} after the last edit, so a burst of typing
 *   costs one job, but never later than {@link projectionMaxWaitMs} after
 *   the oldest edit no job covers yet, so steady typing still projects;
 * - at once when no connection is left;
 * - never while a job is being sent, and never before a failed send's
 *   retry time, backing off ({@link projectionRetryDelayMs}).
 *
 * An edit is covered only once a job taken after it was sent. Whether an
 * edit is covered lives in the room's SQLite (`doc_projection`), so it
 * survives an eviction; the backoff lives in memory and resets with one.
 */

/** How long after the last edit the room sends a projection job. */
export const projectionDebounceMs = 3_000;

/** The longest an edit waits for its projection job while typing goes on. */
export const projectionMaxWaitMs = 30_000;

/** The wait before the `failures`th retry of a job that could not be sent: 5 s doubling, at most 10 minutes. */
export const projectionRetryDelayMs = (failures: number) =>
  Math.min(5_000 * 2 ** Math.max(0, failures - 1), 10 * 60_000);

/** A projection job the room should send: the doc's ids, and the edits it covers. */
export interface DocProjectionDue {
  readonly workspaceId: string;
  readonly docId: string;
  readonly edits: number;
}

export type DocProjectionSchedule = ReturnType<typeof makeDocProjectionSchedule>;

export const makeDocProjectionSchedule = (storage: DocRoomStorage) => {
  let failures = 0;
  let retryAt = 0;
  let sending = false;

  /**
   * When the next job is due (epoch milliseconds, maybe already past), or
   * `undefined` when none is: every edit covered, or a job being sent.
   */
  const dueAt = (hasSockets: boolean): number | undefined => {
    if (sending) {
      return undefined;
    }
    const state = storage.projection();
    if (state.edits <= state.enqueued) {
      return undefined;
    }
    if (!hasSockets) {
      return retryAt;
    }
    const lastEditAt = state.lastEditAt ?? 0;
    const quietAt = lastEditAt + projectionDebounceMs;
    const capAt = (state.firstUncoveredAt ?? lastEditAt) + projectionMaxWaitMs;
    return Math.max(Math.min(quietAt, capAt), retryAt);
  };

  return {
    dueAt,

    /**
     * The job to send now, or `null` when none is due by {@link dueAt}.
     * The caller sends it, then reports {@link done}.
     */
    take: (now: number, hasSockets: boolean): DocProjectionDue | null => {
      const due = dueAt(hasSockets);
      if (due === undefined || due > now) {
        return null;
      }
      const meta = storage.readMeta();
      if (meta === undefined) {
        return null;
      }
      sending = true;
      return {
        workspaceId: meta.workspaceId,
        docId: meta.docId,
        edits: storage.projection().edits,
      };
    },

    /**
     * The job {@link take} gave was sent (`ok`: its edits are covered) or
     * could not be (`!ok`: they stay uncovered, tried again after a backoff).
     */
    done: (due: DocProjectionDue, ok: boolean, now: number) => {
      sending = false;
      if (ok) {
        failures = 0;
        retryAt = 0;
        storage.markEnqueued(due.edits);
      } else {
        failures += 1;
        retryAt = now + projectionRetryDelayMs(failures);
      }
    },
  };
};
