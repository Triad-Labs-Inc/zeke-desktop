import { assert, describe, it } from "@effect/vitest";
import { findSlackBotToken } from "@zeke/db";
import {
  SlackConnection,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  Workspace,
  workspaceSlackConnectPath,
  workspaceSlackDisconnectPath,
  workspaceSlackPath,
  workspacesPath,
} from "@zeke/shared";
import { Effect, Option, Redacted } from "effect";
import { makeSlackApi } from "../src/slack/slackApi.ts";
import {
  slackBotInviteScopes,
  slackBotScopes,
  slackReadMarkScopes,
  slackRequiredUserScopes,
} from "../src/slack/slackOAuth.ts";
import { decryptToken, importTokenKey } from "../src/slack/slackTokens.ts";
import {
  type FakeBotApproval,
  fakeBotId,
  fakeBotUserId,
  fakeSlackApp,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import {
  callback,
  finish,
  pageCode,
  redirectUri,
  type SlackTeam,
  slackChangedFor,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  timeout,
} from "./testRoutes.ts";

/**
 * The Zeke Sync bot's first layer against the local Postgres and
 * the local stand-in for Slack: `SLACK_BOT` and the authorize address, the
 * bot's grant held and stored (rotation refused, the same bot replaced in
 * place), its token's encryption, `tokens_revoked` naming the bot, the bot
 * token revoked at Slack with a disconnect, an uninstall and the last user
 * token, the view's optional keys, and, first, the server with
 * `SLACK_BOT=off` and the settings file from before the bot behaving
 * exactly as before.
 */

const botOn = { ...fakeSlackSetUp, botOn: true };

/** Presses Connect (or Approve) as `session` and answers Slack's address, read. */
const start = (
  team: SlackTeam,
  session: TestSession,
  purpose: "workspace" | "own",
  workspaceId = team.workspaceId,
) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackConnectPath(workspaceId),
      jsonRequest("POST", session.token, { purpose, desktopBuild: "development" }),
    );
    const started = yield* expectJson(response, 200, SlackConnectStarted);
    const url = new URL(started.authorizeUrl);
    return {
      state: url.searchParams.get("state") ?? "",
      scope: url.searchParams.get("scope"),
      userScope: url.searchParams.get("user_scope"),
      team: url.searchParams.get("team"),
      keys: [...url.searchParams.keys()],
    };
  });

/** Approves at Slack (with the bot when `bot` is given) and answers the callback page's status and HTML. */
const approveAndReturn = (
  team: SlackTeam,
  state: string,
  person: { readonly id: string; readonly teamId: string },
  bot?: FakeBotApproval,
) =>
  Effect.gen(function* () {
    const page = yield* callback(team, {
      code: team.slack.approve(person, redirectUri, undefined, bot),
      state,
    });
    return { status: page.status, html: yield* bodyText(page) };
  });

/** Connects (or approves the bot) as `session`, all the way, the bot asked for when on. */
const connectWithBot = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  purpose: "workspace" | "own" = "workspace",
  bot: FakeBotApproval | undefined = {},
) =>
  Effect.gen(function* () {
    const { state } = yield* start(team, session, purpose);
    const { status, html } = yield* approveAndReturn(team, state, person, bot);
    assert.strictEqual(status, 200);
    const { code } = pageCode(html);
    assert.notStrictEqual(code, "");
    return yield* expectJson(yield* finish(team, session, code), 200, SlackConnectFinished);
  });

/** The connection as `session` sees it: decoded, and the raw body. */
const view = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const raw = yield* bodyText(response.clone());
    return { connection: yield* expectJson(response, 200, SlackConnection), raw };
  });

const revokedEvent = (
  team: SlackTeam,
  userIds: ReadonlyArray<string>,
  botUserIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(
        slackEvents.tokensRevoked(team.slack.teams.test.id, userIds, botUserIds),
      ),
    );
    assert.strictEqual(response.status, 200);
  });

