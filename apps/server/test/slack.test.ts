import { assert, describe, it } from "@effect/vitest";
import { findWorkspaceMember } from "@zeke/db";
import { expireSlackConnectAttemptsForTests, makeSlackRevokesDueForTests } from "@zeke/db/testing";
import {
  leaveWorkspacePath,
  localServerOrigin,
  SlackAlreadyConnected,
  SlackConnection,
  SlackConnectFinished,
  SlackConnectNotFound,
  SlackConnectStarted,
  slackEventsPath,
  SlackTeamTaken,
  SlackTooManyAttempts,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceMemberPath,
  WorkspaceNotFound,
  workspaceSlackConnectPath,
  workspaceSlackDisconnectPath,
  workspaceSlackPath,
  workspacesPath,
} from "@zeke/shared";
import { Effect, Exit, Option } from "effect";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { makeSlackApi } from "../src/slack/slackApi.ts";
import { slackRequiredUserScopes } from "../src/slack/slackOAuth.ts";
import { noSlackWork } from "../src/slack/slackWork.ts";
import { fakeSlackApp, fakeSlackSetUp, signedEventRequest, slackEvents } from "./fakeSlack.ts";
import {
  callback,
  connectUntilCode,
  finish,
  pageCode,
  redirectUri,
  slackChangedFor,
  startConnect,
  withSlackTeam,
} from "./slackTestTeam.ts";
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
 * The Slack bridge's first layer against the local Postgres and the local
 * stand-in for Slack: the events address (its body cap, signature,
 * timestamp, `url_verification`, and the two events it acts on), the whole
 * connect flow and who may take each step, disconnecting, and the logs,
 * which must hold no token, code, name or id.
 */

describe("the events address", () => {
  it.live(
    "answers url_verification only when signed and fresh, and refuses a large body unread",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const challenge = "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P";
          const good = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.urlVerification(challenge)),
          );
          assert.strictEqual(good.status, 200);
          assert.match(good.headers.get("content-type") ?? "", /application\/json/);
          assert.deepStrictEqual(yield* Effect.promise(() => good.json()), { challenge });

          const unsigned = yield* team.fetchSlack(slackEventsPath, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(slackEvents.urlVerification(challenge)),
          });
          assert.strictEqual(unsigned.status, 401);

          const wrongSecret = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.urlVerification(challenge), {
              signingSecret: "another-secret",
            }),
          );
          assert.strictEqual(wrongSecret.status, 401);

          const stale = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.urlVerification(challenge), {
              timestamp: Math.floor(Date.now() / 1000) - 6 * 60,
            }),
          );
          assert.strictEqual(stale.status, 401);

          // A body changed after signing.
          const signed = yield* signedEventRequest(slackEvents.urlVerification(challenge));
          const tampered = yield* team.fetchSlack(slackEventsPath, {
            ...signed,
            body: JSON.stringify(slackEvents.urlVerification("another")),
          });
          assert.strictEqual(tampered.status, 401);

          const large = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest({ type: "event_callback", padding: "x".repeat(300 * 1024) }),
          );
          assert.strictEqual(large.status, 413);

          // The same with no content-length, streamed: the cap stops the read.
          const streamed = yield* signedEventRequest({
            type: "event_callback",
            padding: "x".repeat(300 * 1024),
          });
          const bytes = new TextEncoder().encode(streamed.body);
          const headers = new Headers(streamed.headers);
          headers.delete("content-length");
          const unsized = yield* team.fetchSlack(slackEventsPath, {
            method: "POST",
            headers,
            body: new ReadableStream({
              start: (controller) => {
                for (let at = 0; at < bytes.length; at += 16 * 1024) {
                  controller.enqueue(bytes.slice(at, at + 16 * 1024));
                }
                controller.close();
              },
            }),
            duplex: "half",
          } as RequestInit);
          assert.strictEqual(unsized.status, 413);
        }),
      ),
    timeout,
  );

  it.live(
    "answers every other signed event with 200 and stores nothing, and is not there without the app",
    () =>
      Effect.gen(function* () {
        yield* withSlackTeam((team) =>
          Effect.gen(function* () {
            const reaction = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(slackEvents.reactionAdded(team.slack.teams.test.id)),
            );
            assert.strictEqual(reaction.status, 200);
            assert.strictEqual(yield* bodyText(reaction), "");
            const unknownTeam = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(slackEvents.appUninstalled("T0000NOBODY")),
            );
            assert.strictEqual(unknownTeam.status, 200);
            assert.deepStrictEqual(slackChangedFor(team), []);
          }),
        );
        yield* withSlackTeam(
          (team) =>
            Effect.gen(function* () {
              const response = yield* team.fetchSlack(
                slackEventsPath,
                yield* signedEventRequest(slackEvents.urlVerification("x")),
              );
              assert.strictEqual(response.status, 404);
            }),
          null,
        );
      }),
    timeout,
  );
});

