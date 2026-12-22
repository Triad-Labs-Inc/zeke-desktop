import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { sessionDocConnections, sessions, users, workspaceMembers, workspaces } from "./schema.ts";

/**
 * Direct session verification over `@zeke/db`'s shared Postgres pool.
 *
 * Non-`/api/auth/*` routes verify the signed cookie or bearer token without
 * instantiating Better Auth or opening a second `pg` pool per request:
 * Better Auth stays responsible for sign-in, OAuth/SSO callbacks, MFA, code
 * exchange, session listing/revocation, and sign-out, while every
 * authenticated API request reads the same `sessions` and `users` rows on the
 * request's single pool.
 *
 * Nothing here logs a token or user details: any query failure becomes a
 * {@link DatabaseError}, whose cause the server never logs.
 */

/** Default sliding idle timeout (7 days), refresh age (1 day), and absolute creation cap (30 days). */
export const sessionIdleTimeoutSeconds = 60 * 60 * 24 * 7;
export const sessionExpiresInSeconds = sessionIdleTimeoutSeconds;
export const sessionUpdateAgeSeconds = 60 * 60 * 24;
export const sessionMaxLifetimeSeconds = 60 * 60 * 24 * 30;

/** Configurable session lifetime bounds enforced on every verification and refresh. */
export interface SessionBounds {
  readonly idleTimeoutSeconds?: number;
  readonly maxLifetimeSeconds?: number;
  readonly updateAgeSeconds?: number;
}

const resolveSessionBounds = (bounds?: SessionBounds) => {
  const maxLifetimeSeconds =
    bounds?.maxLifetimeSeconds !== undefined &&
    Number.isFinite(bounds.maxLifetimeSeconds) &&
    bounds.maxLifetimeSeconds > 0
      ? Math.floor(bounds.maxLifetimeSeconds)
      : sessionMaxLifetimeSeconds;
  const requestedIdle =
    bounds?.idleTimeoutSeconds !== undefined &&
    Number.isFinite(bounds.idleTimeoutSeconds) &&
    bounds.idleTimeoutSeconds > 0
      ? Math.floor(bounds.idleTimeoutSeconds)
      : sessionIdleTimeoutSeconds;
  const idleTimeoutSeconds = Math.min(requestedIdle, maxLifetimeSeconds);
  const updateAgeSeconds =
    bounds?.updateAgeSeconds !== undefined &&
    Number.isFinite(bounds.updateAgeSeconds) &&
    bounds.updateAgeSeconds >= 0
      ? Math.floor(bounds.updateAgeSeconds)
      : sessionUpdateAgeSeconds;
  const refreshRemainingSeconds = Math.max(0, idleTimeoutSeconds - updateAgeSeconds);
  return { idleTimeoutSeconds, maxLifetimeSeconds, updateAgeSeconds, refreshRemainingSeconds };
};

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

/** Combined enterprise authentication policy across a user's workspaces and email domain. */
export interface WorkspaceAuthPolicy {
  readonly requireMfa: boolean;
  readonly requireSso: boolean;
  readonly ssoProviderIds: ReadonlyArray<string>;
}

/**
 * Looks up `token` in `sessions` joined to `users`, enforcing both the idle
 * timeout (`updatedAt + idleTimeoutSeconds > now()`) and the absolute maximum
 * lifetime from creation (`createdAt + maxLifetimeSeconds > now()`).
 *
 * When the session has crossed the sliding refresh threshold (`updateAge`) and
 * `options.refresh !== false`, extends `expiresAt` to
 * `LEAST(now() + idleTimeoutSeconds, createdAt + maxLifetimeSeconds)` so
 * sliding refreshes never exceed the absolute creation cap.
 *
 * Answers `null` when the token is missing, expired (by `expiresAt`, idle
 * timeout, or absolute lifetime), contains a NUL byte (which Postgres `text`
 * refuses), or vanished before a refresh write.
 */