describe("with SLACK_BOT=off and the settings file from before the bot", () => {
  it.live(
    "Slack works exactly as before: no scope=, no team hint for the workspace, no bot keys, nothing kept of a bot",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const workspace = yield* start(team, team.ada, "workspace");
          assert.isNull(workspace.scope);
          assert.isNull(workspace.team);
          assert.deepStrictEqual(workspace.keys, [
            "client_id",
            "user_scope",
            "state",
            "redirect_uri",
          ]);
          assert.strictEqual(
            workspace.userScope,
            [...slackRequiredUserScopes, ...slackReadMarkScopes].join(","),
          );
          // The grant of the old settings file: a user token alone.
          const { html } = yield* approveAndReturn(
            team,
            workspace.state,
            team.slack.people.ada,
            undefined,
          );
          yield* expectJson(
            yield* finish(team, team.ada, pageCode(html).code),
            200,
            SlackConnectFinished,
          );

          // Connected again (an owner reconnecting): still no hint, no scope=.
          const again = yield* start(team, team.ada, "workspace");
          assert.isNull(again.scope);
          assert.isNull(again.team);
          const own = yield* start(team, team.linus, "own");
          assert.isNull(own.scope);
          assert.strictEqual(own.team, team.slack.teams.test.id);
          assert.notInclude(own.userScope ?? "", "groups:write.invites");

          // No bot key in the view, an admin's included: nothing promises the bot.
          for (const session of [team.ada, team.grace, team.linus]) {
            const { connection, raw } = yield* view(team, session);
            assert.strictEqual(connection.workspace?.status, "connected");
            assert.notInclude(raw, '"bot"');
            assert.notInclude(raw, "canApproveBot");
            assert.notProperty(connection.workspace ?? {}, "bot");
          }

          // A bot token Slack gave anyway is not kept: queued and revoked at Slack.
          const unasked = yield* start(team, team.ada, "workspace");
          const page = yield* approveAndReturn(team, unasked.state, team.slack.people.ada, {});
          yield* finish(team, team.ada, pageCode(page.html).code);
          assert.isUndefined(team.slack.botTokenOf(team.slack.teams.test.id));
          assert.notInclude((yield* view(team, team.ada)).raw, '"bot"');

          // tokens_revoked as before, an empty bot list included.
          yield* revokedEvent(team, [team.slack.people.ada.id], []);
          const { connection } = yield* view(team, team.ada);
          assert.strictEqual(connection.account?.status, "revoked");
          assert.strictEqual(connection.workspace?.status, "disconnected");

          // An answer with the bot's fields as null is a user-only grant.
          team.slack.answerNullBotFields();
          const nulls = yield* start(team, team.ada, "workspace");
          const nullPage = yield* approveAndReturn(team, nulls.state, team.slack.people.ada);
          assert.strictEqual(nullPage.status, 200);
          const reconnected = yield* expectJson(
            yield* finish(team, team.ada, pageCode(nullPage.html).code),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(reconnected.connection.workspace?.status, "connected");
          assert.notProperty(reconnected.connection.workspace ?? {}, "bot");
          assert.isUndefined(team.slack.botTokenOf(team.slack.teams.test.id));
        }),
      ),
    timeout,
  );

  it.live(
    "with SLACK_BOT=off, an unasked bot token with no bot_user_id whose auth.test fails is revoked at once",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          // The person's auth.test is the first; the bot's the second.
          team.slack.rateLimitCall("auth.test", 2, 1);
          const { state } = yield* start(team, team.ada, "workspace");
          const page = yield* approveAndReturn(team, state, team.slack.people.ada, {
            omitBotUserId: true,
          });
          yield* expectJson(
            yield* finish(team, team.ada, pageCode(page.html).code),
            200,
            SlackConnectFinished,
          );
          assert.isUndefined(team.slack.botTokenOf(teamId));
          assert.notInclude((yield* view(team, team.ada)).raw, '"bot"');
        }),
      ),
    timeout,
  );
});