describe("connecting a workspace", () => {
  it.live(
    "connects through the browser and the starter's own app, once, and tells the room",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const before = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.deepStrictEqual(before, {
            _tag: "SlackConnection",
            available: true,
            people: null,
            channels: null,
            workspace: null,
            account: null,
          });

          const { state, finishCode } = yield* connectUntilCode(team, team.grace);
          assert.deepStrictEqual(team.slack.calls, ["oauth.v2.access", "auth.test"]);
          assert.deepStrictEqual(slackChangedFor(team), []);

          // Someone else's app, even an owner's, cannot finish it.
          const otherFinish = yield* finish(team, team.ada, finishCode);
          yield* expectJson(otherFinish, 404, SlackConnectNotFound);

          const finished = yield* expectJson(
            yield* finish(team, team.grace, finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(finished.workspaceId, team.workspaceId);
          assert.strictEqual(finished.connection.workspace?.status, "connected");
          assert.strictEqual(finished.connection.workspace?.teamName, team.slack.teams.test.name);
          assert.strictEqual(finished.connection.workspace?.connectedByName, "Grace");
          assert.strictEqual(finished.connection.account?.status, "connected");
          // The finish, then the first reads of Slack's people and channels after it.
          assert.deepStrictEqual(
            slackChangedFor(team).map((entry) => entry.workspaceId),
            [team.workspaceId, team.workspaceId, team.workspaceId],
          );

          // The code and the state work once.
          yield* expectJson(yield* finish(team, team.grace, finishCode), 404, SlackConnectNotFound);
          const again = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state,
          });
          assert.strictEqual(again.status, 400);
          assert.include(yield* bodyText(again), "expired or was already used");

          // Every member sees it; only Grace has an account.
          const seen = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.mary.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(seen.workspace?.status, "connected");
          assert.isNull(seen.account);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a member, a guest and someone outside, before anything is stored",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          for (const session of [team.linus, team.mary]) {
            const refused = yield* team.fetchSlack(
              workspaceSlackConnectPath(team.workspaceId),
              jsonRequest("POST", session.token, {
                purpose: "workspace",
                desktopBuild: "installed",
              }),
            );
            yield* expectJson(refused, 403, WorkspaceActionNotAllowed);
          }
          const outside = yield* team.fetchSlack(
            workspaceSlackConnectPath(team.workspaceId),
            jsonRequest("POST", team.eve.token, {
              purpose: "workspace",
              desktopBuild: "installed",
            }),
          );
          yield* expectJson(outside, 404, WorkspaceNotFound);
          const outsideRead = yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
            headers: bearer(team.eve.token),
          });
          yield* expectJson(outsideRead, 404, WorkspaceNotFound);
          // The CSRF rule: no JSON content type, no start.
          const noJson = yield* team.fetchSlack(workspaceSlackConnectPath(team.workspaceId), {
            method: "POST",
            headers: bearer(team.ada.token),
            body: JSON.stringify({ purpose: "workspace", desktopBuild: "installed" }),
          });
          assert.strictEqual(noJson.status, 400);
          assert.deepStrictEqual(team.slack.calls, []);
        }),
      ),
    timeout,
  );

  it.live(
    "an expired attempt, a cancel at Slack, Slack refusing the code or being busy end on the page",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const expiredState = yield* startConnect(team, team.ada);
          yield* onDatabase(team.database, expireSlackConnectAttemptsForTests(team.workspaceId));
          const expired = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: expiredState,
          });
          assert.strictEqual(expired.status, 400);

          const held = yield* connectUntilCode(team, team.ada);
          yield* onDatabase(team.database, expireSlackConnectAttemptsForTests(team.workspaceId));
          yield* expectJson(
            yield* finish(team, team.ada, held.finishCode),
            404,
            SlackConnectNotFound,
          );

          const cancelled = yield* callback(team, {
            error: "access_denied",
            state: yield* startConnect(team, team.ada),
          });
          assert.strictEqual(cancelled.status, 400);
          assert.include(yield* bodyText(cancelled), "Slack was not connected");

          const badCode = yield* callback(team, {
            code: "0000.not-a-code",
            state: yield* startConnect(team, team.ada),
          });
          assert.strictEqual(badCode.status, 400);

          const busyState = yield* startConnect(team, team.ada);
          team.slack.rateLimitNext("oauth.v2.access", 30);
          const busy = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: busyState,
          });
          assert.strictEqual(busy.status, 503);

          const downState = yield* startConnect(team, team.ada);
          team.slack.failNext("auth.test");
          const down = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: downState,
          });
          assert.strictEqual(down.status, 503);
          // The token Zeke did not keep was queued and revoked at Slack:
          // the attempt that held the same grant had expired.
          assert.include(team.slack.calls, "auth.revoke");
        }),
      ),
    timeout,
  );

  it.live(
    "takes the team's name from auth.test when oauth.v2.access names none",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          team.slack.omitTeamNameInAccess();
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          const finished = yield* expectJson(
            yield* finish(team, team.ada, finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(finished.connection.workspace?.teamName, team.slack.teams.test.name);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an install for a whole Enterprise organisation, and revokes its token",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          team.slack.answerAsEnterpriseInstall();
          const state = yield* startConnect(team, team.ada);
          const page = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state,
          });
          assert.strictEqual(page.status, 400);
          assert.include(yield* bodyText(page), "Slack was not connected");
          assert.strictEqual(team.slack.issuedTokens().length, 1);
          assert.deepStrictEqual(team.slack.liveTokens(), []);
        }),
      ),
    timeout,
  );

  it.live(
    "connects one Slack workspace to one Zeke workspace, and refuses a second team while connected",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);

          const other = yield* expectJson(
            yield* team.fetchSlack(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Other" }),
            ),
            200,
            Workspace,
          );
          const taken = yield* connectUntilCode(team, team.eve, team.slack.people.linus, other.id);
          yield* expectJson(yield* finish(team, team.eve, taken.finishCode), 409, SlackTeamTaken);

          const otherTeam = yield* connectUntilCode(team, team.grace, team.slack.people.grace);
          yield* expectJson(
            yield* finish(team, team.grace, otherTeam.finishCode),
            409,
            SlackAlreadyConnected,
          );
          // Each refused finish ended its attempt: its code is spent and
          // its token revoked at Slack. Only Ada's token still works.
          assert.strictEqual(team.slack.issuedTokens().length, 3);
          assert.strictEqual(team.slack.liveTokens().length, 1);
          yield* expectJson(
            yield* finish(team, team.grace, otherTeam.finishCode),
            404,
            SlackConnectNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("disconnecting, and Slack ending tokens", () => {
  it.live(
    "a disconnect is an owner's or admin's, revokes the tokens at Slack, and tells the room",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          assert.strictEqual(team.slack.liveTokens().length, 1);

          const refused = yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          });
          yield* expectJson(refused, 403, WorkspaceActionNotAllowed);

          const after = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(after.workspace?.status, "disconnected");
          assert.strictEqual(after.workspace?.disconnectedBy, "admin");
          assert.deepStrictEqual(team.slack.liveTokens(), []);
          // The finish, the people and channels reads after it, and the disconnect.
          assert.strictEqual(slackChangedFor(team).length, 4);
        }),
      ),
    timeout,
  );

  it.live(
    "tokens_revoked marks the account and disconnects with the last one; app_uninstalled disconnects; each telling the room",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            {
              purpose: "own",
            },
          );
          yield* expectJson(
            yield* finish(team, team.linus, linus.finishCode),
            200,
            SlackConnectFinished,
          );
          const read = () =>
            Effect.flatMap(
              team.fetchSlack(workspaceSlackPath(team.workspaceId), {
                headers: bearer(team.ada.token),
              }),
              (response) => expectJson(response, 200, SlackConnection),
            );
          const revoke = (slackUserId: string) =>
            Effect.gen(function* () {
              const response = yield* team.fetchSlack(
                slackEventsPath,
                yield* signedEventRequest(
                  slackEvents.tokensRevoked(team.slack.teams.test.id, [slackUserId]),
                ),
              );
              assert.strictEqual(response.status, 200);
            });

          let told = slackChangedFor(team).length;
          yield* revoke(team.slack.people.ada.id);
          const afterRevoke = yield* read();
          assert.strictEqual(afterRevoke.account?.status, "revoked");
          // Linus's account still connects the workspace.
          assert.strictEqual(afterRevoke.workspace?.status, "connected");
          assert.strictEqual(slackChangedFor(team).length, told + 1);

          // The last connected account: the workspace is disconnected by Slack.
          told = slackChangedFor(team).length;
          yield* revoke(team.slack.people.linus.id);
          const afterLast = yield* read();
          assert.strictEqual(afterLast.workspace?.status, "disconnected");
          assert.strictEqual(afterLast.workspace?.disconnectedBy, "slack");
          assert.strictEqual(slackChangedFor(team).length, told + 1);

          // Connected again, then uninstalled.
          const again = yield* connectUntilCode(team, team.ada, team.slack.people.ada);
          yield* expectJson(
            yield* finish(team, team.ada, again.finishCode),
            200,
            SlackConnectFinished,
          );
          told = slackChangedFor(team).length;
          const uninstalled = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(slackEvents.appUninstalled(team.slack.teams.test.id)),
          );
          assert.strictEqual(uninstalled.status, 200);
          const afterUninstall = yield* read();
          assert.strictEqual(afterUninstall.workspace?.status, "disconnected");
          assert.strictEqual(afterUninstall.workspace?.disconnectedBy, "slack");
          assert.strictEqual(slackChangedFor(team).length, told + 1);
        }),
      ),
    timeout,
  );
});

