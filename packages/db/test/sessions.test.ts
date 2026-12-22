import { assert, describe, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createDoc,
  createWorkspace,
  Database,
  findExpiredSessionIdByToken,
  findSessionByToken,
  findSessionIdByTokenForUser,
  findWorkspaceAuthPolicyForUser,
  findWorkspaceMember,
  listActiveSessionIdsForUser,
  recordSessionDocConnection,
  sessionIdleTimeoutSeconds,
  sessionMaxLifetimeSeconds,
  setWorkspaceAuthPolicy,
  takeDocIdsForSessions,
} from "../src/index.ts";
import { sessions, users } from "../src/schema.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const insertSession = (input: {
  readonly userId: string;
  readonly token: string;
  readonly createdAt: Date;
  readonly updatedAt?: Date;
  readonly expiresAt: Date;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const id = `sess_${crypto.randomUUID()}`;
    yield* drizzle.insert(sessions).values({
      id,
      userId: input.userId,
      token: input.token,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt ?? input.createdAt,
      expiresAt: input.expiresAt,
    });
    return id;
  });

const readSessionExpiry = (sessionId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    return rows[0]?.expiresAt;
  });

describe("sessions", () => {
  it.live(
    "enforces idle timeout and caps sliding refresh at creation-time absolute max lifetime",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const userId = yield* insertUser("Session Tester");
          const now = Date.now();
          const bounds = {
            idleTimeoutSeconds: 60 * 60, // 1 hour idle
            maxLifetimeSeconds: 3 * 60 * 60, // 3 hours absolute max
            updateAgeSeconds: 60, // refresh when < 59 minutes left
          };

          // 1. Fresh session with 10 minutes left slides up to now + 1 hour (still below createdAt + 3h).
          const token1 = `tok_${crypto.randomUUID()}`;
          const session1Id = yield* insertSession({
            userId,
            token: token1,
            createdAt: new Date(now - 30 * 60 * 1000),
            expiresAt: new Date(now + 10 * 60 * 1000),
          });
          const found1 = yield* findSessionByToken(token1, { refresh: true, ...bounds });
          assert.isNotNull(found1);
          assert.strictEqual(found1.sessionId, session1Id);
          assert.isAbove(found1.expiresAt.getTime(), now + 50 * 60 * 1000);
          assert.isAtMost(found1.expiresAt.getTime(), now + 61 * 60 * 1000);

          // 2. Session created 2h50m ago with 5m left (recently active): sliding refresh is capped at createdAt + 3h (10m from now), NOT now + 1h.
          const created2 = new Date(now - 170 * 60 * 1000);
          const maxCap2 = created2.getTime() + bounds.maxLifetimeSeconds * 1000;
          const token2 = `tok_${crypto.randomUUID()}`;
          const session2Id = yield* insertSession({
            userId,
            token: token2,
            createdAt: created2,
            updatedAt: new Date(now - 10 * 60 * 1000),
            expiresAt: new Date(now + 5 * 60 * 1000),
          });
          const found2 = yield* findSessionByToken(token2, { refresh: true, ...bounds });
          assert.isNotNull(found2);
          assert.strictEqual(found2.sessionId, session2Id);
          assert.isAtMost(found2.expiresAt.getTime(), maxCap2 + 1000);
          const persisted2 = yield* readSessionExpiry(session2Id);
          assert.isDefined(persisted2);
          assert.isAtMost(persisted2.getTime(), maxCap2 + 1000);

          // 3. Session past its creation-time absolute max lifetime is rejected even if expires_at is in the future.
          const token3 = `tok_${crypto.randomUUID()}`;
          const session3Id = yield* insertSession({
            userId,
            token: token3,
            createdAt: new Date(now - 4 * 60 * 60 * 1000),
            updatedAt: new Date(now - 5 * 60 * 1000),
            expiresAt: new Date(now + 30 * 60 * 1000),
          });
          const found3 = yield* findSessionByToken(token3, { refresh: true, ...bounds });
          assert.isNull(found3);
          const expiredId = yield* findExpiredSessionIdByToken(token3, bounds);
          assert.strictEqual(expiredId, session3Id);

          // 4. Session past its idle timeout is rejected and detected by findExpiredSessionIdByToken.
          const token4 = `tok_${crypto.randomUUID()}`;
          const session4Id = yield* insertSession({
            userId,
            token: token4,
            createdAt: new Date(now - 2 * 60 * 60 * 1000),
            updatedAt: new Date(now - 70 * 60 * 1000),
            expiresAt: new Date(now + 30 * 60 * 1000),
          });
          const found4 = yield* findSessionByToken(token4, { refresh: true, ...bounds });
          assert.isNull(found4);
          assert.strictEqual(yield* findExpiredSessionIdByToken(token4, bounds), session4Id);

          // 5. dont_remember (refresh: false) does not extend expires_at.
          const token5 = `tok_${crypto.randomUUID()}`;
          const exp5 = new Date(now + 10 * 60 * 1000);
          const session5Id = yield* insertSession({
            userId,
            token: token5,
            createdAt: new Date(now - 30 * 60 * 1000),
            expiresAt: exp5,
          });
          const found5 = yield* findSessionByToken(token5, { refresh: false, ...bounds });
          assert.isNotNull(found5);
          assert.strictEqual(found5.expiresAt.getTime(), exp5.getTime());
          assert.strictEqual((yield* readSessionExpiry(session5Id))?.getTime(), exp5.getTime());

          // Sanity check defaults: idle <= maxLifetime
          assert.isAtMost(sessionIdleTimeoutSeconds, sessionMaxLifetimeSeconds);
        }),
      ),
    timeout,
  );

  it.live(
    "tracks active doc room connections per session and pops them on disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const userId = yield* insertUser("Doc Connection Tester");
          const ws = yield* createWorkspace({ userId, name: "Doc Conn WS" });
          const member = yield* findWorkspaceMember({ userId, workspaceId: ws.id });
          const doc1 = yield* createDoc(member, { title: "Doc 1" });
          const doc2 = yield* createDoc(member, { title: "Doc 2" });
          const now = Date.now();
          const tokenA = `tok_${crypto.randomUUID()}`;
          const tokenB = `tok_${crypto.randomUUID()}`;
          const sessionA = yield* insertSession({
            userId,
            token: tokenA,
            createdAt: new Date(now),
            expiresAt: new Date(now + 3600_000),
          });
          const sessionB = yield* insertSession({
            userId,
            token: tokenB,
            createdAt: new Date(now),
            expiresAt: new Date(now + 3600_000),
          });

          assert.strictEqual(yield* findSessionIdByTokenForUser(userId, tokenA), sessionA);
          const activeIds = yield* listActiveSessionIdsForUser(userId);
          assert.includeMembers([...activeIds], [sessionA, sessionB]);

          yield* recordSessionDocConnection(sessionA, doc1.id);
          yield* recordSessionDocConnection(sessionA, doc2.id);
          // Duplicate upsert is idempotent.
          yield* recordSessionDocConnection(sessionA, doc1.id);
          yield* recordSessionDocConnection(sessionB, doc2.id);

          const takenA = yield* takeDocIdsForSessions([sessionA]);
          assert.strictEqual(takenA.length, 2);
          assert.deepStrictEqual(
            takenA.map((row) => row.docId).toSorted(),
            [doc1.id, doc2.id].toSorted(),
          );
          // Second take returns empty.
          assert.deepStrictEqual(yield* takeDocIdsForSessions([sessionA]), []);

          // Session B's connection is still tracked independently.
          const takenB = yield* takeDocIdsForSessions([sessionB]);
          assert.deepStrictEqual(takenB, [{ sessionId: sessionB, docId: doc2.id }]);
        }),
      ),
    timeout,
  );

  it.live(
    "reads and updates workspace auth policies for enterprise enforcement",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const userId = yield* insertUser("Enterprise Tester");
          const ws = yield* createWorkspace({ userId, name: "Enterprise Co" });
          const initial = yield* findWorkspaceAuthPolicyForUser(userId);
          assert.strictEqual(initial.requireMfa, false);
          assert.strictEqual(initial.requireSso, false);
          assert.deepStrictEqual(initial.ssoProviderIds, []);

          yield* setWorkspaceAuthPolicy(ws.id, {
            requireMfa: true,
            requireSso: true,
            ssoProviderId: "okta-prod",
            ssoAllowedDomains: ["enterprise.example"],
          });

          const byMember = yield* findWorkspaceAuthPolicyForUser(userId);
          assert.strictEqual(byMember.requireMfa, true);
          assert.strictEqual(byMember.requireSso, true);
          assert.deepStrictEqual(byMember.ssoProviderIds, ["okta-prod"]);

          // Domain-matched lookup works even before userId membership exists.
          const byDomain = yield* findWorkspaceAuthPolicyForUser(null, "alice@enterprise.example");
          assert.strictEqual(byDomain.requireMfa, true);
          assert.strictEqual(byDomain.requireSso, true);
          assert.deepStrictEqual(byDomain.ssoProviderIds, ["okta-prod"]);

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, userId));
        }),
      ),
    timeout,
  );
});
