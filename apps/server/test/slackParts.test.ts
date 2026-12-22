import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Option, Redacted, Schema } from "effect";
import { readFileSync } from "node:fs";
import { retryAfterSecondsOf } from "../src/otherSiteFetch.ts";
import {
  callSlack,
  makeSlackApi,
  SlackFileRefused,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "../src/slack/slackApi.ts";
import {
  grantsDmReadMarks,
  grantsDmSync,
  slackDmReadScopes,
  slackDmWriteScopes,
} from "@zeke/shared/slackDms";
import {
  grantsReadMarks,
  slackAuthorizeUrl,
  slackBotEvents,
  slackBotInviteScopes,
  slackBotScopes,
  slackBotScopesToAsk,
  slackEmojiScopes,
  slackReadMarkScopes,
  slackRequiredUserScopes,
  slackSharedChannelBotScopes,
  slackUserScopesToAsk,
} from "../src/slack/slackOAuth.ts";
import { asksDmScopes } from "../src/slack/slackDmSync.ts";
import { SlackMessage, slackFilesOf } from "../src/slack/slackInbound.ts";
import { slackEventDedupeKey, slackUserEvents } from "../src/slack/slackRoutes.ts";
import { isZekeSyncPost, senderOf } from "../src/slack/zekeSyncPosts.ts";
import { askReadMarksOf, botOnOf, slackSetUpOf } from "../src/slack/slackSetUp.ts";
import { isSlackSigned, slackSignatureOf } from "../src/slack/slackSignature.ts";
import {
  decryptToken,
  encryptToken,
  importTokenKey,
  importTokenKeyring,
  readTokenKeyBytes,
  readTokenKeyringBytes,
  SlackTokenKeyInvalid,
  SlackTokenUnreadable,
  tokenAdditionalData,
} from "../src/slack/slackTokens.ts";
import {
  reencryptSlackTokens,
  type SlackTokenReencryptionStore,
} from "../src/slack/slackTokenReencryption.ts";
import { makeSlackTokenVault } from "../src/slack/slackTokenVault.ts";
import type {
  EncryptedSlackToken,
  SlackAccountTokenRow,
  SlackOAuthAttemptTokenRow,
  SlackTokenToRevokeRow,
  SlackWorkspaceBotTokenRow,
} from "@zeke/db";
import { fakeSlackApp, makeFakeSlack } from "./fakeSlack.ts";

/** The parts of the Slack bridge that need no database. */

const owner = { workspaceId: "00000000-0000-4000-8000-000000000001", userId: "user-ada" };

describe("token encryption", () => {
  it.effect("round-trips, with a fresh IV each time", () =>
    Effect.gen(function* () {
      const key = yield* Effect.promise(() => importTokenKey(new Uint8Array(32).fill(7)));
      const first = yield* encryptToken(key, "a-made-up-user-token", owner);
      const second = yield* encryptToken(key, "a-made-up-user-token", owner);
      assert.notDeepEqual([...first.iv], [...second.iv]);
      assert.notInclude(new TextDecoder().decode(first.ciphertext), "made-up");
      assert.strictEqual(yield* decryptToken(key, first, owner), "a-made-up-user-token");
    }),
  );

  it.effect("fails for another row, another key, another key version or damaged bytes", () =>
    Effect.gen(function* () {
      const key = yield* Effect.promise(() => importTokenKey(new Uint8Array(32).fill(7)));
      const other = yield* Effect.promise(() => importTokenKey(new Uint8Array(32).fill(8)));
      const stored = yield* encryptToken(key, "a-made-up-user-token", owner);
      const damaged = new Uint8Array(stored.ciphertext);
      damaged[0] = (damaged[0] ?? 0) ^ 1;
      for (const attempt of [
        decryptToken(key, stored, { ...owner, userId: "user-grace" }),
        decryptToken(key, stored, {
          ...owner,
          workspaceId: "00000000-0000-4000-8000-000000000002",
        }),
        decryptToken(other, stored, owner),
        decryptToken(key, { ...stored, keyVersion: 2 }, owner),
        decryptToken(key, { ...stored, ciphertext: damaged }, owner),
      ]) {
        assert.instanceOf(yield* Effect.flip(attempt), SlackTokenUnreadable);
      }
    }),
  );

  it.effect("binds a bot token to the workspace and the Slack team, never to a person's row", () =>
    Effect.gen(function* () {
      const key = yield* Effect.promise(() => importTokenKey(new Uint8Array(32).fill(7)));
      const bot = { kind: "bot", workspaceId: owner.workspaceId, slackTeamId: "T0TEST" } as const;
      const stored = yield* encryptToken(key, "a-made-up-bot-token", bot);
      assert.strictEqual(yield* decryptToken(key, stored, bot), "a-made-up-bot-token");
      assert.strictEqual(
        new TextDecoder().decode(tokenAdditionalData(bot)),
        `slack-bot-token:v1:${owner.workspaceId}:T0TEST`,
      );
      for (const attempt of [
        decryptToken(key, stored, { ...bot, slackTeamId: "T0OTHER" }),
        decryptToken(key, stored, {
          ...bot,
          workspaceId: "00000000-0000-4000-8000-000000000002",
        }),
        // A person whose id is the team's reads it as a user token: refused.
        decryptToken(key, stored, { workspaceId: owner.workspaceId, userId: "T0TEST" }),
      ]) {
        assert.instanceOf(yield* Effect.flip(attempt), SlackTokenUnreadable);
      }
      const userStored = yield* encryptToken(key, "a-made-up-user-token", {
        workspaceId: owner.workspaceId,
        userId: "T0TEST",
      });
      assert.instanceOf(
        yield* Effect.flip(decryptToken(key, userStored, bot)),
        SlackTokenUnreadable,
      );
    }),
  );

  it.effect(
    "reads the key as base64 or 64 hex characters, and refuses any other length without quoting it",
    () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* readTokenKeyBytes(fakeSlackApp.tokenKey)).length, 32);
        assert.strictEqual((yield* readTokenKeyBytes("ab".repeat(32))).length, 32);
        assert.strictEqual((yield* readTokenKeyBytes(`  ${"Kioq".repeat(10)}Kio=\n`)).length, 32);
        for (const bad of ["short-secret-value", "QUJD", "ab".repeat(31), "Kioq".repeat(12)]) {
          const refused = yield* Effect.flip(readTokenKeyBytes(bad));
          assert.instanceOf(refused, SlackTokenKeyInvalid);
          assert.notInclude(refused.message, bad);
        }
      }),
  );

  it.effect(
    "encrypts with the active keyring version, decrypts older versions, and rejects unknown versions",
    () =>
      Effect.gen(function* () {
        const key1Bytes = new Uint8Array(32).fill(7);
        const key2Bytes = new Uint8Array(32).fill(9);
        const key1 = yield* Effect.promise(() => importTokenKey(key1Bytes));
        const v1Stored = yield* encryptToken(key1, "legacy-user-token", owner);
        assert.strictEqual(v1Stored.keyVersion, 1);

        const keyring = yield* Effect.promise(() =>
          importTokenKeyring({
            activeVersion: 2,
            keys: new Map([
              [1, key1Bytes],
              [2, key2Bytes],
            ]),
          }),
        );

        assert.strictEqual(yield* decryptToken(keyring, v1Stored, owner), "legacy-user-token");

        const v2Stored = yield* encryptToken(keyring, "fresh-user-token", owner);
        assert.strictEqual(v2Stored.keyVersion, 2);
        assert.strictEqual(yield* decryptToken(keyring, v2Stored, owner), "fresh-user-token");

        const unknownVersion = yield* Effect.flip(
          decryptToken(keyring, { ...v2Stored, keyVersion: 3 }, owner),
        );
        assert.instanceOf(unknownVersion, SlackTokenUnreadable);
      }),
  );

  it.effect(
    "parses SLACK_TOKEN_ENCRYPTION_KEYS (JSON and version=key) and rejects invalid configs without quoting secrets",
    () =>
      Effect.gen(function* () {
        const key1Hex = "11".repeat(32);
        const key2Hex = "22".repeat(32);

        const fromJson = yield* readTokenKeyringBytes({
          legacyKey: Option.none(),
          keys: Option.some(JSON.stringify({ "1": key1Hex, "2": key2Hex })),
          activeVersion: Option.some("2"),
        });
        assert.strictEqual(fromJson.activeVersion, 2);
        assert.strictEqual(fromJson.keys.size, 2);

        const fromPairs = yield* readTokenKeyringBytes({
          legacyKey: Option.none(),
          keys: Option.some(`1=${fakeSlackApp.tokenKey}, 2=${key2Hex}`),
          activeVersion: Option.some("2"),
        });
        assert.strictEqual(fromPairs.activeVersion, 2);
        assert.strictEqual(fromPairs.keys.size, 2);

        const fallback = yield* readTokenKeyringBytes({
          legacyKey: Option.some(fakeSlackApp.tokenKey),
          keys: Option.none(),
          activeVersion: Option.none(),
        });
        assert.strictEqual(fallback.activeVersion, 1);
        assert.strictEqual(fallback.keys.size, 1);

        const missingActive = yield* Effect.flip(
          readTokenKeyringBytes({
            legacyKey: Option.none(),
            keys: Option.some(JSON.stringify({ "1": key1Hex, "2": key2Hex })),
            activeVersion: Option.none(),
          }),
        );
        assert.instanceOf(missingActive, SlackTokenKeyInvalid);
        assert.include(missingActive.message, "SLACK_TOKEN_ENCRYPTION_KEY_VERSION");

        const unknownActive = yield* Effect.flip(
          readTokenKeyringBytes({
            legacyKey: Option.none(),
            keys: Option.some(JSON.stringify({ "1": key1Hex })),
            activeVersion: Option.some("2"),
          }),
        );
        assert.instanceOf(unknownActive, SlackTokenKeyInvalid);

        const badSecret = "totally-not-a-32-byte-secret-value";
        const invalidKey = yield* Effect.flip(
          readTokenKeyringBytes({
            legacyKey: Option.none(),
            keys: Option.some(JSON.stringify({ "1": badSecret })),
            activeVersion: Option.some("1"),
          }),
        );
        assert.instanceOf(invalidKey, SlackTokenKeyInvalid);
        assert.notInclude(invalidKey.message, badSecret);
      }),
  );
});

