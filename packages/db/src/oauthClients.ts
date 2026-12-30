import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import { oauthAccessTokens, oauthClients, oauthConsents, oauthRefreshTokens } from "./schema.ts";

/**
 * The apps that asked to connect (`oauth_clients`). Better Auth writes them,
 * through its adapter; this server only deletes the ones nobody approved.
 */

/** How many registrations one sweep deletes at most. */
const sweepPerRun = 5_000;

/**
 * What keeps a registration: anything of a person's that hangs on it. All of
 * it would be deleted with the registration (`on delete cascade`), so every
 * table that comes to reference an app belongs here.
 */
const keepsClient = [oauthConsents, oauthRefreshTokens, oauthAccessTokens];

/** The sweep below; `afterLocking` runs between its two statements, for tests. */
export const sweepUnapprovedOAuthClientsWith = (
  afterLocking: (tx: Transaction) => Effect.Effect<void, DatabaseError>,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const unapproved = sql.join(
      keepsClient.map(
        (table) =>
          sql`and not exists (select 1 from ${table} where ${table.clientId} = ${oauthClients.clientId})`,
      ),
      sql` `,
    );
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* tx
          .select({ id: oauthClients.id })
          .from(oauthClients)
          .where(sql`${oauthClients.createdAt} < now() - interval '7 days' ${unapproved}`)
          .orderBy(oauthClients.createdAt)
          .limit(sweepPerRun)
          .for("update", { skipLocked: true })
          .pipe(Effect.mapError(toDatabaseError));
        yield* afterLocking(tx);
        if (locked.length === 0) {
          return 0;
        }
        const ids = sql.param(locked.map(({ id }) => id));
        const removed = yield* tx
          .delete(oauthClients)
          .where(sql`${oauthClients.id} = any(${ids}::text[]) ${unapproved}`)
          .returning({ id: oauthClients.id })
          .pipe(Effect.mapError(toDatabaseError));
        return removed.length;
      }),
    );
  });

/**
 * Deletes the registrations older than a week that nobody approved, at most
 * {@link sweepPerRun}, the oldest first; answers how many. Anyone on the
 * internet can register an app, so they would otherwise pile up. A week,
 * because an app remembers its registration and does not make another when
 * it is gone.
 *
 * An approval may commit while the first statement runs, unseen by it. Once
 * the app is locked no new one can (its foreign key waits for the lock), so
 * the second statement looks again and sees them all.
 */
export const sweepUnapprovedOAuthClients = sweepUnapprovedOAuthClientsWith(() => Effect.void).pipe(
  Effect.withSpan("sweepUnapprovedOAuthClients"),
);

/** For tests: an app's row, or `undefined`. */
export const readOAuthClientForTests = (clientId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  });

/** For tests: makes an app `hours` older, adding a bare one when there is none. */
export const ageOAuthClientForTests = (clientId: string, hours: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${oauthClients} as app (id, client_id, redirect_uris, created_at)
          values (gen_random_uuid()::text, ${clientId}, '{}', now() - make_interval(hours => ${hours}))
          on conflict (client_id) do update
            set created_at = app.created_at - make_interval(hours => ${hours})`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** For tests: what a person's approval leaves, of one kind. */
export const approveOAuthClientForTests = (
  clientId: string,
  userId: string,
  kind: "consent" | "refresh" | "access",
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const id = crypto.randomUUID();
    const now = new Date();
    const row = { id, clientId, userId, scopes: ["read"], createdAt: now };
    const token = { ...row, token: id, expiresAt: now };
    yield* (
      kind === "consent"
        ? drizzle.insert(oauthConsents).values({ ...row, updatedAt: now })
        : drizzle.insert(kind === "refresh" ? oauthRefreshTokens : oauthAccessTokens).values(token)
    ).pipe(Effect.mapError(toDatabaseError));
  });

/** For tests: what is stored of an app's tokens. */
export const readOAuthTokenHashesForTests = (clientId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* Effect.all([
      drizzle
        .select({ token: oauthRefreshTokens.token })
        .from(oauthRefreshTokens)
        .where(eq(oauthRefreshTokens.clientId, clientId)),
      drizzle
        .select({ token: oauthAccessTokens.token })
        .from(oauthAccessTokens)
        .where(eq(oauthAccessTokens.clientId, clientId)),
    ]).pipe(Effect.mapError(toDatabaseError));
    return rows.flat().map(({ token }) => token);
  });
