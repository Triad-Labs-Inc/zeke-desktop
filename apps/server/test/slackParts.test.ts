import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Option, Redacted, Schema } from "effect";
import { readFileSync } from "node:fs";
import {
  callSlack,
  makeSlackApi,
  retryAfterOf,
  SlackFileRefused,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "../src/slack/slackApi.ts";
import {
  grantsReadMarks,
  slackReadMarkScopes,
  slackRequiredUserScopes,
  slackUserScopesToAsk,
} from "../src/slack/slackOAuth.ts";
import { SlackMessage, slackFilesOf } from "../src/slack/slackInbound.ts";
import { slackUserEvents } from "../src/slack/slackRoutes.ts";
import { askReadMarksOf, slackSetUpOf } from "../src/slack/slackSetUp.ts";
import { isSlackSigned, slackSignatureOf } from "../src/slack/slackSignature.ts";
import {
  decryptToken,
  encryptToken,
  importTokenKey,
  readTokenKeyBytes,
  SlackTokenKeyInvalid,
  SlackTokenUnreadable,
} from "../src/slack/slackTokens.ts";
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
        assert.strictEqual(retryAfterOf(null), 60);
        assert.strictEqual(retryAfterOf("0"), 1);
        assert.strictEqual(retryAfterOf("99999"), 3600);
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

  it("asks for exactly the user scopes the server asks Slack for, and no bot", () => {
    assert.deepStrictEqual(scopesOf("user"), [...slackUserScopesToAsk(true)]);
    assert.notMatch(manifest, /\n {4}bot:/);
    assert.notMatch(manifest, /\nfeatures:/);
  });

  it("marks exactly the scopes of read marks optional, the scopes SLACK_READ_MARKS=off leaves out", () => {
    assert.deepStrictEqual(scopesOf("user_optional"), [...slackReadMarkScopes]);
    assert.deepStrictEqual(slackUserScopesToAsk(false), [...slackRequiredUserScopes]);
    assert.include(manifest, "SLACK_READ_MARKS");
  });

  it("subscribes to exactly the user events the events route acts on", () => {
    const block = /\n {4}user_events:\n((?: {6}- [a-z._]+\n)+)/.exec(manifest)?.[1] ?? "";
    const events = [...block.matchAll(/- ([a-z._]+)/g)].map((match) => match[1]);
    assert.deepStrictEqual(events, [...slackUserEvents]);
    assert.notMatch(manifest, /\n {4}bot_events:/);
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