const some = (value: string) => Option.some(Redacted.make(value));

describe("the Slack secrets at start-up", () => {
  it.effect("none set: Slack is simply off", () =>
    Effect.gen(function* () {
      assert.isUndefined(
        yield* slackSetUpOf([Option.none(), Option.none(), Option.none(), Option.none()]),
      );
    }),
  );

  it.effect("all four: Slack is on", () =>
    Effect.gen(function* () {
      const setUp = yield* slackSetUpOf([
        some(fakeSlackApp.clientId),
        some(fakeSlackApp.clientSecret),
        some(fakeSlackApp.signingSecret),
        some(fakeSlackApp.tokenKey),
      ]);
      assert.strictEqual(setUp?.tokenKeyBytes.length, 32);
      assert.strictEqual(setUp?.tokenKeyVersion, 1);
      assert.strictEqual(setUp?.tokenKeys?.size, 1);
    }),
  );

  it.effect("loads a versioned keyring from SLACK_TOKEN_ENCRYPTION_KEYS", () =>
    Effect.gen(function* () {
      const key1Hex = "aa".repeat(32);
      const key2Hex = "bb".repeat(32);
      const setUp = yield* slackSetUpOf(
        [
          some(fakeSlackApp.clientId),
          some(fakeSlackApp.clientSecret),
          some(fakeSlackApp.signingSecret),
          Option.none(),
        ],
        true,
        false,
        {
          tokenKeys: some(JSON.stringify({ "1": key1Hex, "2": key2Hex })),
          tokenKeyVersion: Option.some("2"),
        },
      );
      assert.strictEqual(setUp?.tokenKeyVersion, 2);
      assert.strictEqual(setUp?.tokenKeys?.size, 2);
      assert.strictEqual(setUp?.tokenKeyBytes[0], 0xbb);
    }),
  );

  it.effect("vault caches keys per version and decrypts v1 and v2 tokens side by side", () =>
    Effect.gen(function* () {
      const key1Bytes = new Uint8Array(32).fill(0x11);
      const key2Bytes = new Uint8Array(32).fill(0x22);
      const v1Key = yield* Effect.promise(() => importTokenKey(key1Bytes));
      const v1Stored = yield* encryptToken(v1Key, "legacy-vault-token", owner);

      const vault = makeSlackTokenVault({
        run: () => Effect.die(new Error("unexpected db call")),
        setUp: {
          clientId: Redacted.make(fakeSlackApp.clientId),
          clientSecret: Redacted.make(fakeSlackApp.clientSecret),
          signingSecret: Redacted.make(fakeSlackApp.signingSecret),
          tokenKeyBytes: key2Bytes,
          tokenKeyVersion: 2,
          tokenKeys: new Map([
            [1, key1Bytes],
            [2, key2Bytes],
          ]),
          askReadMarks: true,
          botOn: false,
        },
        publicOrigin: "http://localhost:1337",
        slackApi: makeSlackApi(answering(() => Response.json({ ok: true }))),
        inBackground: () => Effect.void,
        tellChanged: () => Effect.void,
        tellBotChanged: () => Effect.void,
      });

      assert.strictEqual(yield* vault.decrypt(v1Stored, owner), "legacy-vault-token");
      const v2Stored = yield* vault.encrypt("new-vault-token", owner);
      assert.strictEqual(v2Stored.keyVersion, 2);
      assert.strictEqual(yield* vault.decrypt(v2Stored, owner), "new-vault-token");
      assert.instanceOf(
        yield* Effect.flip(vault.decrypt({ ...v2Stored, keyVersion: 9 }, owner)),
        SlackTokenUnreadable,
      );
    }),
  );

  it.effect("some, or a bad key, stop the start with a sentence that quotes no value", () =>
    Effect.gen(function* () {
      for (const values of [
        [some(fakeSlackApp.clientId), Option.none(), Option.none(), Option.none()],
        [
          some(fakeSlackApp.clientId),
          some(fakeSlackApp.clientSecret),
          some(fakeSlackApp.signingSecret),
          some("not-a-32-byte-key"),
        ],
      ]) {
        const exit = yield* Effect.exit(slackSetUpOf(values));
        assert.isTrue(Exit.isFailure(exit));
        const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
        assert.include(message, "SLACK_");
        for (const value of [
          fakeSlackApp.clientId,
          fakeSlackApp.clientSecret,
          "not-a-32-byte-key",
        ]) {
          assert.notInclude(message, value);
        }
      }
    }),
  );
});

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const sameStoredToken = (left: EncryptedSlackToken, right: EncryptedSlackToken): boolean =>
  left.keyVersion === right.keyVersion &&
  bytesEqual(left.iv, right.iv) &&
  bytesEqual(left.ciphertext, right.ciphertext);

