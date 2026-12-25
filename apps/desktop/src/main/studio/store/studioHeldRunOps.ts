import type { StudioProvider, StudioRun } from "@zeke/shared";
import { studioProviderLimitErrorCode } from "@zeke/shared/studioState";
import type { DatabaseSync } from "node:sqlite";
import { decodeRunRow, inStudioTransaction, readTextColumn, type SqlRow } from "./studioRows.ts";
import {
  assertGuard,
  assertIsoTimestamp,
  assertNonEmptyId,
  isStudioProvider,
} from "./studioValidation.ts";

/**
 * Queued runs that wait for their account's limit to end (`held_runs`), each
 * with what is known of that limit, so both are the same after a restart.
 * `studioReconcile.ts` leaves these runs queued where it interrupts the rest.
 * A run that a limit cut off has one from its very end, for its work is queued
 * only after, and the app may quit in between.
 */

export interface SavedProviderLimit {
  readonly provider: StudioProvider;
  /** Hashed (`accountFingerprint`), `null` for an agent that does not say who is signed in. */
  readonly account: string | null;
  /** The provider behind an agent that can use several (`studioUpstreamOf`). */
  readonly upstream: string | null;
  /** The model or model family it is about, `null` for all of the account's. */
  readonly model: string | null;
  readonly limitedAt: string;
  readonly waitUntil: string;
  /** The end the provider gave; `null` when Studio chose `waitUntil` itself. */
  readonly resetsAt: string | null;
  /** How often in a row the limit was still there. */
  readonly tries: number;
}

/** What a limit was about, and when somebody was answered again. */
export interface EndedProviderLimit extends Pick<
  SavedProviderLimit,
  "provider" | "account" | "upstream" | "model"
> {
  readonly at: string;
}

export interface HeldRun {
  readonly run: StudioRun;
  readonly limit: SavedProviderLimit;
}

/** Runs a limit cut off whose work may still be to do: `pausedRunOf` says whether it is. */
export const cutOffRunsSql = `
  FROM runs r JOIN chats c ON c.chat_id = r.chat_id
 WHERE c.status = 'active' AND c.deleted_at IS NULL
   AND r.status = 'interrupted' AND r.error_code = '${studioProviderLimitErrorCode}'
   AND NOT EXISTS (
     SELECT 1 FROM runs later
      WHERE later.chat_id = r.chat_id AND later.rowid > r.rowid AND later.status = 'completed'
   )`;

/** Saves a limit with a run, if that is as `whenSql` says by now. */
export const makeSaveLimitOf = (
  db: DatabaseSync,
  whenSql: string,
): ((runId: string, limit: SavedProviderLimit) => void) => {
  const saveStmt = db.prepare(
    `INSERT INTO held_runs
       (run_id, provider, account, upstream, limited_at, wait_until, resets_at, tries, model)
     SELECT run_id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 FROM runs WHERE run_id = ?1 AND ${whenSql}
     ON CONFLICT (run_id) DO UPDATE SET
       provider = excluded.provider, account = excluded.account, upstream = excluded.upstream,
       limited_at = excluded.limited_at, wait_until = excluded.wait_until,
       resets_at = excluded.resets_at, tries = excluded.tries, model = excluded.model`,
  );
  return (runId, limit) => {
    assertNonEmptyId("run", "runId", runId);
    assertGuard("run", "provider", "invalid_provider", isStudioProvider, limit.provider);
    assertIsoTimestamp("run", "limitedAt", limit.limitedAt);
    assertIsoTimestamp("run", "waitUntil", limit.waitUntil);
    if (limit.resetsAt !== null) assertIsoTimestamp("run", "resetsAt", limit.resetsAt);
    saveStmt.run(
      runId,
      limit.provider,
      limit.account,
      limit.upstream,
      limit.limitedAt,
      limit.waitUntil,
      limit.resetsAt,
      limit.tries,
      limit.model,
    );
  };
};

const nullableText = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