describe("tokens that leave our rows are revoked at Slack", () => {
  it.live(
    "when their person leaves or is removed, with an attempt not finished",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          // Grace connects; Ada approves at Slack and never finishes.
          const graces = yield* connectUntilCode(team, team.grace);
          yield* expectJson(
            yield* finish(team, team.grace, graces.finishCode),
            200,
            SlackConnectFinished,
          );
          // Linus, made an admin, approves at Slack and never finishes.
          const promoted = yield* team.fetchSlack(
            workspaceMemberPath(team.workspaceId, team.linus.user.id),
            jsonRequest("PATCH", team.ada.token, { role: "admin" }),
          );
          assert.strictEqual(promoted.status, 200);
          yield* connectUntilCode(team, team.linus, team.slack.people.linus);
          assert.strictEqual(team.slack.liveTokens().length, 2);

          const left = yield* team.fetchSlack(leaveWorkspacePath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          assert.strictEqual(left.status, 200);
          assert.strictEqual(team.slack.liveTokens().length, 1);

          const removed = yield* team.fetchSlack(
            workspaceMemberPath(team.workspaceId, team.linus.user.id),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(removed.status, 200);
          assert.deepStrictEqual(team.slack.liveTokens(), []);
        }),
      ),
    timeout,
  );

  it.live(
    "when the sweep takes an attempt approved at Slack and never finished",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectUntilCode(team, team.ada);
          assert.strictEqual(team.slack.liveTokens().length, 1);
          yield* onDatabase(team.database, expireSlackConnectAttemptsForTests(team.workspaceId));
          yield* team.slackService.sweep;
          assert.deepStrictEqual(team.slack.liveTokens(), []);
        }),
      ),
    timeout,
  );
});

