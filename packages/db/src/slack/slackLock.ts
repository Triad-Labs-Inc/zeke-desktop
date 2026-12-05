import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { toDatabaseError, type Transaction } from "../Database.ts";

/**
 * The space of the workspaces' Slack locks, apart from any other advisory
 * lock: the first key of `pg_advisory_xact_lock(int, int)` (the upload
 * limits use 7301).
 */
const slackLockSpace = 7302;

/**
 * Takes the workspace's Slack lock for the rest of the transaction `tx`: a
 * Postgres advisory lock keyed by the workspace id (its `hashtext`; two
 * workspaces whose ids share a hash only take turns). It locks no row, so
 * it holds back only the workspace's other Slack writes: the connection's
 * (`slackConnections.ts`) and its people's (`slackPeople.ts`). Taken after
 * the write's member rows, if any, and before any Slack row (the lock order
 * beside `lockMemberRows` in `workspaces.ts`).
 */
export const lockSlackOf = (tx: Transaction, workspaceId: string) =>
  tx
    .execute(sql`select pg_advisory_xact_lock(${slackLockSpace}, hashtext(${workspaceId}))`)
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