export const makeHeldRunOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;

  // A run that started or ended meanwhile is left alone.
  const hold = makeSaveLimitOf(db, "status = 'queued'");
  const releaseStmt = db.prepare(
    "DELETE FROM held_runs WHERE run_id IN (SELECT value FROM json_each(?))",
  );
  const limitColumns = `h.provider AS held_provider, h.account AS held_account,
            h.upstream AS held_upstream, h.limited_at AS held_limited_at,
            h.wait_until AS held_wait_until, h.resets_at AS held_resets_at, h.tries AS held_tries,
            h.model AS held_model`;
  const listStmt = db.prepare(
    `SELECT r.*, ${limitColumns}
       FROM held_runs h
       JOIN runs r ON r.run_id = h.run_id
      WHERE r.status = 'queued'
      ORDER BY r.recovery_of_run_id IS NULL, r.created_at ASC, r.rowid ASC`,
  );
  const selectCutOffStmt = db.prepare(
    `SELECT r.*, ${limitColumns} FROM held_runs h JOIN runs r ON r.run_id = h.run_id
      WHERE r.run_id = ? AND r.status = 'interrupted'`,
  );
  const forgetCutOffStmt = db.prepare(
    `DELETE FROM held_runs
      WHERE provider = ?1 AND account IS ?2 AND upstream IS ?3 AND model IS ?4 AND limited_at <= ?5
        AND run_id IN (SELECT run_id FROM runs WHERE status = 'interrupted')`,
  );
  const decodeHeld = (row: SqlRow): HeldRun => {
    const run = decodeRunRow(dbPath, row);
    return {
      run,
      limit: {
        provider: isStudioProvider(row.held_provider) ? row.held_provider : run.target.provider,
        account: nullableText(row.held_account),
        upstream: nullableText(row.held_upstream),
        model: nullableText(row.held_model),
        limitedAt: readTextColumn(dbPath, row.held_limited_at, "corrupt_held_run"),
        waitUntil: readTextColumn(dbPath, row.held_wait_until, "corrupt_held_run"),
        resetsAt: nullableText(row.held_resets_at),
        tries: typeof row.held_tries === "number" ? row.held_tries : 1,
      },
    };
  };
  const listCutOffChatsStmt = db.prepare(`SELECT DISTINCT r.chat_id ${cutOffRunsSql}`);

  return {
    /** Threads whose paused work may still be to do: `pausedRunOf` says whether it is. */
    listCutOffChats: (): ReadonlyArray<string> =>
      runOp("list_cut_off_chats", () =>
        listCutOffChatsStmt
          .all()
          .map((row) => readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id")),
      ),

    /** Marks queued runs as waiting for this limit, or tells what is newly known of it. */
    holdRuns: (runIds: ReadonlyArray<string>, limit: SavedProviderLimit): void =>
      runOp("hold_runs", () => {
        inStudioTransaction(db, () => {
          for (const runId of runIds) hold(runId, limit);
        });
      }),

    /** The limit that cut a run off, when it was known then. */
    getCutOffLimit: (runId: string): SavedProviderLimit | undefined =>
      runOp("get_cut_off_limit", () => {
        const row = selectCutOffStmt.get(runId);
        return row === undefined ? undefined : decodeHeld(row).limit;
      }),

    /** This limit was over at `at`: no work it cut off before waits for it after a restart. */
    forgetCutOffLimit: ({ provider, account, upstream, model, at }: EndedProviderLimit): void =>
      runOp("forget_cut_off_limit", () => {
        assertIsoTimestamp("run", "at", at);
        forgetCutOffStmt.run(provider, account, upstream, model, at);
      }),

    /** These wait for no limit any more, though they may still wait for their turn. */
    releaseHeldRuns: (runIds: ReadonlyArray<string>): void =>
      runOp("release_held_runs", () => {
        releaseStmt.run(JSON.stringify(runIds));
      }),

    listHeldRuns: (): ReadonlyArray<HeldRun> =>
      runOp("list_held_runs", () => listStmt.all().map(decodeHeld)),
  };
};