describe("Slack token re-encryption", () => {
  it.effect(
    "re-encrypts all four tables in batches, supports dry-run, skips concurrent writes, and is idempotent",
    () =>
      Effect.gen(function* () {
        const key1Bytes = new Uint8Array(32).fill(0x31);
        const key2Bytes = new Uint8Array(32).fill(0x32);
        const key1 = yield* Effect.promise(() => importTokenKey(key1Bytes));
        const key2 = yield* Effect.promise(() => importTokenKey(key2Bytes));

        const ws1 = "00000000-0000-4000-8000-000000000001";
        const ws2 = "00000000-0000-4000-8000-000000000002";

        const accounts: Array<SlackAccountTokenRow> = [
          {
            workspaceId: ws1,
            userId: "user-1",
            token: yield* encryptToken(key1, "acc-1", { workspaceId: ws1, userId: "user-1" }),
          },
          {
            workspaceId: ws1,
            userId: "user-2",
            token: yield* encryptToken(key1, "acc-2", { workspaceId: ws1, userId: "user-2" }),
          },
        ];
        const workspaces: Array<SlackWorkspaceBotTokenRow> = [
          {
            workspaceId: ws1,
            slackTeamId: "T0TEAM1",
            token: yield* encryptToken(key1, "bot-1", {
              kind: "bot",
              workspaceId: ws1,
              slackTeamId: "T0TEAM1",
            }),
          },
        ];
        const attempts: Array<SlackOAuthAttemptTokenRow> = [
          {
            id: "00000000-0000-4000-8000-000000000101",
            workspaceId: ws2,
            userId: "user-3",
            slackTeamId: "T0TEAM2",
            token: yield* encryptToken(key1, "attempt-user", {
              workspaceId: ws2,
              userId: "user-3",
            }),
            botToken: yield* encryptToken(key1, "attempt-bot", {
              kind: "bot",
              workspaceId: ws2,
              slackTeamId: "T0TEAM2",
            }),
          },
        ];
        const revokes: Array<SlackTokenToRevokeRow> = [
          {
            id: "00000000-0000-4000-8000-000000000201",
            kind: "user",
            workspaceId: ws1,
            userId: "user-4",
            slackTeamId: "T0TEAM1",
            token: yield* encryptToken(key1, "revoke-user", {
              workspaceId: ws1,
              userId: "user-4",
            }),
          },
          {
            id: "00000000-0000-4000-8000-000000000202",
            kind: "bot",
            workspaceId: ws1,
            userId: "",
            slackTeamId: "T0TEAM1",
            token: yield* encryptToken(key1, "revoke-bot", {
              kind: "bot",
              workspaceId: ws1,
              slackTeamId: "T0TEAM1",
            }),
          },
        ];

        const concurrentToken = yield* encryptToken(
          key2,
          "concurrent-acc-2",
          { workspaceId: ws1, userId: "user-2" },
          2,
        );
        let simulatedRace = false;

        const store: SlackTokenReencryptionStore<never> = {
          listAccounts: ({ activeVersion, batchSize, after }) =>
            Effect.succeed(
              accounts
                .filter((row) => row.token.keyVersion !== activeVersion)
                .filter(
                  (row) =>
                    after === undefined ||
                    row.workspaceId > after.workspaceId ||
                    (row.workspaceId === after.workspaceId && row.userId > after.userId),
                )
                .slice(0, batchSize),
            ),
          updateAccount: ({ workspaceId, userId, previous, next }) =>
            Effect.sync(() => {
              const idx = accounts.findIndex(
                (row) => row.workspaceId === workspaceId && row.userId === userId,
              );
              const current = idx >= 0 ? accounts[idx] : undefined;
              if (current === undefined) {
                return false;
              }
              if (userId === "user-2" && !simulatedRace) {
                simulatedRace = true;
                accounts[idx] = { ...current, token: concurrentToken };
                return false;
              }
              if (!sameStoredToken(current.token, previous)) {
                return false;
              }
              accounts[idx] = { ...current, token: next };
              return true;
            }),
          listWorkspaces: ({ activeVersion, batchSize, afterWorkspaceId }) =>
            Effect.succeed(
              workspaces
                .filter((row) => row.token.keyVersion !== activeVersion)
                .filter(
                  (row) => afterWorkspaceId === undefined || row.workspaceId > afterWorkspaceId,
                )
                .slice(0, batchSize),
            ),
          updateWorkspaceBot: ({ workspaceId, previous, next }) =>
            Effect.sync(() => {
              const idx = workspaces.findIndex((row) => row.workspaceId === workspaceId);
              const current = idx >= 0 ? workspaces[idx] : undefined;
              if (current === undefined || !sameStoredToken(current.token, previous)) {
                return false;
              }
              workspaces[idx] = { ...current, token: next };
              return true;
            }),
          listOAuthAttempts: ({ activeVersion, batchSize, afterId }) =>
            Effect.succeed(
              attempts
                .filter(
                  (row) =>
                    (row.token !== undefined && row.token.keyVersion !== activeVersion) ||
                    (row.botToken !== undefined && row.botToken.keyVersion !== activeVersion),
                )
                .filter((row) => afterId === undefined || row.id > afterId)
                .slice(0, batchSize),
            ),
          updateOAuthAttemptToken: ({ id, previous, next }) =>
            Effect.sync(() => {
              const idx = attempts.findIndex((row) => row.id === id);
              const current = idx >= 0 ? attempts[idx] : undefined;
              if (
                current === undefined ||
                current.token === undefined ||
                !sameStoredToken(current.token, previous)
              ) {
                return false;
              }
              attempts[idx] = { ...current, token: next };
              return true;
            }),
          updateOAuthAttemptBotToken: ({ id, previous, next }) =>
            Effect.sync(() => {
              const idx = attempts.findIndex((row) => row.id === id);
              const current = idx >= 0 ? attempts[idx] : undefined;
              if (
                current === undefined ||
                current.botToken === undefined ||
                !sameStoredToken(current.botToken, previous)
              ) {
                return false;
              }
              attempts[idx] = { ...current, botToken: next };
              return true;
            }),
          listTokensToRevoke: ({ activeVersion, batchSize, afterId }) =>
            Effect.succeed(
              revokes
                .filter((row) => row.token.keyVersion !== activeVersion)
                .filter((row) => afterId === undefined || row.id > afterId)
                .slice(0, batchSize),
            ),
          updateTokenToRevoke: ({ id, previous, next }) =>
            Effect.sync(() => {
              const idx = revokes.findIndex((row) => row.id === id);
              const current = idx >= 0 ? revokes[idx] : undefined;
              if (current === undefined || !sameStoredToken(current.token, previous)) {
                return false;
              }
              revokes[idx] = { ...current, token: next };
              return true;
            }),
        };

        const keyringBytes = {
          activeVersion: 2,
          keys: new Map([
            [1, key1Bytes],
            [2, key2Bytes],
          ]),
        };

        // Dry run scans all 7 tokens across 4 tables without mutating any rows.
        const dry = yield* reencryptSlackTokens(store, keyringBytes, {
          dryRun: true,
          batchSize: 1,
        });
        assert.strictEqual(dry.activeVersion, 2);
        assert.strictEqual(dry.dryRun, true);
        assert.strictEqual(dry.totals.scanned, 7);
        assert.strictEqual(dry.totals.updated, 0);
        assert.strictEqual(dry.totals.skipped, 0);
        assert.strictEqual(accounts[0]?.token.keyVersion, 1);

        // Real run updates 6 tokens and skips user-2 due to concurrent write.
        const firstRun = yield* reencryptSlackTokens(store, keyringBytes, { batchSize: 1 });
        assert.strictEqual(firstRun.totals.scanned, 7);
        assert.strictEqual(firstRun.totals.updated, 6);
        assert.strictEqual(firstRun.totals.skipped, 1);
        assert.strictEqual(firstRun.tables.slack_accounts.updated, 1);
        assert.strictEqual(firstRun.tables.slack_accounts.skipped, 1);
        assert.strictEqual(firstRun.tables.slack_workspaces.updated, 1);
        assert.strictEqual(firstRun.tables.slack_oauth_attempts.updated, 2);
        assert.strictEqual(firstRun.tables.slack_tokens_to_revoke.updated, 2);

        // Second run is idempotent (zero rows remain on older key versions).
        const secondRun = yield* reencryptSlackTokens(store, keyringBytes, { batchSize: 1 });
        assert.strictEqual(secondRun.totals.scanned, 0);
        assert.strictEqual(secondRun.totals.updated, 0);
        assert.strictEqual(secondRun.totals.skipped, 0);

        // Retiring v1 leaves every re-encrypted token readable under v2 alone.
        const v2Only = yield* Effect.promise(() =>
          importTokenKeyring({ activeVersion: 2, keys: new Map([[2, key2Bytes]]) }),
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, accounts[0]!.token, { workspaceId: ws1, userId: "user-1" }),
          "acc-1",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, accounts[1]!.token, { workspaceId: ws1, userId: "user-2" }),
          "concurrent-acc-2",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, workspaces[0]!.token, {
            kind: "bot",
            workspaceId: ws1,
            slackTeamId: "T0TEAM1",
          }),
          "bot-1",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, attempts[0]!.token!, {
            workspaceId: ws2,
            userId: "user-3",
          }),
          "attempt-user",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, attempts[0]!.botToken!, {
            kind: "bot",
            workspaceId: ws2,
            slackTeamId: "T0TEAM2",
          }),
          "attempt-bot",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, revokes[0]!.token, { workspaceId: ws1, userId: "user-4" }),
          "revoke-user",
        );
        assert.strictEqual(
          yield* decryptToken(v2Only, revokes[1]!.token, {
            kind: "bot",
            workspaceId: ws1,
            slackTeamId: "T0TEAM1",
          }),
          "revoke-bot",
        );
      }),
  );
});