describe("a token whose grant is still in use is never revoked", () => {
  it.live(
    "when auth.test fails for a person already connected, or another Zeke workspace is refused the same Slack user",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          assert.strictEqual(team.slack.liveTokens().length, 1);

          // Ada approves again (Slack hands back the same grant), and auth.test fails.
          const again = yield* startConnect(team, team.ada);
          team.slack.failNext("auth.test");
          const page = yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: again,
          });
          assert.strictEqual(page.status, 503);
          assert.strictEqual(team.slack.liveTokens().length, 1);

          // Another Zeke workspace tries the same Slack user: refused, and kept.
          const other = yield* expectJson(
            yield* team.fetchSlack(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Other" }),
            ),
            200,
            Workspace,
          );
          const taken = yield* connectUntilCode(team, team.eve, team.slack.people.ada, other.id);
          yield* expectJson(yield* finish(team, team.eve, taken.finishCode), 409, SlackTeamTaken);
          assert.strictEqual(team.slack.liveTokens().length, 1);
          assert.notInclude(team.slack.calls, "auth.revoke");
        }),
      ),
    timeout,
  );
});

describe("the revocation queue", () => {
  it.live(
    "revokes each token apart from the others: one slow call does not hold back the rest",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const graces = yield* connectUntilCode(team, team.grace);
          yield* expectJson(
            yield* finish(team, team.grace, graces.finishCode),
            200,
            SlackConnectFinished,
          );
          // Ada approves at Slack as Linus and never finishes.
          yield* connectUntilCode(team, team.ada, team.slack.people.linus);
          assert.strictEqual(team.slack.liveTokens().length, 2);
          // The first revocation answers only once the second call is made:
          // one after the other, it would time out first.
          team.slack.holdNextUntilAnother("auth.revoke");
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.grace.token),
            }),
            200,
            SlackConnection,
          );
          assert.deepStrictEqual(team.slack.liveTokens(), []);
        }),
      ),
    timeout,
  );

  it.live(
    "waits for Slack's Retry-After or a backoff, and the sweep tries again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          team.slack.rateLimitNext("auth.revoke", 30);
          yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.ada.token),
          });
          assert.strictEqual(team.slack.liveTokens().length, 1);
          // Not due yet: the sweep leaves it.
          yield* team.slackService.sweep;
          assert.strictEqual(team.slack.liveTokens().length, 1);
          yield* onDatabase(team.database, makeSlackRevokesDueForTests(team.workspaceId));
          team.slack.failNext("auth.revoke");
          yield* team.slackService.sweep;
          assert.strictEqual(team.slack.liveTokens().length, 1);
          yield* onDatabase(team.database, makeSlackRevokesDueForTests(team.workspaceId));
          yield* team.slackService.sweep;
          assert.deepStrictEqual(team.slack.liveTokens(), []);
        }),
      ),
    timeout,
  );
});