export const findSessionByToken = (
  token: string,
  options?: { readonly refresh?: boolean } & SessionBounds,
): Effect.Effect<VerifiedSession | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (token.length === 0 || token.includes("\u0000")) {
      return null;
    }
    const { idleTimeoutSeconds, maxLifetimeSeconds, refreshRemainingSeconds } =
      resolveSessionBounds(options);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        sessionId: sessions.id,
        expiresAt: sessions.expiresAt,
        createdAt: sessions.createdAt,
        needsRefresh: sql<boolean>`${sessions.expiresAt} <= now() + make_interval(secs => ${refreshRemainingSeconds})`,
        userId: users.id,
        userName: users.name,
        userEmail: users.email,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(
        and(
          eq(sessions.token, token),
          sql`${sessions.expiresAt} > now()`,
          sql`${sessions.createdAt} + make_interval(secs => ${maxLifetimeSeconds}) > now()`,
          sql`${sessions.updatedAt} + make_interval(secs => ${idleTimeoutSeconds}) > now()`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return null;
    }
    const absoluteCap = new Date(row.createdAt.getTime() + maxLifetimeSeconds * 1000);
    let expiresAt = row.expiresAt.getTime() > absoluteCap.getTime() ? absoluteCap : row.expiresAt;
    if (options?.refresh !== false && row.needsRefresh) {
      const [updated] = yield* drizzle
        .update(sessions)
        .set({
          expiresAt: sql`LEAST(now() + make_interval(secs => ${idleTimeoutSeconds}), ${sessions.createdAt} + make_interval(secs => ${maxLifetimeSeconds}))`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(sessions.id, row.sessionId),
            sql`${sessions.expiresAt} > now()`,
            sql`${sessions.createdAt} + make_interval(secs => ${maxLifetimeSeconds}) > now()`,
            sql`${sessions.updatedAt} + make_interval(secs => ${idleTimeoutSeconds}) > now()`,
          ),
        )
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

/**
 * If `token` matches a session row that has expired (past `expiresAt`, idle
 * timeout, or absolute creation cap), returns its `sessionId` so the server
 * can notify any open `DocRoom` WebSockets immediately.
 */
export const findExpiredSessionIdByToken = (
  token: string,
  bounds?: SessionBounds,
): Effect.Effect<string | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (token.length === 0 || token.includes("\u0000")) {
      return null;
    }
    const { idleTimeoutSeconds, maxLifetimeSeconds } = resolveSessionBounds(bounds);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ sessionId: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.token, token),
          or(
            sql`${sessions.expiresAt} <= now()`,
            sql`${sessions.createdAt} + make_interval(secs => ${maxLifetimeSeconds}) <= now()`,
            sql`${sessions.updatedAt} + make_interval(secs => ${idleTimeoutSeconds}) <= now()`,
          ),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.sessionId ?? null;
  }).pipe(Effect.withSpan("findExpiredSessionIdByToken"));

/** Resolves a session's id by token only if it belongs to `userId`. */
export const findSessionIdByTokenForUser = (
  userId: string,
  token: string,
): Effect.Effect<string | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (token.length === 0 || token.includes("\u0000")) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ sessionId: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.token, token)))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.sessionId ?? null;
  }).pipe(Effect.withSpan("findSessionIdByTokenForUser"));

/** Lists all session ids currently stored for `userId`. */
export const listActiveSessionIdsForUser = (
  userId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ sessionId: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.sessionId);
  }).pipe(Effect.withSpan("listActiveSessionIdsForUser"));

/**
 * Records that `sessionId` opened a live `DocRoom` WebSocket on `docId`.
 * Idempotent upsert so reconnects refresh `connectedAt`.
 */
export const recordSessionDocConnection = (
  sessionId: string,
  docId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(sessionDocConnections)
      .values({ sessionId, docId })
      .onConflictDoUpdate({
        target: [sessionDocConnections.sessionId, sessionDocConnections.docId],
        set: { connectedAt: sql`now()` },
      })
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("recordSessionDocConnection"));

/**
 * Reads and removes all tracked `docId`s for `sessionIds` so the server can
 * notify every affected `DocRoom` to disconnect those sessions immediately.
 */
