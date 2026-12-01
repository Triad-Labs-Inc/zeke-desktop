import { backfillMessagePositions, Database } from "@zeke/db";
import { Effect } from "effect";

/**
 * How long each hourly run gives the backfill of messages' positions
 * (`@zeke/db`'s `messagePositions.ts`), last of the sweeps: a channel of a
 * few hundred thousand messages takes a run or two, and a run stopped at
 * its budget goes on where it was at the next.
 */
export const positionsSweepMillis = 3 * 60_000;

/**
 * The hourly run of the positions backfill: it gives each message of a
 * channel from before positions its position, in batches, and makes the
 * channel `positions_ready`. It logs one fixed sentence with counts, never
 * an id. `onlyWorkspaceIds` is for tests (they share one Postgres).
 */
export const sweepMessagePositions = (
  database: Database["Service"],
  options: {
    readonly budgetMillis?: number;
    readonly batchSize?: number;
    readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  } = {},
) =>
  backfillMessagePositions({
    budgetMillis: options.budgetMillis ?? positionsSweepMillis,
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    ...(options.onlyWorkspaceIds === undefined
      ? {}
      : { onlyWorkspaceIds: options.onlyWorkspaceIds }),
  }).pipe(
    Effect.provideService(Database, database),
    Effect.tap((run) =>
      run.batches === 0
        ? Effect.void
        : Effect.logInfo(
            `The positions backfill ran ${run.batches} batches: ${run.channelsReady} channels ready, ${run.failures} batches failed, ${run.stuck} channels stuck${run.timeUp ? ", more to do" : ""}.`,
          ),
    ),
  );