describe("starting too often", () => {
  it.live(
    "refuses a start while five approved attempts wait to finish",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          for (let index = 0; index < 5; index += 1) {
            yield* connectUntilCode(team, team.ada);
          }
          const refused = yield* team.fetchSlack(
            workspaceSlackConnectPath(team.workspaceId),
            jsonRequest("POST", team.ada.token, {
              purpose: "workspace",
              desktopBuild: "installed",
            }),
          );
          yield* expectJson(refused, 409, SlackTooManyAttempts);
        }),
      ),
    timeout,
  );
});

describe("a dead token", () => {
  it.live(
    "a call answered token_revoked marks the account, and the workspace's last token disconnects it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          const [token] = team.slack.liveTokens();
          // The finish and the first read of the people told the room already.
          const toldBefore = slackChangedFor(team).length;
          team.slack.revokeToken(token ?? "");
          const member = yield* onDatabase(
            team.database,
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
          );
          const api = makeSlackApi(team.slack.fetch);
          const exit = yield* Effect.exit(team.slackService.withAccountToken(member, api.testAuth));
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "SlackTokenRevoked");
          const seen = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(seen.account?.status, "revoked");
          assert.strictEqual(seen.account?.revokedReason, "slack");
          assert.strictEqual(seen.workspace?.status, "disconnected");
          assert.strictEqual(seen.workspace?.disconnectedBy, "slack");
          assert.strictEqual(slackChangedFor(team).length - toldBefore, 1);
          // No account any more: nothing is called.
          const none = yield* team.slackService.withAccountToken(member, api.testAuth);
          assert.isTrue(Option.isNone(none));
        }),
      ),
    timeout,
  );

  it.live(
    "a token that no longer decrypts (the key changed) marks the account unreadable, for the page to say",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          const otherKey = Slack.fromDatabase(team.database, {
            linkPreviews: LinkPreviews.none,
            publicOrigin: localServerOrigin,
            setUp: { ...fakeSlackSetUp, tokenKeyBytes: new Uint8Array(32).fill(0x2b) },
            fetch: team.slack.fetch,
            rooms: team.rooms,
            work: noSlackWork,
          });
          const member = yield* onDatabase(
            team.database,
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
          );
          const api = makeSlackApi(team.slack.fetch);
          const exit = yield* Effect.exit(otherKey.withAccountToken(member, api.testAuth));
          assert.isTrue(Exit.isFailure(exit));
          assert.notInclude(team.slack.calls.slice(2), "auth.test");
          const seen = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(seen.account?.status, "revoked");
          assert.strictEqual(seen.account?.revokedReason, "unreadable");
          assert.strictEqual(seen.workspace?.status, "connected");
        }),
      ),
    timeout,
  );
});

