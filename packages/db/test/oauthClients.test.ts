import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  Database,
  endAgentConnection,
  saveAgentConnection,
  sweepOAuthTokens,
  sweepUnapprovedOAuthClients,
} from "../src/index.ts";
import {
  addSpentOAuthTokenForTests,
  ageOAuthClientForTests,
  readOAuthClientForTests,
  readOAuthTokenHashesForTests,
} from "../src/testing.ts";
import { oauthClients } from "../src/schema.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const id = (what: string) => `${what}-${crypto.randomUUID()}`;
const everywhere = { workspaces: "all", canSend: false, canEdit: true } as const;

describe("sweepUnapprovedOAuthClients", () => {
  it.effect(
    "deletes week-old apps nobody approved, and no other, also once disconnected",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const [forgotten, recent, approved, ended] = [
            id("forgotten"),
            id("recent"),
            id("approved"),
            id("ended"),
          ];
          yield* ageOAuthClientForTests(forgotten, 24 * 7 + 1);
          yield* ageOAuthClientForTests(recent, 24 * 7 - 1);
          for (const clientId of [approved, ended]) {
            yield* ageOAuthClientForTests(clientId, 24 * 90);
          }
          yield* saveAgentConnection({ userId: ada, clientId: approved, choice: everywhere });
          const saved = yield* saveAgentConnection({
            userId: ada,
            clientId: ended,
            choice: everywhere,
          });
          yield* endAgentConnection(saved.connection);

          assert.isAtLeast(yield* sweepUnapprovedOAuthClients, 1);

          assert.isUndefined(yield* readOAuthClientForTests(forgotten));
          for (const kept of [recent, approved, ended]) {
            assert.isDefined(yield* readOAuthClientForTests(kept), kept);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "leaves an app whose approval another connection is writing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const drizzle = drizzleOf(yield* Database);
          const clientId = id("approving");
          yield* ageOAuthClientForTests(clientId, 24 * 90);
          const written = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const approving = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(oauthClients)
                .set({ approvedAt: sql`now()` })
                .where(eq(oauthClients.clientId, clientId))
                .pipe(Effect.mapError(toDatabaseError));
              yield* Deferred.succeed(written, undefined);
              yield* Deferred.await(release);
            }),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(written);
          yield* sweepUnapprovedOAuthClients;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(approving);
          assert.isDefined(yield* readOAuthClientForTests(clientId));
        }),
      ),
    timeout,
  );
});

describe("sweepOAuthTokens", () => {
  it.effect(
    "deletes expired tokens, and renewed ones after a week",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const userId = yield* insertUser("Ada");
          const clientId = id("app");
          yield* ageOAuthClientForTests(clientId, 1);
          const { connection } = yield* saveAgentConnection({
            userId,
            clientId,
            choice: everywhere,
          });
          const add = (kind: "access" | "refresh" | "renewed", hours: number) =>
            addSpentOAuthTokenForTests({
              connectionId: connection.id,
              userId,
              clientId,
              kind,
              hours,
            });
          yield* add("access", 1);
          yield* add("refresh", 1);
          yield* add("renewed", 24 * 8);
          const kept = [yield* add("access", -1), yield* add("refresh", -1)];
          kept.push(yield* add("renewed", 24 * 6));

          assert.isAtLeast(yield* sweepOAuthTokens, 3);

          assert.sameMembers([...(yield* readOAuthTokenHashesForTests(clientId))], kept);
        }),
      ),
    timeout,
  );
});
