import { assert, describe, it } from "@effect/vitest";
import {
  ageSlackEmojiImportForTests,
  endSlackPausesForTests,
  fillCustomEmojiForTests,
} from "@zeke/db/testing";
import {
  CustomEmojiAdded,
  customEmojiImagePath,
  CustomEmojiList,
  InvalidWorkspaceRequest,
  maxCustomEmoji,
  SlackConnectStarted,
  SlackEmojiImport,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  SlackNotConnected,
  WorkspaceActionNotAllowed,
  workspaceEmojiAddPath,
  workspaceEmojiImportPath,
  workspaceEmojiItemPath,
  workspaceEmojiPath,
  workspaceSlackConnectPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { gifOf, imageAnswer, pngOf, svgBytes } from "./emojiImages.ts";
import { fakeGrantedScopes } from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The one-time import of a connected Slack workspace's custom emoji,
 * against the local Postgres and the local stand-in for Slack, whose emoji
 * host serves images made in code. The team: Ada owns it, Grace is an
 * admin, Linus a member, Mary a guest.
 */

const host = "https://emoji.slack-edge.com/T0000TEST1";
const withEmojiRead = `${fakeGrantedScopes},emoji:read`;

const status = (team: SlackTeam, session: TestSession) =>
  Effect.flatMap(
    team.fetchSlack(workspaceEmojiImportPath(team.workspaceId), {
      headers: bearer(session.token),
    }),
    (response) => expectJson(response, 200, SlackEmojiImport),
  );

const startRaw = (team: SlackTeam, session: TestSession) =>
  team.fetchSlack(
    workspaceEmojiImportPath(team.workspaceId),
    jsonRequest("POST", session.token, {}),
  );

const start = (team: SlackTeam, session: TestSession = team.ada) =>
  Effect.flatMap(startRaw(team, session), (response) =>
    expectJson(response, 200, SlackEmojiImport),
  );

const emojiList = (team: SlackTeam, session: TestSession = team.ada) =>
  Effect.flatMap(
    team.fetchSlack(workspaceEmojiPath(team.workspaceId), { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, CustomEmojiList),
  );

/** Ada connects the workspace, then her own account once more with `emoji:read`. */
const connectWithEmoji = (team: SlackTeam) =>
  Effect.gen(function* () {
    yield* connectWorkspace(team, team.ada);
    const own = yield* connectUntilCode(team, team.ada, team.slack.people.ada, undefined, {
      purpose: "own",
      scopes: withEmojiRead,
    });
    yield* finish(team, team.ada, own.finishCode);
  });

/** Serves an image at `address` on Slack's emoji host. */
const serve = (team: SlackTeam, address: string, bytes: Uint8Array, contentType = "image/png") =>
  team.slack.addPicture(address, () => imageAnswer(bytes, contentType));

describe("importing Slack's custom emoji", () => {
  it.live(
    "says where each person stands, and refuses gracefully until Slack allows reading the emoji",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* status(team, team.ada)).readiness, "not-connected");
          const linus = yield* status(team, team.linus);
          assert.isFalse(linus.canImport);
          assert.isNull(linus.readiness);
          yield* expectJson(yield* startRaw(team, team.linus), 403, WorkspaceActionNotAllowed);
          yield* expectJson(yield* startRaw(team, team.ada), 409, SlackNotConnected);

          yield* connectWorkspace(team, team.ada);
          assert.strictEqual((yield* status(team, team.ada)).readiness, "scope-needed");
          assert.strictEqual((yield* status(team, team.grace)).readiness, "account-needed");
          // A body past the usual cap is refused before it is read whole or
          // anything reaches Slack.
          const large = yield* team.fetchSlack(workspaceEmojiImportPath(team.workspaceId), {
            method: "POST",
            headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            body: JSON.stringify({ padding: "x".repeat(64 * 1024) }),
          });
          yield* expectJson(large, 400, InvalidWorkspaceRequest);
          const refused = yield* expectJson(
            yield* startRaw(team, team.ada),
            409,
            SlackEmojiScopeMissing,
          );
          assert.strictEqual(refused.reason, "scope");
          assert.include(refused.message, "nobody else needs to connect again");
          const noAccount = yield* expectJson(
            yield* startRaw(team, team.grace),
            409,
            SlackEmojiScopeMissing,
          );
          assert.strictEqual(noAccount.reason, "no-account");
          assert.notInclude(team.slack.calls, "emoji.list");

          // Only an owner's or admin's connection made for it asks for emoji:read.
          const askFor = (session: TestSession, emoji = true) =>
            Effect.gen(function* () {
              const started = yield* expectJson(
                yield* team.fetchSlack(
                  workspaceSlackConnectPath(team.workspaceId),
                  jsonRequest("POST", session.token, {
                    purpose: "own",
                    desktopBuild: "development",
                    ...(emoji ? { emoji: true } : {}),
                  }),
                ),
                200,
                SlackConnectStarted,
              );
              return new URL(started.authorizeUrl).searchParams.get("user_scope") ?? "";
            });
          assert.include((yield* askFor(team.grace)).split(","), "emoji:read");
          assert.notInclude((yield* askFor(team.linus)).split(","), "emoji:read");

          // Ada's account kept scopes without it, though Slack refuses too.
          const own = yield* connectUntilCode(team, team.ada, team.slack.people.ada, undefined, {
            purpose: "own",
            scopes: withEmojiRead,
          });
          yield* finish(team, team.ada, own.finishCode);
          assert.strictEqual((yield* status(team, team.ada)).readiness, "ready");
          // Connecting again without asking for it keeps asking for the
          // emoji:read she granted, so she does not lose it.
          assert.include((yield* askFor(team.ada, false)).split(","), "emoji:read");
          assert.notInclude((yield* askFor(team.grace, false)).split(","), "emoji:read");
          team.slack.setEmoji({});
          const done = yield* start(team);
          assert.strictEqual(done.run?.state, "done");
          assert.strictEqual(done.run?.total, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "adds Slack's emoji in the background with their aliases, leaving out clashes, bad names, hosts and images",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWithEmoji(team);
          // Linus's own :fern: comes first: it stays.
          yield* expectJson(
            yield* team.fetchSlack(workspaceEmojiAddPath(team.workspaceId, "fern"), {
              method: "POST",
              headers: { ...bearer(team.linus.token), "content-type": "application/octet-stream" },
              body: new Blob([pngOf(16, 16).slice()]),
            }),
            200,
            CustomEmojiAdded,
          );
          const fillers = Array.from(
            { length: 10 },
            (_, index) => `e${String(index).padStart(2, "0")}`,
          );
          const entries: Record<string, string> = {
            shipit: `${host}/shipit/1.png`,
            ship_it: "alias:shipit",
            yesyes: `${host}/yesyes/1.gif`,
            "yes-yes": "alias:yesyes",
            thumbs: "alias:thumbsup",
            fern: `${host}/fern/1.png`,
            Shouting: `${host}/shouting/1.png`,
            elsewhere: "https://example.com/emoji/elsewhere.png",
            moved: `${host}/moved/1.png`,
            "moved-off": `${host}/moved-off/1.png`,
            huge: `${host}/huge/1.png`,
            vector: `${host}/vector/1.svg`,
            broken: `${host}/broken/1.png`,
            wide: `${host}/wide/1.png`,
          };
          for (const name of fillers) {
            entries[name] = `${host}/${name}/1.png`;
            serve(team, entries[name] ?? "", pngOf(32, 32));
          }
          team.slack.setEmoji(entries);
          serve(team, `${host}/shipit/1.png`, pngOf(64, 64));
          serve(team, `${host}/yesyes/1.gif`, gifOf(32, 32, 3), "image/gif");
          team.slack.addPicture(
            `${host}/moved/1.png`,
            () => new Response("", { status: 302, headers: { location: `${host}/moved/2.png` } }),
          );
          serve(team, `${host}/moved/2.png`, pngOf(24, 24));
          team.slack.addPicture(
            `${host}/moved-off/1.png`,
            () =>
              new Response("", {
                status: 302,
                headers: { location: "https://example.com/emoji/off.png" },
              }),
          );
          serve(team, `${host}/huge/1.png`, pngOf(64, 64, { size: 256 * 1024 + 10 }));
          serve(team, `${host}/vector/1.svg`, svgBytes, "image/svg+xml");
          serve(team, `${host}/wide/1.png`, pngOf(1024, 16));
          team.recordedRooms.told.splice(0);

          const started = yield* start(team);
          assert.strictEqual(started.run?.state, "running");
          // Pressed again while it runs: answered as it is, nothing read again.
          yield* start(team);
          assert.strictEqual(team.slack.calls.filter((call) => call === "emoji.list").length, 1);
          assert.strictEqual(team.emojiQueued.length, 1);

          const steps = yield* team.takeEmojiImport();
          // Twenty emoji to fetch, ten a step.
          assert.isAtLeast(steps.length, 2, JSON.stringify(steps));
          assert.strictEqual(steps.at(-1)?.kind, "ended");

          const after = yield* status(team, team.ada);
          const run = after.run;
          assert.strictEqual(run?.state, "done");
          // shipit, yesyes, moved and the ten fillers.
          assert.strictEqual(run?.added, 13);
          assert.deepStrictEqual(run?.skipped, {
            clash: 1,
            name: 1,
            tooLarge: 1,
            unsupported: 4,
            limit: 0,
            failed: 1,
          });
          assert.strictEqual(run?.total, 21);
          assert.strictEqual(run?.settled, 21);
          assert.sameDeepMembers(
            [...(run?.leftOut ?? [])],
            [
              { name: "fern", reason: "clash" },
              { name: "Shouting", reason: "name" },
              { name: "elsewhere", reason: "unsupported" },
              { name: "moved-off", reason: "unsupported" },
              { name: "huge", reason: "too-large" },
              { name: "vector", reason: "unsupported" },
              { name: "wide", reason: "unsupported" },
              { name: "broken", reason: "failed" },
            ],
          );
          // Never anything off Slack's emoji host.
          assert.isTrue(
            team.slack.picturesAsked.every((address) =>
              address.startsWith("https://emoji.slack-edge.com/"),
            ),
          );

          const listed = yield* emojiList(team, team.mary);
          const byName = new Map(listed.emoji.map((emoji) => [emoji.name, emoji]));
          assert.deepInclude(byName.get("shipit"), {
            aliases: ["ship_it"],
            source: "slack",
            addedBy: null,
            animated: false,
          });
          assert.deepInclude(byName.get("yesyes"), { aliases: ["yes-yes"], animated: true });
          assert.strictEqual(byName.get("fern")?.source, "zeke");
          assert.isFalse(byName.has("thumbs"));
          // Only owners and admins remove an imported emoji.
          assert.isFalse(
            (yield* emojiList(team, team.linus)).emoji.find((e) => e.name === "shipit")?.canRemove,
          );
          const picture = yield* team.fetchSlack(
            customEmojiImagePath(team.workspaceId, byName.get("shipit")?.id ?? ""),
            { headers: bearer(team.mary.token) },
          );
          assert.strictEqual(picture.status, 200);
          assert.deepStrictEqual(
            new Uint8Array(yield* Effect.promise(() => picture.arrayBuffer())),
            pngOf(64, 64),
          );
          // The rooms heard the emoji land.
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "CustomEmojiChanged"),
          );
          // No log line names an emoji or an address.
          const logs = team.logLines.join("\n");
          for (const secret of ["shipit", "yesyes", "emoji.slack-edge.com", "example.com"]) {
            assert.notInclude(logs, secret);
          }

          // Pressed again later: only what is new comes, and Slack's new alias
          // of an emoji imported before becomes its other name.
          team.slack.setEmoji({
            ...entries,
            newbie: `${host}/newbie/1.png`,
            "ship-it-again": "alias:shipit",
          });
          serve(team, `${host}/newbie/1.png`, pngOf(16, 16));
          const again = yield* start(team);
          assert.strictEqual(again.run?.state, "running");
          yield* team.takeEmojiImport();
          const second = (yield* status(team, team.ada)).run;
          assert.strictEqual(second?.added, 1);
          // The ones left out before are looked at again; what came is not.
          assert.strictEqual(second?.total, 9);
          const relisted = new Map(
            (yield* emojiList(team)).emoji.map((emoji) => [emoji.name, emoji]),
          );
          assert.isTrue(relisted.has("newbie"));
          assert.deepStrictEqual(relisted.get("shipit")?.aliases, ["ship-it-again", "ship_it"]);

          // Ada removes shipit; Import again never brings it back, nor its aliases.
          const removed = yield* team.fetchSlack(
            workspaceEmojiItemPath(team.workspaceId, relisted.get("shipit")?.id ?? ""),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(removed.status, 200);
          yield* start(team);
          yield* team.takeEmojiImport();
          const third = (yield* status(team, team.ada)).run;
          assert.strictEqual(third?.state, "done");
          assert.strictEqual(third?.added, 0);
          // Only the ones left out before are looked at again.
          assert.strictEqual(third?.total, 8);
          const names = new Set(
            (yield* emojiList(team)).emoji.flatMap((e) => [e.name, ...e.aliases]),
          );
          for (const name of ["shipit", "ship_it", "ship-it-again"]) {
            assert.isFalse(names.has(name), name);
          }
          assert.isTrue(names.has("newbie"));
        }),
      ),
    timeout * 2,
  );

  it.live(
    "waits out Slack's rate limits, on the list and on the images, and goes on where it stopped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWithEmoji(team);
          team.slack.setEmoji({
            "first-one": `${host}/first/1.png`,
            "second-one": `${host}/second/1.png`,
          });
          serve(team, `${host}/second/1.png`, pngOf(16, 16));
          team.slack.rateLimitNext("emoji.list", 40);
          const limited = yield* expectJson(
            yield* startRaw(team, team.ada),
            429,
            SlackEmojiTryLater,
          );
          assert.isAtLeast(limited.retryAfterSeconds, 39);
          // Paused for the workspace: Slack is not asked again meanwhile.
          yield* expectJson(yield* startRaw(team, team.grace), 409, SlackEmojiScopeMissing);
          const calls = team.slack.calls.filter((call) => call === "emoji.list").length;
          yield* expectJson(yield* startRaw(team, team.ada), 429, SlackEmojiTryLater);
          assert.strictEqual(
            team.slack.calls.filter((call) => call === "emoji.list").length,
            calls,
          );
          yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));

          // The host asks to wait for the first image: the step comes back later.
          let asked = 0;
          team.slack.addPicture(`${host}/first/1.png`, () => {
            asked += 1;
            return asked === 1
              ? new Response("", { status: 429, headers: { "retry-after": "7" } })
              : imageAnswer(pngOf(16, 16));
          });
          const begun = yield* start(team);
          assert.strictEqual(begun.run?.state, "running");
          const first = yield* team.takeEmojiImport(1);
          assert.deepStrictEqual(first, [{ kind: "retry", seconds: 7 }]);
          assert.strictEqual((yield* status(team, team.ada)).run?.settled, 0);
          // The queue retries the message; the sweep also sends an import that stopped moving.
          yield* onDatabase(team.database, ageSlackEmojiImportForTests(team.workspaceId, 30));
          yield* team.slackService.sweepHistory;
          assert.strictEqual(team.emojiQueued.length, 1);
          yield* team.takeEmojiImport();
          const done = (yield* status(team, team.ada)).run;
          assert.strictEqual(done?.state, "done");
          assert.strictEqual(done?.added, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "tries again on Import again an emoji whose bytes failed to store, never one an admin removed",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWithEmoji(team);
          team.slack.setEmoji({
            flaky: `${host}/flaky/1.png`,
            keeper: `${host}/keeper/1.png`,
          });
          serve(team, `${host}/flaky/1.png`, pngOf(16, 16));
          serve(team, `${host}/keeper/1.png`, pngOf(16, 16));
          // The store refuses the first write: flaky's row was added (and its
          // name noted as Slack's) before its bytes failed.
          team.files.failNext("put");
          yield* start(team);
          yield* team.takeEmojiImport();
          const first = (yield* status(team, team.ada)).run;
          assert.strictEqual(first?.added, 1);
          assert.strictEqual(first?.skipped.failed, 1);
          const namesOf = () =>
            Effect.map(emojiList(team), (list) => list.emoji.map((emoji) => emoji.name).toSorted());
          assert.deepStrictEqual(yield* namesOf(), ["keeper"]);

          // Import again: the failed one comes in.
          yield* start(team);
          yield* team.takeEmojiImport();
          assert.strictEqual((yield* status(team, team.ada)).run?.added, 1);
          assert.deepStrictEqual(yield* namesOf(), ["flaky", "keeper"]);

          // Grace (an admin) removes keeper: Import again leaves it out.
          const keeper = (yield* emojiList(team)).emoji.find((emoji) => emoji.name === "keeper");
          const removed = yield* team.fetchSlack(
            workspaceEmojiItemPath(team.workspaceId, keeper?.id ?? ""),
            { method: "DELETE", headers: jsonHeaders(team.grace.token) },
          );
          assert.strictEqual(removed.status, 200);
          const again = yield* start(team);
          assert.strictEqual(again.run?.state, "done");
          assert.strictEqual(again.run?.total, 0);
          assert.deepStrictEqual(yield* namesOf(), ["flaky"]);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "stops at the workspace's limit",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectWithEmoji(team);
          yield* onDatabase(
            team.database,
            fillCustomEmojiForTests(team.workspaceId, maxCustomEmoji - 2),
          );
          team.slack.setEmoji({
            aa: `${host}/aa/1.png`,
            bb: `${host}/bb/1.png`,
            cc: `${host}/cc/1.png`,
          });
          for (const name of ["aa", "bb", "cc"]) {
            serve(team, `${host}/${name}/1.png`, pngOf(16, 16));
          }
          yield* start(team);
          yield* team.takeEmojiImport();
          const run = (yield* status(team, team.ada)).run;
          assert.strictEqual(run?.added, 2);
          assert.strictEqual(run?.skipped.limit, 1);
          assert.deepStrictEqual(run?.leftOut, [{ name: "cc", reason: "limit" }]);
        }),
      ),
    timeout * 3,
  );
});