describe("Slack's request signature", () => {
  it.effect("is checked against the raw bytes and the clock", () =>
    Effect.gen(function* () {
      const body = new TextEncoder().encode('{"type":"url_verification"}');
      const signature = yield* slackSignatureOf("secret", "1700000000", body);
      const check = (changes: Partial<Parameters<typeof isSlackSigned>[0]>) =>
        isSlackSigned({
          signingSecret: "secret",
          timestamp: "1700000000",
          signature,
          body,
          nowSeconds: 1_700_000_100,
          ...changes,
        });
      assert.isTrue(yield* check({}));
      assert.isTrue(yield* check({ nowSeconds: 1_700_000_300 }));
      assert.isFalse(yield* check({ nowSeconds: 1_700_000_301 }));
      assert.isFalse(yield* check({ nowSeconds: 1_699_999_699 }));
      assert.isFalse(yield* check({ timestamp: "1700000001" }));
      assert.isFalse(yield* check({ timestamp: undefined }));
      assert.isFalse(yield* check({ signature: undefined }));
      assert.isFalse(yield* check({ signature: `v1=${signature.slice(3)}` }));
      assert.isFalse(yield* check({ signature: "v0=zz" }));
      assert.isFalse(yield* check({ body: new TextEncoder().encode("{}") }));
    }),
  );
});

