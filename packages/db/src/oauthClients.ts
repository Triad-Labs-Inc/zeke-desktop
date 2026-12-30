import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "./Database.ts";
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

/**
 * Deletes the registrations older than a day that nobody approved, at most
 * {@link sweepPerRun}, the oldest first; answers how many. Anyone on the
 * internet can register an app, so they would otherwise pile up. An app
 * deleted while someone still means to approve it registers again.
 */
export const sweepUnapprovedOAuthClients = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  const unapproved = sql.join(
    keepsClient.map(
      (table) =>
        sql`and not exists (select 1 from ${table} where ${table.clientId} = ${oauthClients.clientId})`,
    ),
    sql` `,
  );
  const [row] = yield* drizzle
    .execute<{ readonly removed: number }>(
      sql`with removed as (
          delete from ${oauthClients}
          where id in (
            select ${oauthClients.id} from ${oauthClients}
            where ${oauthClients.createdAt} < now() - interval '1 day' ${unapproved}
            order by ${oauthClients.createdAt}
            limit ${sweepPerRun}
            for update of ${oauthClients} skip locked
          )
          returning 1
        )
        select count(*)::int as removed from removed`,
      "objects",
    )
    .pipe(Effect.mapError(toDatabaseError));
  return row?.removed ?? 0;
}).pipe(Effect.withSpan("sweepUnapprovedOAuthClients"));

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
