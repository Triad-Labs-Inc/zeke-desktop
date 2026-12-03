import { assert, describe, it } from "@effect/vitest";
import { ensureSlackIcon, findSlackIconPicture, findWorkspaceMember } from "@zeke/db";
import {
  endGuestAccessForTests,
  setUserImageForTests,
  testDatabase,
  testDatabaseUrl,
} from "@zeke/db/testing";
import { localServerOrigin, WorkspacesUnavailable, workspaceMemberPath } from "@zeke/shared";
import { slackIconPath, slackIconTokenShape } from "@zeke/shared/slackIcons";
import { Effect, Option } from "effect";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { type PictureCache, pictureCacheOrigin } from "../src/pictureCache.ts";
import { noSlackWork } from "../src/slack/slackWork.ts";
import { fakeSlackSetUp } from "./fakeSlack.ts";
import { makeTestDatabase } from "./testBetterAuth.ts";
import { makeRecordingRooms } from "./testRooms.ts";
import { type SlackTeam, withSlackTeam } from "./slackTestTeam.ts";
import { bearer, bodyText, onDatabase, timeout } from "./testRoutes.ts";

/**
 * `GET /api/slack/icons/<token>` (and its `HEAD`), the picture of a Zeke
 * Sync bot post's author, through the server's whole request handler: served from
 * Google's picture hosts alone, bounded, by its bytes, with the icon's
 * headers and no cookie, the cache keyed by the token alone; one same
 * 404, alike to any unknown address, for every token not served and for
 * all with `SLACK_BOT=off`; the token never logged. Addresses and bytes
 * are invented; Google is the local stand-in's picture map.
 */

const botOn = { ...fakeSlackSetUp, botOn: true };

/** A PNG's signature and `IHDR` chunk: enough for its kind. */
const tinyPng = () => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 96);
  view.setUint32(20, 96);
  return bytes;
};

/** A JPEG's first bytes. */
const tinyJpeg = () =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

const picture = (name: string) => `https://lh3.googleusercontent.com/a/test-${name}=s96-c`;

