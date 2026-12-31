import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { oauthAccessTokens, oauthClients, oauthRefreshTokens } from "./schema.ts";

/**
 * The hourly sweeps of what Better Auth writes for connected agents and
 * never deletes: apps nobody approved (`oauth_clients`) and tokens that no
 * longer work.
 */

/** How many rows of each kind one sweep deletes at most. */
const sweepPerRun = 5_000;

/**
 * Deletes the registrations older than a week that nobody ever approved, at
 * most {@link sweepPerRun}, the oldest first; answers how many. Anyone on
 * the internet can register an app, so they would otherwise pile up. A week,
 * because an app remembers its registration and does not make another when
 * it is gone.
 *
 * An approval at the same moment is safe because it marks the app's own row
 * (`approved_at`): Postgres checks that again when it locks the row.
 */
export const sweepUnapprovedOAuthClients = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  const unapproved = drizzle
    .select({ id: oauthClients.id })
    .from(oauthClients)
    .where(
      and(
        sql`${oauthClients.approvedAt} is null`,
        sql`${oauthClients.createdAt} < now() - interval '7 days'`,
      ),
    )
    .orderBy(oauthClients.createdAt)
    .limit(sweepPerRun)
    .for("update", { skipLocked: true });
  const removed = yield* drizzle
    .delete(oauthClients)
    .where(inArray(oauthClients.id, unapproved))
    .returning({ id: oauthClients.id })
    .pipe(Effect.mapError(toDatabaseError));
  return removed.length;
}).pipe(Effect.withSpan("sweepUnapprovedOAuthClients"));

/**
 * Deletes expired tokens, at most {@link sweepPerRun} of each kind; answers
 * how many. A renewed refresh token stays a week: while it is known, using
 * it again is seen as theft and ends the app's tokens. Its access token,
 * which goes with it, has expired long before.
 */
export const sweepOAuthTokens = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  const expiredAccess = drizzle
    .select({ id: oauthAccessTokens.id })
    .from(oauthAccessTokens)
    .where(lt(oauthAccessTokens.expiresAt, sql`now()`))
    .orderBy(oauthAccessTokens.expiresAt)
    .limit(sweepPerRun)
    .for("update", { skipLocked: true });
  const access = yield* drizzle
    .delete(oauthAccessTokens)
    .where(inArray(oauthAccessTokens.id, expiredAccess))
    .returning({ id: oauthAccessTokens.id })
    .pipe(Effect.mapError(toDatabaseError));
  const spentRefresh = drizzle
    .select({ id: oauthRefreshTokens.id })
    .from(oauthRefreshTokens)
    .where(
      or(
        lt(oauthRefreshTokens.expiresAt, sql`now()`),
        lt(oauthRefreshTokens.revoked, sql`now() - interval '7 days'`),
      ),
    )
    .limit(sweepPerRun)
    .for("update", { skipLocked: true });
  const refresh = yield* drizzle
    .delete(oauthRefreshTokens)
    .where(inArray(oauthRefreshTokens.id, spentRefresh))
    .returning({ id: oauthRefreshTokens.id })
    .pipe(Effect.mapError(toDatabaseError));
  return access.length + refresh.length;
}).pipe(Effect.withSpan("sweepOAuthTokens"));

/** What a person is told about an app, before they approve it. */
export interface OAuthClientRow {
  readonly clientId: string;
  readonly clientDiscoveryId: string | null;
  readonly name: string | null;
  readonly redirectUris: ReadonlyArray<string>;
}

/** An app that registered or published its identity, or `undefined`. */
export const findOAuthClient = (
  clientId: string,
): Effect.Effect<OAuthClientRow | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        clientId: oauthClients.clientId,
        clientDiscoveryId: oauthClients.clientDiscoveryId,
        name: oauthClients.name,
        redirectUris: oauthClients.redirectUris,
      })
      .from(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("findOAuthClient"));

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

/** For tests: a connection's token of one kind, that expires, or was renewed, `hours` ago. */
export const addSpentOAuthTokenForTests = (input: {
  readonly connectionId: string;
  readonly userId: string;
  readonly clientId: string;
  readonly kind: "access" | "refresh" | "renewed";
  readonly hours: number;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const { connectionId: referenceId, userId, clientId, kind } = input;
    const token = crypto.randomUUID();
    const ago = sql`now() - make_interval(hours => ${input.hours})`;
    const row = {
      id: token,
      token,
      clientId,
      userId,
      referenceId,
      resources: ["https://zeke.test/mcp"],
      scopes: ["read"],
      createdAt: ago,
    };
    yield* (
      kind === "access"
        ? drizzle.insert(oauthAccessTokens).values({ ...row, expiresAt: ago })
        : kind === "refresh"
          ? drizzle.insert(oauthRefreshTokens).values({ ...row, expiresAt: ago })
          : drizzle.insert(oauthRefreshTokens).values({
              ...row,
              expiresAt: sql`now() + interval '1 day'`,
              revoked: ago,
              rotatedAt: ago,
            })
    ).pipe(Effect.mapError(toDatabaseError));
    return token;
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
