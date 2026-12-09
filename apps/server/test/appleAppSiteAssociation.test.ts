import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Option, Schema } from "effect";
import {
  AppleAppSiteAssociation,
  appleAppSiteAssociationPath,
  appleTeamIdConfigName,
  appleTeamIdOf,
  readAppleAppSiteAssociation,
} from "../src/appleAppSiteAssociation.ts";
import { fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";

/** A made-up team ID: ten upper-case letters or digits. */
const teamId = "A1B2C3D4E5";

// As Alchemy reads the shell: an empty value counts as set.
const readWith = (env: Record<string, string>) =>
  readAppleAppSiteAssociation.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
    ),
  );

const AssociationFile = Schema.Struct({
  applinks: Schema.Struct({
    details: Schema.Array(
      Schema.Struct({
        appIDs: Schema.Array(Schema.String),
        components: Schema.Array(Schema.Struct({ "/": Schema.String })),
      }),
    ),
  }),
});

describe("APPLE_TEAM_ID", () => {
  it.effect("leaves the file off when unset or blank", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* readWith({})));
      assert.isTrue(Option.isNone(yield* readWith({ [appleTeamIdConfigName]: "" })));
      assert.isTrue(Option.isNone(yield* readWith({ [appleTeamIdConfigName]: "   " })));
    }),
  );

  it.effect("reads a team ID, trimmed", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* readWith({ [appleTeamIdConfigName]: teamId }),
        Option.some(teamId),
      );
      assert.deepStrictEqual(
        yield* appleTeamIdOf(Option.some(` ${teamId}\n`)),
        Option.some(teamId),
      );
    }),
  );

  it.effect("stops the start for a value that is not a team ID, without logging it", () =>
    Effect.gen(function* () {
      for (const value of [
        "a1b2c3d4e5",
        "A1B2C3D4E",
        "A1B2C3D4E5F",
        "A1B2C3-4E5",
        "A1B2C3D4E5.so.zeke.mobile",
      ]) {
        const exit = yield* Effect.exit(readWith({ [appleTeamIdConfigName]: value }));
        assert.isTrue(Exit.isFailure(exit), value);
        assert.notInclude(String(exit), value);
      }
    }),
  );
});

describe("GET /.well-known/apple-app-site-association", () => {
  it.effect("is the plain 404 on a server without a team ID", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeSignedInAuth);
      const response = yield* fetch(appleAppSiteAssociationPath);
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("names the mobile app of the team, for invites and message links", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeSignedInAuth, {
        appleAppSiteAssociation: AppleAppSiteAssociation.of(Option.some(teamId)),
      });
      const response = yield* fetch(appleAppSiteAssociationPath);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.strictEqual(response.headers.get("cache-control"), "public, max-age=3600");
      assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
      const body = yield* Schema.decodeEffect(Schema.fromJsonString(AssociationFile))(
        yield* Effect.promise(() => response.text()),
      );
      assert.deepStrictEqual(body, {
        applinks: {
          details: [
            {
              appIDs: [`${teamId}.so.zeke.mobile`],
              components: [
                { "/": "/invite" },
                { "/": "/invite/*" },
                { "/": "/workspaces/*/channels/*/messages/*" },
              ],
            },
          ],
        },
      });

      const post = yield* fetch(appleAppSiteAssociationPath, { method: "POST" });
      assert.strictEqual(post.status, 404);
    }),
  );
});