describe("with SLACK_BOT=on", () => {
  it.live(
    "a workspace connection asks scope= and the bot's invite, an own one never scope=; Approve names the connected team",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const first = yield* start(team, team.ada, "workspace");
            assert.strictEqual(first.scope, slackBotScopes.join(","));
            assert.strictEqual(
              first.userScope,
              [...slackRequiredUserScopes, ...slackReadMarkScopes, ...slackBotInviteScopes].join(
                ",",
              ),
            );
            assert.isNull(first.team);
            yield* connectWithBot(team, team.ada, team.slack.people.ada);

            const approve = yield* start(team, team.grace, "workspace");
            assert.strictEqual(approve.scope, slackBotScopes.join(","));
            assert.strictEqual(approve.team, team.slack.teams.test.id);
            const own = yield* start(team, team.linus, "own");
            assert.isNull(own.scope);
            assert.include(own.userScope ?? "", "groups:write.invites");
            assert.strictEqual(own.team, team.slack.teams.test.id);
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "the bot's grant is stored ready, encrypted for the workspace and the team; the view says so; approving again keeps the same token",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const before = yield* view(team, team.ada);
            assert.isNull(before.connection.workspace);

            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            const teamId = team.slack.teams.test.id;
            const botToken = team.slack.botTokenOf(teamId) ?? "";
            assert.notStrictEqual(botToken, "");

            const ada = (yield* view(team, team.ada)).connection.workspace;
            assert.deepStrictEqual(ada?.bot, { state: "ready", approvedByName: "Ada" });
            assert.isTrue(ada?.canApproveBot);
            assert.isTrue((yield* view(team, team.grace)).connection.workspace?.canApproveBot);
            const linus = yield* view(team, team.linus);
            assert.deepStrictEqual(linus.connection.workspace?.bot, {
              state: "ready",
              approvedByName: "Ada",
            });
            assert.notInclude(linus.raw, "canApproveBot");

            // Stored encrypted, bound to the workspace and the team.
            const row = yield* onDatabase(team.database, findSlackBotToken(team.workspaceId));
            assert.strictEqual(row?.botUserId, fakeBotUserId(teamId));
            assert.strictEqual(row?.slackTeamId, teamId);
            const stored = row?.token ?? {
              ciphertext: new Uint8Array(),
              iv: new Uint8Array(),
              keyVersion: 0,
            };
            assert.notInclude(new TextDecoder().decode(stored.ciphertext), "fake-bot-token");
            const key = yield* Effect.promise(() => importTokenKey(fakeSlackSetUp.tokenKeyBytes));
            assert.strictEqual(
              yield* decryptToken(key, stored, {
                kind: "bot",
                workspaceId: team.workspaceId,
                slackTeamId: teamId,
              }),
              botToken,
            );
            assert.isTrue(
              Option.isNone(
                yield* Effect.option(
                  decryptToken(key, stored, {
                    workspaceId: team.workspaceId,
                    userId: team.ada.user.id,
                  }),
                ),
              ),
            );

            // The service calls Slack as the bot with it.
            const asBot = yield* team.slackService.withBotToken(team.workspaceId, (token) =>
              Effect.succeed(Redacted.value(token)),
            );
            assert.deepStrictEqual(asBot, Option.some(botToken));

            // Grace approves again: the same bot user, replaced in place, nothing revoked.
            yield* connectWithBot(team, team.grace, team.slack.people.linus);
            assert.strictEqual(team.slack.botTokenOf(teamId), botToken);
            assert.deepStrictEqual((yield* view(team, team.linus)).connection.workspace?.bot, {
              state: "ready",
              approvedByName: "Grace",
            });
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a grant with token rotation is refused, and both its tokens are revoked at Slack",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const { state } = yield* start(team, team.ada, "workspace");
            const page = yield* approveAndReturn(team, state, team.slack.people.ada, {
              rotating: true,
            });
            assert.strictEqual(page.status, 400);
            assert.strictEqual(pageCode(page.html).code, "");
            assert.deepStrictEqual(team.slack.liveTokens(), []);
            assert.strictEqual(team.slack.issuedTokens().length, 2);
            assert.isNull((yield* view(team, team.ada)).connection.workspace);
            assert.isTrue(team.logLines.some((line) => line.includes("token rotation is on")));
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a bot grant without bot_user_id takes auth.test's; an own connection's bot token is queued and kept at Slack while the bot is ready",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectWithBot(team, team.ada, team.slack.people.ada, "workspace", {
              omitBotUserId: true,
            });
            const teamId = team.slack.teams.test.id;
            const botToken = team.slack.botTokenOf(teamId);
            assert.isDefined(botToken);
            assert.strictEqual(
              (yield* view(team, team.ada)).connection.workspace?.bot?.state,
              "ready",
            );
            // Linus's own connection comes back with the team's bot token
            // (asked or not): queued, then forgotten by the claim, since that
            // bot is ready here.
            yield* connectWithBot(team, team.linus, team.slack.people.linus, "own", {});
            assert.strictEqual(team.slack.botTokenOf(teamId), botToken);
            assert.isTrue(team.logLines.some((line) => line.includes("kept at Slack")));
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "tokens_revoked naming the bot ends the bot alone; the workspace and the accounts stay, and the room is told",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            const teamId = team.slack.teams.test.id;
            const told = slackChangedFor(team).length;
            yield* revokedEvent(team, [], [fakeBotUserId(teamId)]);
            const { connection } = yield* view(team, team.ada);
            assert.strictEqual(connection.workspace?.status, "connected");
            assert.deepStrictEqual(connection.workspace?.bot, { state: "revoked" });
            assert.isTrue(connection.workspace?.canApproveBot);
            assert.strictEqual(connection.account?.status, "connected");
            assert.strictEqual(slackChangedFor(team).length, told + 1);
            assert.isTrue(
              Option.isNone(
                yield* team.slackService.withBotToken(team.workspaceId, () => Effect.succeed(1)),
              ),
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a disconnect, an uninstall and the last user token revoke the bot's token at Slack",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            assert.isDefined(team.slack.botTokenOf(teamId));
            const disconnected = yield* team.fetchSlack(
              workspaceSlackDisconnectPath(team.workspaceId),
              { method: "POST", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(disconnected.status, 200);
            assert.isUndefined(team.slack.botTokenOf(teamId));
            const afterDisconnect = (yield* view(team, team.ada)).connection.workspace;
            assert.deepStrictEqual(afterDisconnect?.bot, { state: "revoked" });
            assert.notProperty(afterDisconnect ?? {}, "canApproveBot");

            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            assert.isDefined(team.slack.botTokenOf(teamId));
            const uninstalled = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(slackEvents.appUninstalled(teamId)),
            );
            assert.strictEqual(uninstalled.status, 200);
            assert.isUndefined(team.slack.botTokenOf(teamId));

            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            assert.isDefined(team.slack.botTokenOf(teamId));
            yield* revokedEvent(team, [team.slack.people.ada.id], []);
            assert.isUndefined(team.slack.botTokenOf(teamId));
            const last = (yield* view(team, team.ada)).connection.workspace;
            assert.strictEqual(last?.status, "disconnected");
            assert.deepStrictEqual(last?.bot, { state: "revoked" });
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a bot token Slack says is dead, or that no longer decrypts, turns the bot revoked and is queued",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            team.slack.revokeToken(team.slack.botTokenOf(teamId) ?? "");
            const slackApi = makeSlackApi(team.slack.fetch);
            const asBot = yield* Effect.exit(
              team.slackService.withBotToken(team.workspaceId, (token) => slackApi.testAuth(token)),
            );
            assert.include(String(asBot), "SlackTokenRevoked");
            assert.deepStrictEqual((yield* view(team, team.ada)).connection.workspace?.bot, {
              state: "revoked",
            });
            assert.isTrue(team.logLines.some((line) => line.includes("bot token is dead")));

            // Approved again, then read with another key: revoked as unreadable.
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            const otherKey = team.withSetUp({
              ...botOn,
              tokenKeyBytes: new Uint8Array(32).fill(0x2b),
            });
            const response = yield* otherKey.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            });
            const seen = yield* expectJson(response, 200, SlackConnection);
            assert.deepStrictEqual(seen.workspace?.bot, { state: "revoked" });
            assert.isTrue(
              team.logLines.some((line) => line.includes("bot token no longer decrypts")),
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "the logs hold no bot token, bot id or app id",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            yield* revokedEvent(team, [], [fakeBotUserId(teamId)]);
            const { state } = yield* start(team, team.ada, "workspace");
            yield* approveAndReturn(team, state, team.slack.people.ada, { rotating: true });
            const logs = team.logLines.join("\n");
            for (const secret of [
              ...team.slack.issuedTokens(),
              fakeBotUserId(teamId),
              fakeBotId(teamId),
              "A0000TEST1",
              teamId,
            ]) {
              assert.notInclude(logs, secret);
            }
            assert.notInclude(logs, fakeSlackApp.clientSecret);
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "tokens_revoked and app_uninstalled delivered twice (as a user event and a bot event) change nothing the second time",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            yield* connectWithBot(team, team.linus, team.slack.people.linus, "own", undefined);

            const told = slackChangedFor(team).length;
            yield* revokedEvent(team, [team.slack.people.linus.id], [fakeBotUserId(teamId)]);
            const once = yield* view(team, team.ada);
            const toldOnce = slackChangedFor(team).length;
            assert.strictEqual(toldOnce, told + 1);
            yield* revokedEvent(team, [team.slack.people.linus.id], [fakeBotUserId(teamId)]);
            const twice = yield* view(team, team.ada);
            assert.deepStrictEqual(twice.raw, once.raw);
            assert.strictEqual(slackChangedFor(team).length, toldOnce);
            assert.strictEqual(once.connection.workspace?.status, "connected");
            assert.deepStrictEqual(once.connection.workspace?.bot, { state: "revoked" });

            const uninstall = () =>
              Effect.gen(function* () {
                const response = yield* team.fetchSlack(
                  slackEventsPath,
                  yield* signedEventRequest(slackEvents.appUninstalled(teamId)),
                );
                assert.strictEqual(response.status, 200);
              });
            yield* uninstall();
            const gone = yield* view(team, team.ada);
            const toldGone = slackChangedFor(team).length;
            assert.strictEqual(gone.connection.workspace?.status, "disconnected");
            yield* uninstall();
            assert.deepStrictEqual((yield* view(team, team.ada)).raw, gone.raw);
            assert.strictEqual(slackChangedFor(team).length, toldGone);
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a bot token whose team or bot user is unknown is revoked at once, unless it is the token this workspace's bot holds",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const authTests = () =>
              team.slack.callers.filter((call) => call.method === "auth.test").length;
            // This workspace's bot, ready.
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            const botToken = team.slack.botTokenOf(teamId);
            assert.isDefined(botToken);

            // Linus's own connection comes back with that same bot token, no
            // bot_user_id, and auth.test of it fails: it is the token held
            // here, so it is left alone.
            team.slack.rateLimitCall("auth.test", authTests() + 2, 1);
            yield* connectWithBot(team, team.linus, team.slack.people.linus, "own", {
              omitBotUserId: true,
            });
            assert.strictEqual(team.slack.botTokenOf(teamId), botToken);
            // Neither queued (the claim would say it kept it) nor revoked.
            assert.isFalse(team.logLines.some((line) => line.includes("kept at Slack")));
            assert.isFalse(team.logLines.some((line) => line.includes("revoked at once")));

            // Disconnected (the bot token is revoked), then an Enterprise
            // install with a bot: no team, so its new bot token is revoked
            // at once, and its person's token is queued as before.
            const disconnected = yield* team.fetchSlack(
              workspaceSlackDisconnectPath(team.workspaceId),
              { method: "POST", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(disconnected.status, 200);
            assert.isUndefined(team.slack.botTokenOf(teamId));
            team.slack.answerAsEnterpriseInstall();
            const { state } = yield* start(team, team.ada, "workspace");
            const page = yield* approveAndReturn(team, state, team.slack.people.ada, {});
            assert.strictEqual(pageCode(page.html).code, "");
            assert.isUndefined(team.slack.botTokenOf(teamId));
            assert.deepStrictEqual(team.slack.liveTokens(), []);
            assert.isTrue(
              team.logLines.some((line) =>
                line.includes("cannot be queued; it is revoked at once"),
              ),
            );
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a bot token that cannot be queued is left alone when it is the token another Zeke workspace's ready bot holds",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* connectWithBot(team, team.ada, team.slack.people.ada);
            const botToken = team.slack.botTokenOf(teamId);
            assert.isDefined(botToken);
            // Eve's own Zeke workspace tries the same Slack team: Slack hands
            // back that installation's bot token, with no bot_user_id, and
            // auth.test of it fails.
            const other = yield* expectJson(
              yield* team.fetchSlack(
                workspacesPath,
                jsonRequest("POST", team.eve.token, { name: "Other" }),
              ),
              200,
              Workspace,
            );
            const authTests = team.slack.callers.filter(
              (call) => call.method === "auth.test",
            ).length;
            team.slack.rateLimitCall("auth.test", authTests + 2, 1);
            const { state } = yield* start(team, team.eve, "workspace", other.id);
            const page = yield* approveAndReturn(team, state, team.slack.people.linus, {
              omitBotUserId: true,
            });
            // Refused (the bot it was given cannot be identified), its
            // person's token queued; the bot token is the first workspace's,
            // so it is not revoked and that bot still works.
            assert.strictEqual(page.status, 400);
            assert.strictEqual(team.slack.botTokenOf(teamId), botToken);
            assert.isFalse(team.logLines.some((line) => line.includes("revoked at once")));
            assert.deepStrictEqual(
              (yield* view(team, team.ada)).connection.workspace?.bot?.state,
              "ready",
            );
          }),
        botOn,
      ),
    timeout,
  );
});
