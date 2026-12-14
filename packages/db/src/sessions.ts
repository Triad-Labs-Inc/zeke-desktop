import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { sessions, users } from "./schema.ts";

/**
 * Direct session verification over `@zeke/db`'s shared Postgres pool.
 *
 * Non-`/api/auth/*` routes verify the signed cookie or bearer token without
 * instantiating Better Auth or opening a second `pg` pool per request:
 * Better Auth stays responsible for sign-in, OAuth callbacks, code exchange,
 * and sign-out, while every authenticated API request reads the same
 * `sessions` and `users` rows on the request's single pool.
 *
 * Nothing here logs a token or user details: any query failure becomes a
 * {@link DatabaseError}, whose cause the server never logs.
 */

/** Better Auth's default session lifetime (7 days) and refresh age (1 day). */
export const sessionExpiresInSeconds = 60 * 60 * 24 * 7;
export const sessionUpdateAgeSeconds = 60 * 60 * 24;
const sessionRefreshRemainingSeconds = sessionExpiresInSeconds - sessionUpdateAgeSeconds;

/** A valid, unexpired session and its user. */
export interface VerifiedSession {
  readonly user: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
  };
  readonly sessionId: string;
  readonly expiresAt: Date;
}

/**
 * Looks up `token` in `sessions` joined to `users` and extends its expiry when
 * it has crossed Better Auth's sliding refresh threshold (`updateAge` = 1 day
 * of its 7-day lifetime), unless `options.refresh` is `false` (for example
 * when the `dont_remember` cookie is set).
 *
 * Answers `null` when the token is missing, expired, contains a NUL byte
 * (which Postgres `text` refuses), or vanished before a refresh write.
 */
export const findSessionByToken = (
  token: string,
  options?: { readonly refresh?: boolean },
): Effect.Effect<VerifiedSession | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (token.length === 0 || token.includes("\u0000")) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        sessionId: sessions.id,
        expiresAt: sessions.expiresAt,
        needsRefresh: sql<boolean>`${sessions.expiresAt} <= now() + make_interval(secs => ${sessionRefreshRemainingSeconds})`,
        userId: users.id,
        userName: users.name,
        userEmail: users.email,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.token, token), sql`${sessions.expiresAt} > now()`))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return null;
    }
    let expiresAt = row.expiresAt;
    if (options?.refresh !== false && row.needsRefresh) {
      const [updated] = yield* drizzle
        .update(sessions)
        .set({
          expiresAt: sql`now() + make_interval(secs => ${sessionExpiresInSeconds})`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(sessions.id, row.sessionId), sql`${sessions.expiresAt} > now()`))
        .returning({ expiresAt: sessions.expiresAt })
        .pipe(Effect.mapError(toDatabaseError));
      if (updated === undefined) {
        // Signed out or expired concurrently while refreshing.
        return null;
      }
      expiresAt = updated.expiresAt;
    }
    return {
      user: {
        id: row.userId,
        name: row.userName,
        email: row.userEmail,
      },
      sessionId: row.sessionId,
      expiresAt,
    };
  }).pipe(Effect.withSpan("findSessionByToken"));