describe("a changed token key", () => {
  it.live(
    "the connection's view finds a token that no longer decrypts, and the old key put back still revokes it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          const callsBefore = team.slack.calls.length;
          const told = slackChangedFor(team).length;

          // The server restarted with another key: the view no longer says Connected.
          const otherKey = team.withSetUp({
            ...fakeSlackSetUp,
            tokenKeyBytes: new Uint8Array(32).fill(0x2b),
          });
          const seen = yield* expectJson(
            yield* otherKey.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(seen.account?.status, "revoked");
          assert.strictEqual(seen.account?.revokedReason, "unreadable");
          assert.strictEqual(seen.workspace?.status, "connected");
          // Found with Web Crypto alone: Slack was not called, and the room was told.
          assert.strictEqual(team.slack.calls.length, callsBefore);
          assert.strictEqual(slackChangedFor(team).length, told + 1);

          // That key's sweep cannot read the queued token, and keeps it.
          yield* onDatabase(team.database, makeSlackRevokesDueForTests(team.workspaceId));
          yield* otherKey.service.sweep;
          assert.strictEqual(team.slack.liveTokens().length, 1);
          // The old key, put back, revokes it at Slack.
          yield* onDatabase(team.database, makeSlackRevokesDueForTests(team.workspaceId));
          yield* team.slackService.sweep;
          assert.deepStrictEqual(team.slack.liveTokens(), []);
          // The account still asks to connect again.
          const after = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(after.account?.revokedReason, "unreadable");
        }),
      ),
    timeout,
  );

  it.live(
    "a view with the right key decrypts the token and changes nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { finishCode } = yield* connectUntilCode(team, team.ada);
          yield* expectJson(yield* finish(team, team.ada, finishCode), 200, SlackConnectFinished);
          const told = slackChangedFor(team).length;
          const seen = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(seen.account?.status, "connected");
          assert.strictEqual(slackChangedFor(team).length, told);
        }),
      ),
    timeout,
  );
});

describe("the callback page", () => {
  it.live(
    "names the Zeke workspace the code connects, escaped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const named = yield* expectJson(
            yield* team.fetchSlack(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: `<b>Acme</b> & "Co"` }),
            ),
            200,
            Workspace,
          );
          const { html } = yield* connectUntilCode(
            team,
            team.eve,
            team.slack.people.linus,
            named.id,
          );
          assert.include(html, "&lt;b&gt;Acme&lt;/b&gt; &amp; &quot;Co&quot;");
          assert.notInclude(html, "<b>Acme</b>");
        }),
      ),
    timeout,
  );
});