const answering =
  (response: () => Response): typeof globalThis.fetch =>
  () =>
    Promise.resolve(response());

describe("Slack's Web API", () => {
  const token = Redacted.make("a-made-up-user-token");

  it.effect("maps Slack's error codes to tagged errors", () =>
    Effect.gen(function* () {
      const cases = [
        ["invalid_auth", SlackTokenRevoked],
        ["token_revoked", SlackTokenRevoked],
        ["account_inactive", SlackTokenRevoked],
        ["missing_scope", SlackMissingScope],
        ["not_in_channel", SlackNotInChannel],
        ["channel_not_found", SlackNotInChannel],
        ["is_archived", SlackRefused],
      ] as const;
      for (const [code, errorClass] of cases) {
        const api = makeSlackApi(answering(() => Response.json({ ok: false, error: code })));
        const failure = yield* Effect.flip(api.testAuth(token));
        assert.isTrue(failure instanceof errorClass, code);
      }
    }),
  );

  it.effect(
    "honours HTTP 429 with Retry-After, and treats 5xx, redirects and junk as unavailable",
    () =>
      Effect.gen(function* () {
        const limited = yield* Effect.flip(
          makeSlackApi(
            answering(() => new Response("", { status: 429, headers: { "retry-after": "17" } })),
          ).revoke(token),
        );
        assert.instanceOf(limited, SlackRateLimited);
        assert.strictEqual(limited instanceof SlackRateLimited ? limited.retryAfterSeconds : 0, 17);
        for (const response of [
          () => new Response("down", { status: 503 }),
          () => new Response("", { status: 302, headers: { location: "https://example.test/" } }),
          () => new Response("not json", { status: 200 }),
          () => Response.json({ ok: true }),
        ]) {
          assert.instanceOf(
            yield* Effect.flip(makeSlackApi(answering(response)).testAuth(token)),
            SlackUnavailable,
          );
        }
        const offline = yield* Effect.flip(
          callSlack(
            () => Promise.reject(new TypeError("offline")),
            "auth.test",
            { kind: "token", token },
            {},
            Schema.Unknown,
          ),
        );
        assert.instanceOf(offline, SlackUnavailable);
        assert.strictEqual(retryAfterSecondsOf(null), 60);
        assert.strictEqual(retryAfterSecondsOf("0"), 1);
        assert.strictEqual(retryAfterSecondsOf("99999"), 3600);
      }),
  );

  it.effect("sends the token in the Authorization header, never in the body or the address", () =>
    Effect.gen(function* () {
      const seen: Array<Request> = [];
      const api = makeSlackApi((input, init) => {
        seen.push(new Request(input, init));
        return Promise.resolve(Response.json({ ok: true, revoked: true }));
      });
      yield* api.revoke(token);
      const [request] = seen;
      assert.strictEqual(request?.headers.get("authorization"), "Bearer a-made-up-user-token");
      assert.notInclude(request?.url ?? "", "made-up");
      assert.notInclude(
        yield* Effect.promise(() => request?.text() ?? Promise.resolve("")),
        "made-up",
      );
    }),
  );

  it.effect("exchanges a code with the stand-in, as the docs' user-token answer reads", () =>
    Effect.gen(function* () {
      const slack = makeFakeSlack();
      const api = makeSlackApi(slack.fetch);
      const code = slack.approve(
        { id: "U0000ADA01", teamId: "T0000TEST1" },
        "https://example.test/cb",
      );
      const credentials = {
        clientId: Redacted.make(fakeSlackApp.clientId),
        clientSecret: Redacted.make(fakeSlackApp.clientSecret),
      };
      const wrongAddress = yield* Effect.flip(
        api.exchangeCode({ code, redirectUri: "https://example.test/other", ...credentials }),
      );
      assert.instanceOf(wrongAddress, SlackRefused);
      const grant = yield* api.exchangeCode({
        code,
        redirectUri: "https://example.test/cb",
        ...credentials,
      });
      assert.strictEqual(grant.teamId, "T0000TEST1");
      assert.strictEqual(grant.slackUserId, "U0000ADA01");
      const who = yield* api.testAuth(grant.token);
      assert.strictEqual(who.teamId, "T0000TEST1");
      yield* api.revoke(grant.token);
      assert.instanceOf(yield* Effect.flip(api.testAuth(grant.token)), SlackTokenRevoked);
    }),
  );
});