export const takeDocIdsForSessions = (
  sessionIds: ReadonlyArray<string>,
  options?: { readonly peek?: boolean },
): Effect.Effect<
  ReadonlyArray<{ readonly sessionId: string; readonly docId: string }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (sessionIds.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    if (options?.peek === true) {
      return yield* drizzle
        .select({
          sessionId: sessionDocConnections.sessionId,
          docId: sessionDocConnections.docId,
        })
        .from(sessionDocConnections)
        .where(inArray(sessionDocConnections.sessionId, sessionIds))
        .pipe(Effect.mapError(toDatabaseError));
    }
    return yield* drizzle
      .delete(sessionDocConnections)
      .where(inArray(sessionDocConnections.sessionId, sessionIds))
      .returning({
        sessionId: sessionDocConnections.sessionId,
        docId: sessionDocConnections.docId,
      })
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("takeDocIdsForSessions"));

/**
 * Evaluates the strictest authentication policy across every workspace the
 * user belongs to and any workspace claiming the user's email domain for SSO.
 */
export const findWorkspaceAuthPolicyForUser = (
  userId: string | null,
  email?: string | null,
): Effect.Effect<WorkspaceAuthPolicy, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const domain =
      typeof email === "string" && email.includes("@")
        ? email
            .slice(email.lastIndexOf("@") + 1)
            .trim()
            .toLowerCase()
        : null;

    const memberPolicies =
      userId === null
        ? []
        : yield* drizzle
            .select({
              requireMfa: workspaces.requireMfa,
              requireSso: workspaces.requireSso,
              ssoProviderId: workspaces.ssoProviderId,
            })
            .from(workspaceMembers)
            .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
            .where(eq(workspaceMembers.userId, userId))
            .pipe(Effect.mapError(toDatabaseError));

    const domainPolicies =
      domain === null || domain.length === 0
        ? []
        : yield* drizzle
            .select({
              requireMfa: workspaces.requireMfa,
              requireSso: workspaces.requireSso,
              ssoProviderId: workspaces.ssoProviderId,
            })
            .from(workspaces)
            .where(sql`${workspaces.ssoAllowedDomains} @> ${JSON.stringify([domain])}::jsonb`)
            .pipe(Effect.mapError(toDatabaseError));

    let requireMfa = false;
    let requireSso = false;
    const providerIds = new Set<string>();
    for (const row of [...memberPolicies, ...domainPolicies]) {
      if (row.requireMfa) {
        requireMfa = true;
      }
      if (row.requireSso) {
        requireSso = true;
      }
      if (row.ssoProviderId !== null && row.ssoProviderId.length > 0) {
        providerIds.add(row.ssoProviderId);
      }
    }
    return {
      requireMfa,
      requireSso,
      ssoProviderIds: [...providerIds],
    };
  }).pipe(Effect.withSpan("findWorkspaceAuthPolicyForUser"));

/** Updates a workspace's enterprise auth enforcement policy (MFA / SSO). */
export const setWorkspaceAuthPolicy = (
  workspaceId: string,
  policy: {
    readonly requireMfa?: boolean;
    readonly requireSso?: boolean;
    readonly ssoProviderId?: string | null;
    readonly ssoAllowedDomains?: ReadonlyArray<string> | null;
  },
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const normalizedDomains =
      policy.ssoAllowedDomains === undefined
        ? undefined
        : policy.ssoAllowedDomains === null
          ? null
          : [
              ...new Set(
                policy.ssoAllowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean),
              ),
            ];
    yield* drizzle
      .update(workspaces)
      .set({
        ...(policy.requireMfa === undefined ? {} : { requireMfa: policy.requireMfa }),
        ...(policy.requireSso === undefined ? {} : { requireSso: policy.requireSso }),
        ...(policy.ssoProviderId === undefined ? {} : { ssoProviderId: policy.ssoProviderId }),
        ...(normalizedDomains === undefined ? {} : { ssoAllowedDomains: normalizedDomains }),
      })
      .where(eq(workspaces.id, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("setWorkspaceAuthPolicy"));