describe("the app the callback page opens", () => {
  it.live(
    "is the mobile app the attempt named, and nothing a request names outside the list",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const cases = [
            ["mobile", "zeke-mobile"],
            ["mobile-development", "zeke-mobile-dev"],
          ] as const;
          for (const [desktopBuild, scheme] of cases) {
            const started = yield* expectJson(
              yield* team.fetchSlack(
                workspaceSlackConnectPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, { purpose: "workspace", desktopBuild }),
              ),
              200,
              SlackConnectStarted,
            );
            const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
            const page = yield* callback(team, {
              code: team.slack.approve(team.slack.people.ada, redirectUri),
              state,
            });
            assert.strictEqual(page.status, 200);
            const shown = pageCode(yield* bodyText(page));
            assert.match(shown.code, /^[A-Za-z0-9_-]{43}$/);
            assert.strictEqual(
              shown.link,
              `${scheme}://slack#code=${shown.code}&amp;attempt=${started.attemptId}`,
            );
          }

          for (const desktopBuild of [
            "zeke-mobile",
            "javascript",
            "__proto__",
            "toString",
            "https://evil.example",
            "",
          ]) {
            const refused = yield* team.fetchSlack(
              workspaceSlackConnectPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { purpose: "workspace", desktopBuild }),
            );
            assert.strictEqual(refused.status, 400, desktopBuild);
          }
        }),
      ),
    timeout,
  );
});

describe("the scopes of read marks", () => {
  it.live(
    "a person who declines them connects, and a server set not to ask leaves them out",
    () =>
      Effect.gen(function* () {
        yield* withSlackTeam((team) =>
          Effect.gen(function* () {
            team.slack.grantScopes(slackRequiredUserScopes.join(","));
            const { finishCode } = yield* connectUntilCode(team, team.ada);
            const finished = yield* expectJson(
              yield* finish(team, team.ada, finishCode),
              200,
              SlackConnectFinished,
            );
            assert.strictEqual(finished.connection.account?.status, "connected");
          }),
        );
        yield* withSlackTeam(
          (team) =>
            Effect.gen(function* () {
              const response = yield* team.fetchSlack(
                workspaceSlackConnectPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, {
                  purpose: "workspace",
                  desktopBuild: "installed",
                }),
              );
              const started = yield* expectJson(response, 200, SlackConnectStarted);
              assert.strictEqual(
                new URL(started.authorizeUrl).searchParams.get("user_scope"),
                slackRequiredUserScopes.join(","),
              );
            }),
          { ...fakeSlackSetUp, askReadMarks: false },
        );
      }),
    timeout,
  );
});

describe("the Slack bridge's logs", () => {
  it.live(
    "hold no token, code, state, name or id, whatever went wrong",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const { state, finishCode } = yield* connectUntilCode(team, team.ada);
          yield* finish(team, team.grace, finishCode);
          yield* finish(team, team.ada, finishCode);
          const busy = yield* startConnect(team, team.ada);
          team.slack.rateLimitNext("oauth.v2.access", 5);
          yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: busy,
          });
          const failing = yield* startConnect(team, team.ada);
          team.slack.failNext("auth.test");
          yield* callback(team, {
            code: team.slack.approve(team.slack.people.ada, redirectUri),
            state: failing,
          });
          yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(
              slackEvents.tokensRevoked(team.slack.teams.test.id, [team.slack.people.ada.id]),
            ),
          );
          yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
            method: "POST",
            headers: jsonHeaders(team.ada.token),
          });

          const logs = team.logLines.join("\n");
          assert.isAbove(team.logLines.length, 0);
          const secrets = [
            ...team.slack.issuedTokens(),
            state,
            finishCode,
            team.slack.teams.test.id,
            team.slack.teams.test.name,
            team.slack.people.ada.id,
            team.workspaceId,
            team.ada.user.id,
            "Ada",
            "Grace",
            fakeSlackApp.clientSecret,
            fakeSlackApp.signingSecret,
          ];
          for (const secret of secrets) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );
});