describe("the app's settings file", () => {
  const manifest = readFileSync(new URL("../slack/manifest.yaml", import.meta.url), "utf8");
  const scopesOf = (key: string) => {
    const block =
      new RegExp(`\\n {4}${key}:\\n((?: {6}(?:- [a-z.:]+|#.*)\\n)+)`).exec(manifest)?.[1] ?? "";
    return [...block.matchAll(/- ([a-z.:]+)/g)].map((match) => match[1]);
  };

  const eventsOf = (key: string) => {
    const block = new RegExp(`\\n {4}${key}:\\n((?: {6}- [a-z._]+\\n)+)`).exec(manifest)?.[1] ?? "";
    return [...block.matchAll(/- ([a-z._]+)/g)].map((match) => match[1]);
  };

  it("asks for exactly the user scopes the server asks Slack for with SLACK_BOT=on", () => {
    assert.deepStrictEqual(scopesOf("user"), [...slackUserScopesToAsk(true, true, true, true)]);
  });

  it("marks exactly the scopes of read marks, the bot's invite, the emoji and DMs optional", () => {
    assert.deepStrictEqual(scopesOf("user_optional"), [
      ...slackReadMarkScopes,
      ...slackBotInviteScopes,
      ...slackEmojiScopes,
      ...slackDmReadScopes,
      ...slackDmWriteScopes,
    ]);
    assert.deepStrictEqual(slackUserScopesToAsk(false, false, true), [
      ...slackRequiredUserScopes,
      ...slackEmojiScopes,
    ]);
    assert.deepStrictEqual(slackUserScopesToAsk(false, false, false, true), [
      ...slackRequiredUserScopes,
      ...slackDmReadScopes,
    ]);
    assert.deepStrictEqual(slackUserScopesToAsk(true, false, false, true), [
      ...slackRequiredUserScopes,
      ...slackReadMarkScopes,
      ...slackDmReadScopes,
      ...slackDmWriteScopes,
    ]);
    assert.deepStrictEqual(slackUserScopesToAsk(false), [...slackRequiredUserScopes]);
    assert.deepStrictEqual(slackUserScopesToAsk(true), [
      ...slackRequiredUserScopes,
      ...slackReadMarkScopes,
    ]);
    assert.deepStrictEqual(slackUserScopesToAsk(false, true), [
      ...slackRequiredUserScopes,
      ...slackBotInviteScopes,
    ]);
    assert.include(manifest, "SLACK_READ_MARKS");
    assert.isTrue(grantsDmSync(slackDmReadScopes.join(",")));
    assert.isTrue(grantsDmReadMarks(slackDmWriteScopes.join(",")));
    assert.isFalse(
      asksDmScopes({
        purpose: "workspace",
        allowDmSync: true,
        requestDms: true,
        grantedScopes: slackDmReadScopes.join(","),
        dmSyncActiveOrRevoked: true,
      }),
    );
    assert.isFalse(
      asksDmScopes({
        purpose: "own",
        allowDmSync: false,
        requestDms: true,
        grantedScopes: slackDmReadScopes.join(","),
        dmSyncActiveOrRevoked: true,
      }),
    );
    assert.isTrue(
      asksDmScopes({
        purpose: "own",
        allowDmSync: true,
        requestDms: true,
        grantedScopes: null,
        dmSyncActiveOrRevoked: false,
      }),
    );
    assert.isTrue(
      asksDmScopes({
        purpose: "own",
        allowDmSync: true,
        requestDms: false,
        grantedScopes: slackDmReadScopes.join(","),
        dmSyncActiveOrRevoked: false,
      }),
    );
    assert.isTrue(
      asksDmScopes({
        purpose: "own",
        allowDmSync: true,
        requestDms: false,
        grantedScopes: null,
        dmSyncActiveOrRevoked: true,
      }),
    );
    assert.isFalse(
      asksDmScopes({
        purpose: "own",
        allowDmSync: true,
        requestDms: false,
        grantedScopes: "channels:read",
        dmSyncActiveOrRevoked: false,
      }),
    );
  });

  it("has the bot Zeke Sync with exactly the code's bot scopes, and no token rotation", () => {
    assert.deepStrictEqual(scopesOf("bot"), [...slackBotScopesToAsk(true)]);
    assert.deepStrictEqual(slackBotScopesToAsk(false), [...slackBotScopes]);
    assert.deepStrictEqual(slackBotScopesToAsk(true), [
      ...slackBotScopes,
      ...slackSharedChannelBotScopes,
    ]);
    assert.match(
      manifest,
      /\nfeatures:\n {2}bot_user:\n {4}display_name: Zeke Sync\n {4}always_online: false\n/,
    );
    assert.include(manifest, "token_rotation_enabled: false");
    assert.include(manifest, "SLACK_BOT");
  });

  it("subscribes to exactly the user events and the bot events the code names", () => {
    assert.deepStrictEqual(eventsOf("user_events"), [...slackUserEvents]);
    assert.deepStrictEqual(eventsOf("bot_events"), [...slackBotEvents]);
  });

  it("keeps its descriptions within Slack's lengths", () => {
    const short = /\n {2}description: "([^"]*)"\n/.exec(manifest)?.[1] ?? "";
    assert.isAtMost(short.length, 140);
    assert.isAbove(short.length, 0);
    const long = (/\n {2}long_description: >-\n((?: {4}.*\n)+)/.exec(manifest)?.[1] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .join(" ");
    assert.isAtLeast(long.length, 175);
    assert.isAtMost(long.length, 4000);
  });

  it("says to paste it into Slack and replace the placeholder there, never in the repository", () => {
    assert.include(manifest, "<your public address>");
    assert.include(manifest, "never in this file");
  });
});