/** Answers `bytes` with whatever content type Google claims: the kind comes from the bytes. */
const answer =
  (bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
  () =>
    new Response(bytes, { status: 200, headers: { "content-type": "text/html", ...headers } });

/** A cache in memory, as `caches.default` behaves for these tests, with its keys and uses. */
const memoryCache = () => {
  const entries = new Map<string, { bytes: Uint8Array<ArrayBuffer>; headers: Headers }>();
  const matched: Array<string> = [];
  const cache: PictureCache = {
    match: (key) => {
      matched.push(key);
      const entry = entries.get(key);
      return Promise.resolve(
        entry === undefined
          ? undefined
          : new Response(entry.bytes.slice(), { status: 200, headers: entry.headers }),
      );
    },
    put: async (key, response) => {
      entries.set(key, {
        bytes: new Uint8Array(await response.arrayBuffer()),
        headers: response.headers,
      });
    },
  };
  return { cache, entries, matched };
};

/** The member's icon token for their picture now (`null` without one). */
const tokenOf = (team: SlackTeam, userId: string) =>
  onDatabase(
    team.database,
    findWorkspaceMember({ workspaceId: team.workspaceId, userId }).pipe(
      Effect.flatMap(ensureSlackIcon),
    ),
  ).pipe(Effect.orDie);

const setImage = (team: SlackTeam, userId: string, image: string | null) =>
  onDatabase(team.database, setUserImageForTests(userId, image)).pipe(Effect.orDie);

/** Everything a client can tell of an answer: status, every header, the body. */
const seen = (response: Response) =>
  Effect.promise(async () => ({
    status: response.status,
    headers: [...response.headers.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    body: await response.text(),
  }));

type Server = Pick<SlackTeam, "fetchSlack">;

/** The plain 404 of an address the server never serves. */
const plainNotFound = (server: Server) =>
  Effect.gen(function* () {
    const plain = yield* seen(yield* server.fetchSlack("/api/not-an-address"));
    assert.strictEqual(plain.status, 404);
    return plain;
  });

/** Every token of `tokens` (each of a token's shape) is answered `plain`, and none is logged. */
const assertAllPlain = (
  team: SlackTeam,
  server: Server,
  tokens: ReadonlyArray<string>,
  plain: Effect.Success<ReturnType<typeof seen>>,
) =>
  Effect.gen(function* () {
    assert.isNotEmpty(tokens);
    for (const token of tokens) {
      assert.match(token, slackIconTokenShape);
      assert.deepStrictEqual(yield* seen(yield* server.fetchSlack(slackIconPath(token))), plain);
    }
    const logs = team.logLines.join("\n");
    for (const token of tokens) {
      assert.notInclude(logs, token);
    }
    assert.notInclude(logs, "googleusercontent");
  });

/** The address behind `token`, as the route reads it first. */
const lookUp = (team: SlackTeam, token: string) =>
  onDatabase(team.database, findSlackIconPicture(token)).pipe(Effect.orDie);

describe("Slack icons", () => {
  it.live(
    "serves the member's picture from Google with the icon's headers, no cookie, cached by the token alone",
    () => {
      const { cache, entries, matched } = memoryCache();
      return withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const on = team.withSetUp(botOn);
            const linus = team.linus.user.id;
            const address = picture("linus");
            yield* setImage(team, linus, address);
            team.slack.addPicture(address, answer(tinyPng()));
            const token = (yield* tokenOf(team, linus)) ?? "";
            const path = slackIconPath(token);

            const first = yield* on.fetchSlack(path);
            assert.strictEqual(first.status, 200);
            assert.deepStrictEqual(Object.fromEntries(first.headers.entries()), {
              "content-type": "image/png",
              "content-length": String(tinyPng().byteLength),
              "x-content-type-options": "nosniff",
              "content-security-policy": "default-src 'none'; sandbox",
              "cross-origin-resource-policy": "cross-origin",
              "cache-control": "public, max-age=86400, immutable",
            });
            assert.deepStrictEqual(
              new Uint8Array(yield* Effect.promise(() => first.arrayBuffer())),
              tinyPng(),
            );
            assert.deepStrictEqual(team.slack.picturesAsked, [address]);

            // HEAD: the same status and headers, no body, from the same cache entry.
            const head = yield* on.fetchSlack(path, { method: "HEAD" });
            assert.strictEqual(head.status, 200);
            assert.deepStrictEqual(
              Object.fromEntries(head.headers.entries()),
              Object.fromEntries(first.headers.entries()),
            );
            assert.strictEqual(yield* bodyText(head), "");
            assert.deepStrictEqual(team.slack.picturesAsked, [address]);

            // Signed in, with a cookie, with a query: the same picture,
            // from the one cache entry, keyed by the token under a host no request names.
            const again = [
              yield* on.fetchSlack(path, { headers: bearer(team.ada.token) }),
              yield* on.fetchSlack(path, { headers: { cookie: team.ada.cookie } }),
              yield* on.fetchSlack(`${path}?size=512&v=2`),
            ];
            for (const response of again) {
              assert.strictEqual(response.status, 200);
              assert.isNull(response.headers.get("set-cookie"));
              assert.deepStrictEqual(
                new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
                tinyPng(),
              );
            }
            assert.deepStrictEqual([...entries.keys()], [`${pictureCacheOrigin}${path}`]);
            assert.isTrue(matched.every((key) => key === `${pictureCacheOrigin}${path}`));
            assert.deepStrictEqual(team.slack.picturesAsked, [address]);

            // The token stops (its picture changed): its cached picture is
            // never read, since the token is checked first.
            const plain = yield* plainNotFound(on);
            const asked = matched.length;
            yield* setImage(team, linus, picture("linus-later"));
            assert.deepStrictEqual(yield* seen(yield* on.fetchSlack(path)), plain);
            assert.strictEqual(matched.length, asked);

            // A JPEG is a JPEG, whatever Google says it is.
            const grace = team.grace.user.id;
            yield* setImage(team, grace, picture("grace"));
            team.slack.addPicture(
              picture("grace"),
              answer(tinyJpeg(), { "content-type": "image/png" }),
            );
            const jpeg = yield* on.fetchSlack(slackIconPath((yield* tokenOf(team, grace)) ?? ""));
            assert.strictEqual(jpeg.status, 200);
            assert.strictEqual(jpeg.headers.get("content-type"), "image/jpeg");

            const logs = team.logLines.join("\n");
            assert.notInclude(logs, token);
            assert.notInclude(logs, "googleusercontent");
          }),
        fakeSlackSetUp,
        { iconCache: cache },
      );
    },
    timeout,
  );

  it.live(
    "answers an unknown, retired or changed token, and one without a picture, with the plain 404",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const on = team.withSetUp(botOn);
          const linus = team.linus.user.id;
          const plain = yield* plainNotFound(on);
          const tokens: Array<string> = [crypto.randomUUID().replaceAll("-", "").slice(0, 22)];

          // Retired: the picture changed.
          yield* setImage(team, linus, picture("old"));
          team.slack.addPicture(picture("old"), answer(tinyPng()));
          const old = (yield* tokenOf(team, linus)) ?? "";
          yield* setImage(team, linus, picture("new"));
          team.slack.addPicture(picture("new"), answer(tinyPng()));
          const current = (yield* tokenOf(team, linus)) ?? "";
          assert.strictEqual((yield* on.fetchSlack(slackIconPath(current))).status, 200);
          tokens.push(old);

          // Changed under the token, before any ensure; then no picture at all.
          yield* setImage(team, linus, picture("newer"));
          team.slack.addPicture(picture("newer"), answer(tinyPng()));
          tokens.push(current);
          const newer = (yield* tokenOf(team, linus)) ?? "";
          yield* setImage(team, linus, null);
          tokens.push(newer);

          yield* assertAllPlain(team, on, tokens, plain);
        }),
      ),
    timeout,
  );

  it.live(
    "answers a picture Google gives outside the rules with the plain 404, and asks Google again only after a while",
    () => {
      const { cache, entries } = memoryCache();
      return withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const on = team.withSetUp(botOn);
            const linus = team.linus.user.id;
            const plain = yield* plainNotFound(on);
            const refusals: Record<string, () => Response> = {
              elsewhere: () =>
                new Response("", {
                  status: 302,
                  headers: { location: "https://pictures.example.com/a.png" },
                }),
              plainHttp: () =>
                new Response("", {
                  status: 302,
                  headers: { location: "http://lh3.googleusercontent.com/a/test" },
                }),
              saidLarge: answer(tinyPng(), { "content-length": String(300 * 1024) }),
              streamedLarge: () => {
                const long = new Uint8Array(300 * 1024);
                long.set(tinyPng());
                return new Response(long, { status: 200 });
              },
              svg: answer(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), {
                "content-type": "image/svg+xml",
              }),
              webp: answer(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "), {
                "content-type": "image/webp",
              }),
              failing: () => new Response("", { status: 500 }),
            };
            const tokens: Array<string> = [];
            for (const [name, respond] of Object.entries(refusals)) {
              yield* setImage(team, linus, picture(name));
              team.slack.addPicture(picture(name), respond);
              tokens.push((yield* tokenOf(team, linus)) ?? "");
            }
            const last = tokens.at(-1) ?? "";
            // The last token is still current: it is refused for its picture alone.
            assert.strictEqual(yield* lookUp(team, last), picture("failing"));
            yield* assertAllPlain(team, on, tokens, plain);

            // A refused fetch is kept a short while: asked again, Google is not.
            const asked = team.slack.picturesAsked.length;
            assert.deepStrictEqual(yield* seen(yield* on.fetchSlack(slackIconPath(last))), plain);
            assert.strictEqual(team.slack.picturesAsked.length, asked);
            const marker = entries.get(`${pictureCacheOrigin}${slackIconPath(last)}`);
            assert.strictEqual(marker?.headers.get("cache-control"), "public, max-age=300");
            assert.strictEqual(marker?.bytes.byteLength, 0);

            // The marker gone (its five minutes over), Google is asked again.
            entries.delete(`${pictureCacheOrigin}${slackIconPath(last)}`);
            team.slack.addPicture(picture("failing"), answer(tinyPng()));
            assert.strictEqual((yield* on.fetchSlack(slackIconPath(last))).status, 200);
            assert.strictEqual(team.slack.picturesAsked.length, asked + 1);
          }),
        fakeSlackSetUp,
        { iconCache: cache },
      );
    },
    timeout,
  );

  it.live(
    "answers a removed member's, an expired guest's, a path not a token, and a POST with the plain 404",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const on = team.withSetUp(botOn);
          const plain = yield* plainNotFound(on);
          const grace = team.grace.user.id;
          yield* setImage(team, grace, picture("grace"));
          team.slack.addPicture(picture("grace"), answer(tinyPng()));
          const removedToken = (yield* tokenOf(team, grace)) ?? "";
          const removed = yield* team.fetch(workspaceMemberPath(team.workspaceId, grace), {
            method: "DELETE",
            headers: { ...bearer(team.ada.token), "content-type": "application/json" },
          });
          assert.strictEqual(removed.status, 200);
          const mary = team.mary.user.id;
          yield* setImage(team, mary, picture("mary"));
          team.slack.addPicture(picture("mary"), answer(tinyPng()));
          const guestToken = (yield* tokenOf(team, mary)) ?? "";
          assert.strictEqual((yield* on.fetchSlack(slackIconPath(guestToken))).status, 200);
          yield* onDatabase(
            team.database,
            endGuestAccessForTests({ workspaceId: team.workspaceId, userId: mary }),
          ).pipe(Effect.orDie);
          yield* assertAllPlain(team, on, [removedToken, guestToken], plain);

          for (const path of [
            "/api/slack/icons/",
            "/api/slack/icons/short",
            `/api/slack/icons/${guestToken}/more`,
            `/api/slack/icons/${guestToken.slice(0, 20)}%0d%0aSet-Cookie:%20a=b`,
            `/api/slack/icons/${guestToken.slice(0, 20)}..`,
          ]) {
            assert.deepStrictEqual(yield* seen(yield* on.fetchSlack(path)), plain);
          }
          // Any method but GET and HEAD: Slack's fetch of an icon is a GET.
          const posted = yield* on.fetchSlack(slackIconPath(guestToken), { method: "POST" });
          assert.deepStrictEqual(yield* seen(posted), plain);
          // HEAD of a token not served: the plain 404's status and headers, no body.
          assert.deepStrictEqual(
            yield* seen(yield* on.fetchSlack(slackIconPath(guestToken), { method: "HEAD" })),
            { ...plain, body: "" },
          );
        }),
      ),
    timeout,
  );

  it.live(
    "with SLACK_BOT=off, or no Slack app, every token is the plain 404, and nothing is read or fetched",
    () => {
      const { cache, entries, matched } = memoryCache();
      return withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linus = team.linus.user.id;
            const address = picture("linus");
            yield* setImage(team, linus, address);
            team.slack.addPicture(address, answer(tinyPng()));
            const token = (yield* tokenOf(team, linus)) ?? "";
            const plain = yield* seen(yield* team.fetchSlack("/api/not-an-address"));

            // The harness's own server has the old settings: SLACK_BOT=off.
            assert.deepStrictEqual(
              yield* seen(yield* team.fetchSlack(slackIconPath(token))),
              plain,
            );
            assert.deepStrictEqual(
              yield* seen(
                yield* team.fetchSlack(slackIconPath(token), {
                  headers: bearer(team.ada.token),
                }),
              ),
              plain,
            );
            assert.isTrue(Option.isNone(yield* team.slackService.icon(token)));
            // HEAD too: the plain 404's status and headers, with no body.
            assert.deepStrictEqual(
              yield* seen(yield* team.fetchSlack(slackIconPath(token), { method: "HEAD" })),
              { ...plain, body: "" },
            );
            assert.deepStrictEqual(team.slack.picturesAsked, []);
            assert.deepStrictEqual(matched, []);

            // Turned on, then off again (a rollback): cached, yet not served.
            const on = team.withSetUp(botOn);
            assert.strictEqual((yield* on.fetchSlack(slackIconPath(token))).status, 200);
            assert.strictEqual(entries.size, 1);
            const usedBefore = matched.length;
            const off = team.withSetUp(fakeSlackSetUp);
            assert.deepStrictEqual(yield* seen(yield* off.fetchSlack(slackIconPath(token))), plain);
            assert.strictEqual(matched.length, usedBefore);
            assert.deepStrictEqual(team.slack.picturesAsked, [address]);
          }),
        fakeSlackSetUp,
        { iconCache: cache },
      );
    },
    timeout,
  );

  it.live(
    "a server without the Slack app answers the plain 404",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linus = team.linus.user.id;
            yield* setImage(team, linus, picture("linus"));
            team.slack.addPicture(picture("linus"), answer(tinyPng()));
            const token = (yield* tokenOf(team, linus)) ?? "";
            const plain = yield* seen(yield* team.fetchSlack("/api/not-an-address"));
            assert.deepStrictEqual(
              yield* seen(yield* team.fetchSlack(slackIconPath(token))),
              plain,
            );
            assert.deepStrictEqual(team.slack.picturesAsked, []);
          }),
        null,
      ),
    timeout,
  );

  it.live(
    "a database that does not answer is unavailable, never a 404 that could be kept",
    () =>
      Effect.gen(function* () {
        const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");
        const service = Slack.fromDatabase(yield* makeTestDatabase(closedPortUrl), {
          linkPreviews: LinkPreviews.none,
          publicOrigin: localServerOrigin,
          setUp: botOn,
          fetch: () => Promise.reject(new Error("no fetch here")),
          rooms: makeRecordingRooms().rooms,
          work: noSlackWork,
        });
        const failed = yield* Effect.flip(service.icon("AAAAAAAAAAAAAAAAAAAAAA"));
        assert.instanceOf(failed, WorkspacesUnavailable);
      }).pipe(Effect.scoped),
    timeout,
  );
});
