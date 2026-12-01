import { backfillMessagePositions, Database } from "@zeke/db";
import { Effect } from "effect";

/**
 * How long each hourly run gives the backfill of messages' positions
 * (`@zeke/db`'s `messagePositions.ts`), last of the sweeps. A run stopped
 * at its budget goes on where it was at the next.
 */
export const positionsSweepMillis = 3 * 60_000;

/**
 * The hourly run of the positions backfill: it mends ready channels with
 * rows missing a position, gives each message of a channel not ready its
 * position, in batches, and makes the channel `positions_ready`. It logs
 * one fixed sentence with counts, never an id. The options are for tests
 * (`onlyWorkspaceIds`: they share one Postgres).
 */
export const sweepMessagePositions = (
  database: Database["Service"],
  options: {
    readonly budgetMillis?: number;
    readonly batchSize?: number;
    readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  } = {},
) =>
  backfillMessagePositions({ budgetMillis: positionsSweepMillis, ...options }).pipe(
    Effect.provideService(Database, database),
    Effect.tap((run) =>
      run.batches === 0 && run.mended === 0
        ? Effect.void
        : Effect.logInfo(
            `The positions backfill ran ${run.batches} batches: ${run.channelsReady} channels ready, ${run.mended} mended, ${run.restarted} started again, ${run.failures} batches failed${run.timeUp ? ", more to do" : ""}.`,
          ),
    ),
  );