describe("the scopes of read marks", () => {
  it("are granted only when both are", () => {
    assert.isTrue(grantsReadMarks([...slackRequiredUserScopes, ...slackReadMarkScopes].join(",")));
    assert.isFalse(grantsReadMarks(slackRequiredUserScopes.join(",")));
    assert.isFalse(grantsReadMarks("channels:write"));
  });

  it.effect("are asked for unless SLACK_READ_MARKS is off, and another value stops the start", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* askReadMarksOf(Option.none()));
      assert.isTrue(yield* askReadMarksOf(Option.some("on")));
      assert.isFalse(yield* askReadMarksOf(Option.some(" OFF ")));
      const exit = yield* Effect.exit(askReadMarksOf(Option.some("maybe")));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
        "SLACK_READ_MARKS must be on or off",
      );
    }),
  );
});

describe("the Zeke Sync bot's switch and the authorize address", () => {
  it.effect("is off unless SLACK_BOT is on, and another value stops the start", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* botOnOf(Option.none()));
      assert.isFalse(yield* botOnOf(Option.some("off")));
      assert.isFalse(yield* botOnOf(Option.some("")));
      assert.isTrue(yield* botOnOf(Option.some(" ON ")));
      const exit = yield* Effect.exit(botOnOf(Option.some("yes")));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
        "SLACK_BOT must be on or off",
      );
    }),
  );

  it.effect("the set-up is off by default", () =>
    Effect.gen(function* () {
      const setUp = yield* slackSetUpOf([
        some(fakeSlackApp.clientId),
        some(fakeSlackApp.clientSecret),
        some(fakeSlackApp.signingSecret),
        some(fakeSlackApp.tokenKey),
      ]);
      assert.isFalse(setUp?.botOn);
    }),
  );

  const base = {
    clientId: fakeSlackApp.clientId,
    state: "state",
    redirectUri: "https://example.com/api/slack/oauth/callback",
  };

  it("asks scope= only when given the bot's scopes", () => {
    const off = new URL(slackAuthorizeUrl({ ...base, scopes: slackUserScopesToAsk(true) }));
    assert.isNull(off.searchParams.get("scope"));
    assert.deepStrictEqual(
      [...off.searchParams.keys()],
      ["client_id", "user_scope", "state", "redirect_uri"],
    );
    const empty = new URL(slackAuthorizeUrl({ ...base, scopes: ["users:read"], botScopes: [] }));
    assert.isNull(empty.searchParams.get("scope"));
    const on = new URL(
      slackAuthorizeUrl({
        ...base,
        scopes: slackUserScopesToAsk(true, true),
        botScopes: slackBotScopes,
        team: "T0TEST",
      }),
    );
    assert.strictEqual(on.searchParams.get("scope"), slackBotScopes.join(","));
    assert.strictEqual(
      on.searchParams.get("user_scope"),
      [...slackRequiredUserScopes, ...slackReadMarkScopes, ...slackBotInviteScopes].join(","),
    );
    assert.strictEqual(on.searchParams.get("team"), "T0TEST");
  });
});

describe("a Slack message's files as the map writes them", () => {
  it("copies hosted files, leaves remote and hidden ones in Slack, and leaves out deleted ones", () => {
    const decoded = Schema.decodeUnknownSync(SlackMessage)({
      type: "message",
      ts: "1700000000.000100",
      files: [
        {
          id: "F0000HST01",
          name: "a.png",
          size: 10,
          mode: "hosted",
          permalink: "https://x.slack.com/f",
        },
        { id: "F0000SNP01", title: "snippet", mode: "snippet" },
        { id: "F0000EXT01", name: "doc", mode: "external", is_external: true },
        { id: "F0000HID01", name: "old.pdf", mode: "hosted", is_hidden_by_limit: 1 },
        { id: "F0000DEL01", mode: "tombstone" },
        { id: "F0000CON01", mode: "file_access", file_access: "check_file_info" },
        "not a file",
      ],
    });
    assert.deepStrictEqual(
      slackFilesOf(decoded).map((file) => [file.slackFileId, file.name, file.stays]),
      [
        ["F0000HST01", "a.png", null],
        ["F0000SNP01", "snippet", null],
        ["F0000EXT01", "doc", "not-hosted"],
        ["F0000HID01", "old.pdf", "not-hosted"],
        ["F0000CON01", "file", null],
      ],
    );
  });
});

/** A host that says more bytes than any bound. */
const answersTooLong: typeof globalThis.fetch = async () =>
  new Response("x", { status: 200, headers: { "content-length": "5000" } });

/** Three bytes, as a stream. */
const threeBytes = () => new Response(new Uint8Array([1, 2, 3])).body ?? new ReadableStream();

describe("Slack's file host", () => {
  it.effect("never sends the token to another host, and refuses a redirect there", () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly url: string; readonly token: boolean }> = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        asked.push({ url: request.url, token: request.headers.has("authorization") });
        return new Response("", {
          status: 302,
          headers: { location: "https://files.example.invalid/elsewhere" },
        });
      };
      const api = makeSlackApi(fetch);
      const token = Redacted.make("xoxp-test-only");
      const refused = yield* api
        .downloadFile(token, "https://files.slack.com/files-pri/T0-F0/download/a.bin", 100)
        .pipe(Effect.flip);
      assert.instanceOf(refused, SlackFileRefused);
      const notSlack = yield* api
        .downloadFile(token, "https://files.example.invalid/a.bin", 100)
        .pipe(Effect.flip);
      assert.instanceOf(notSlack, SlackFileRefused);
      assert.deepStrictEqual(asked, [
        { url: "https://files.slack.com/files-pri/T0-F0/download/a.bin", token: true },
      ]);
    }),
  );

  it.effect("refuses an answer that says more bytes than allowed before reading it", () =>
    Effect.gen(function* () {
      const refused = yield* makeSlackApi(answersTooLong)
        .downloadFile(Redacted.make("xoxp-test-only"), "https://files.slack.com/a", 100)
        .pipe(Effect.flip);
      assert.instanceOf(refused, SlackFileRefused);
    }),
  );

  it.effect("sends an upload's bytes only to Slack's file host, with no token", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const fetch: typeof globalThis.fetch = async (input) => {
        asked.push(new Request(input).url);
        return new Response("OK", { status: 200 });
      };
      const api = makeSlackApi(fetch);
      const refused = yield* api
        .sendUpload("https://upload.example.invalid/v1/x", threeBytes(), 3)
        .pipe(Effect.flip);
      assert.instanceOf(refused, SlackRefused);
      yield* api.sendUpload("https://files.slack.com/upload/v1/x", threeBytes(), 3);
      assert.deepStrictEqual(asked, ["https://files.slack.com/upload/v1/x"]);
    }),
  );
});

