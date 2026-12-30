import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { sweepUnapprovedOAuthClients } from "../src/index.ts";
import {
  ageOAuthClientForTests,
  approveOAuthClientForTests,
  readOAuthClientForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const id = (what: string) => `${what}-${crypto.randomUUID()}`;

describe("sweepUnapprovedOAuthClients", () => {
  it.effect(
    "deletes day-old apps nobody approved, and no other",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const forgotten = id("forgotten");
          const recent = id("recent");
          yield* ageOAuthClientForTests(forgotten, 25);
          yield* ageOAuthClientForTests(recent, 23);
          const approved = yield* Effect.forEach(
            ["consent", "refresh", "access"] as const,
            (kind) =>
              Effect.gen(function* () {
                const clientId = id(kind);
                yield* ageOAuthClientForTests(clientId, 24 * 90);
                yield* approveOAuthClientForTests(clientId, ada, kind);
                return clientId;
              }),
          );

          assert.isAtLeast(yield* sweepUnapprovedOAuthClients, 1);

          assert.isUndefined(yield* readOAuthClientForTests(forgotten));
          for (const kept of [recent, ...approved]) {
            assert.isDefined(yield* readOAuthClientForTests(kept), kept);
          }
        }),
      ),
    timeout,
  );
});