/** An `event_callback` envelope around `event`. */
const envelope = (event: Record<string, unknown>, eventId = "Ev0000000001") => ({
  type: "event_callback",
  event_id: eventId,
  event,
});

describe("what a stored Slack event is about", () => {
  it("is the same for every delivery of one message, change, delete or reaction", () => {
    const message = { type: "message", channel: "C0000GEN01", ts: "1800000000.000100" };
    assert.strictEqual(
      slackEventDedupeKey(envelope(message, "Ev0000000001")),
      slackEventDedupeKey(envelope(message, "Ev0000000002")),
    );
    const reaction = {
      type: "reaction_added",
      user: "U0000ADA01",
      reaction: "eyes",
      item: { type: "message", channel: "C0000GEN01", ts: "1800000000.000100" },
      event_ts: "1800000001.000200",
    };
    assert.strictEqual(
      slackEventDedupeKey(envelope(reaction, "Ev0000000003")),
      slackEventDedupeKey(envelope(reaction, "Ev0000000004")),
    );
  });

  it("differs for different events, and is none without Slack's times", () => {
    const keys = [
      { type: "message", channel: "C0000GEN01", ts: "1800000000.000100" },
      { type: "message", channel: "C0000GEN01", ts: "1800000000.000101" },
      { type: "message", channel: "C0000DES01", ts: "1800000000.000100" },
      {
        type: "message",
        subtype: "message_changed",
        channel: "C0000GEN01",
        ts: "1800000005.000100",
        message: { ts: "1800000000.000100" },
      },
      {
        type: "message",
        subtype: "message_changed",
        channel: "C0000GEN01",
        ts: "1800000006.000100",
        message: { ts: "1800000000.000100" },
      },
      {
        type: "message",
        subtype: "message_deleted",
        channel: "C0000GEN01",
        ts: "1800000007.000100",
        deleted_ts: "1800000000.000100",
      },
      {
        type: "reaction_added",
        user: "U0000ADA01",
        reaction: "eyes",
        item: { channel: "C0000GEN01", ts: "1800000000.000100" },
        event_ts: "1800000001.000200",
      },
      {
        type: "reaction_removed",
        user: "U0000ADA01",
        reaction: "eyes",
        item: { channel: "C0000GEN01", ts: "1800000000.000100" },
        event_ts: "1800000001.000200",
      },
      {
        type: "reaction_added",
        user: "U0000LIN01",
        reaction: "eyes",
        item: { channel: "C0000GEN01", ts: "1800000000.000100" },
        event_ts: "1800000001.000200",
      },
    ].map((event) => slackEventDedupeKey(envelope(event)));
    assert.strictEqual(new Set(keys).size, keys.length);
    assert.notInclude(keys, null);
    assert.isNull(slackEventDedupeKey(envelope({ type: "message", channel: "C0000GEN01" })));
    assert.isNull(
      slackEventDedupeKey(
        envelope({
          type: "reaction_added",
          user: "U0000ADA01",
          reaction: "eyes",
          item: { channel: "C0000GEN01", ts: "1800000000.000100" },
        }),
      ),
    );
    assert.isNull(slackEventDedupeKey(envelope({ type: "channel_rename" })));
  });
});

describe("a message of the workspace's own Zeke Sync bot", () => {
  const ours = { botId: "B0000ZEK01", botUserId: "U0000ZEK01", appId: "A0000ZEK01" };
  const withoutUser = { ...ours, botUserId: null };

  it("is known by any of its ids, never with another person's user once the bot user is known", () => {
    assert.isTrue(isZekeSyncPost(ours, senderOf({ bot_id: "B0000ZEK01" })));
    assert.isTrue(isZekeSyncPost(ours, senderOf({ user: "U0000ZEK01" })));
    assert.isTrue(isZekeSyncPost(ours, senderOf({ bot_id: "B0000OTH01", app_id: "A0000ZEK01" })));
    assert.isFalse(isZekeSyncPost(ours, senderOf({ app_id: "A0000ZEK01" })));
    assert.isFalse(
      isZekeSyncPost(
        ours,
        senderOf({ user: "U0000ADA01", bot_id: "B0000ZEK01", app_id: "A0000ZEK01" }),
      ),
    );
    assert.isFalse(isZekeSyncPost(null, senderOf({ bot_id: "B0000ZEK01" })));
  });

  it("with its bot user unknown, a message with a user is ours by our bot id alone, never our app id", () => {
    assert.isTrue(
      isZekeSyncPost(withoutUser, senderOf({ user: "U0000ZEK01", bot_id: "B0000ZEK01" })),
    );
    assert.isFalse(
      isZekeSyncPost(withoutUser, senderOf({ user: "U0000ADA01", app_id: "A0000ZEK01" })),
    );
    assert.isFalse(
      isZekeSyncPost(
        withoutUser,
        senderOf({ user: "U0000ADA01", bot_id: "B0000OTH01", app_id: "A0000ZEK01" }),
      ),
    );
    assert.isTrue(
      isZekeSyncPost(withoutUser, senderOf({ bot_id: "B0000OTH01", app_id: "A0000ZEK01" })),
    );
  });
});
